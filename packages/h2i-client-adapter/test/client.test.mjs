import test from 'node:test';import assert from 'node:assert/strict';
import {createNativeH2iClient} from '../src/client.mjs';import {importClientProfile} from '../src/profile.mjs';import {checkedSnapshot,applyWithLauncherEngine} from '../src/engine.mjs';import {fixture,networkSession} from './helpers.mjs';
function setup(imported,{principal={kind:'user',userId:'user-1'},sessionUser='user-1',tokenLifetime=1000,releaseStatus=200,responseStatuses={},sessionProvider='local-password',sessionRole='admin',sessionCanManage=false}={}){
  let now=Date.now();const calls=[],session=networkSession(),api={enrollLease:async input=>{calls.push({renew:input});return {...session.lease,expiresAt:new Date(now+180*86400000).toISOString()};}};
  const core={createLauncherClient:()=>api,createLauncherNetworkSession:async(_api,input)=>{calls.push({enroll:input});return session;},routePlanFromSnapshot:()=>session.routePlan};
  const fetchImpl=async(url,options)=>{calls.push({url,options});let value;
    if(url.endsWith('/oauth/token'))value={token:{access_token:'never-render-this',token_type:'Bearer',auth_provider:'local-password',audience:'mx-sdk',subject:'user:user-1',principal,expires_at:new Date(now+tokenLifetime).toISOString()}};
    else if(url.endsWith('/mincave/session'))value={allowed:true,userId:sessionUser,authProvider:sessionProvider,role:sessionRole,canManage:sessionCanManage,applications:[{id:'wiki',name:'Wiki',url:'https://wiki.internal'},{id:'bad',name:'bad',url:'javascript:bad()'}]};
    else if(url.endsWith('/sync'))value={domesticPeerSync:{status:'passed',execution:'executed'}};else value={released:true};const status=responseStatuses[new URL(url).pathname]??(url.endsWith('/release')?releaseStatus:200);return {ok:status<300,status,json:async()=>value};};
  return {calls,core,session,api,client:createNativeH2iClient({imported,core,wireguard:{},fetchImpl,now:()=>now}),expire(){now+=2000;},advance(ms){now+=ms;}};
}
test('password token stays private, local admin read access works, service account or mismatched subject fails',async t=>{const f=await fixture(t),imported=importClientProfile(f.profile),s=setup(imported);const state=await s.client.login('admin','password');assert.equal(state.authenticated,true);assert.equal(state.access.canManage,false);assert.equal(state.access.applications.length,1);assert.ok(!JSON.stringify(state).includes('never-render'));assert.equal(JSON.parse(s.calls[0].options.body).grant_type,'password');await assert.rejects(setup(imported,{principal:{kind:'service'}}).client.login('admin','password'),/valid local/);await assert.rejects(setup(imported,{sessionUser:'other-user'}).client.login('admin','password'),/does not match/);});

const deviceToken=()=>({access_token:'device-secret-never-render',token_type:'Bearer',auth_provider:'native-device',audience:'mx-sdk',subject:'user:user-1',
  principal:{kind:'user',userId:'user-1',roles:['native-device-access'],scopes:['auth.read']},scope:'auth.read',expires_at:new Date(Date.now()+3600000).toISOString()});
test('device sessions are checked against live access without an account login, network mutation or token in state',async t=>{
  const f=await fixture(t),responseStatuses={},s=setup(importClientProfile(f.profile),{sessionProvider:'native-device',sessionRole:'employee',responseStatuses});
  const view=await s.client.authenticateDeviceSession(deviceToken());assert.equal(view.authenticated,true);assert.equal(view.authKind,'device');assert.equal(view.network,null);assert.equal(view.leasePending,false);
  assert.deepEqual(s.calls.map(call=>new URL(call.url).pathname),['/internal/v1/mincave/session']);assert.equal(JSON.stringify(view).includes('device-secret'),false);
  responseStatuses['/internal/v1/mincave/session']=403;await assert.rejects(s.client.refreshAccess(),{status:403});assert.equal(s.client.state().authenticated,false);assert.equal(s.client.state().authKind,null);
});
test('device authentication rejects broad, wrong-provider, expired and long-lived tokens and mismatched live sessions',async t=>{
  const f=await fixture(t),imported=importClientProfile(f.profile);
  for(const patch of [{scope:'auth.read sdk.user.write'},{auth_provider:'local-password'},{audience:'other'},{subject:'user:other'},
    {principal:{kind:'user',userId:'user-1',roles:['mx-admin']}},{expires_at:new Date(0).toISOString()},{expires_at:new Date(Date.now()+30*86400000).toISOString()}]){
    const s=setup(imported,{sessionProvider:'native-device',sessionRole:'employee'});await assert.rejects(s.client.authenticateDeviceSession({...deviceToken(),...patch}),/restricted/);assert.equal(s.client.state().authenticated,false);assert.equal(s.calls.length,0);
  }
  for(const options of [{sessionProvider:'local-password'},{sessionRole:'admin'},{sessionCanManage:true},{sessionUser:'another'}]){
    const s=setup(imported,{sessionProvider:'native-device',sessionRole:'employee',...options});await assert.rejects(s.client.authenticateDeviceSession(deviceToken()),/does not match/);assert.equal(s.client.state().authenticated,false);
  }
});

test('expired or revoked full sessions clear cached access, while resource denial and transport failure preserve login',async t=>{
  const f=await fixture(t),responseStatuses={},s=setup(importClientProfile(f.profile),{responseStatuses});
  await s.client.login('admin','password');responseStatuses['/internal/v1/mincave/devices']=403;
  await assert.rejects(s.client.devices(),{status:403});assert.equal(s.client.state().authenticated,true);assert.equal(s.client.state().access.applications.length,1);
  responseStatuses['/internal/v1/mincave/session']=503;await assert.rejects(s.client.refreshAccess(),{status:503});assert.equal(s.client.state().authenticated,true);
  for(const status of [401,403]){
    responseStatuses['/internal/v1/mincave/session']=status;await assert.rejects(s.client.refreshAccess(),{status});
    assert.equal(s.client.state().authenticated,false);assert.equal(s.client.state().access,null);assert.match(s.client.state().sessionError,/失效/);
    responseStatuses['/internal/v1/mincave/session']=200;await s.client.login('admin','password');assert.equal(s.client.state().sessionError,null);
  }
  s.expire();assert.equal(s.client.state().authenticated,false);assert.equal(s.client.state().access,null);assert.match(s.client.state().sessionError,/过期/);
});

test('session revocation during a connected refresh stops the owned network and releases with capability',async t=>{
  const f=await fixture(t),responseStatuses={},s=setup(importClientProfile(f.profile),{responseStatuses,tokenLifetime:8*3600000});let stops=0;
  const wireguard={connectLauncherWireGuardPeer:async()=>({ok:true}),stopLauncherWireGuardPeer:async()=>{stops++;return {ok:true};},getLauncherWireGuardPeerStatus:()=>({active:true,interfaceName:'test',peers:[{publicKey:'B'.repeat(43)+'=',latestHandshakeSeconds:1}]}),getLauncherWireGuardSplitDnsStatus:()=>({ready:true}),probeLauncherWireGuardRoute:()=>({ok:true})};
  await s.client.login('admin','password');await s.client.connect({installation:{installId:'i',deviceId:'d',keyPair:{},platform:'darwin'},context:{userDataDir:'test',profileName:'test',acquireOwnership:async()=>({release:async()=>{}})},engineOptions:{wireguard,platform:'darwin',verifyDns:async()=>true}});
  assert.equal(s.client.state().network.connected,true);responseStatuses['/internal/v1/mincave/session']=403;
  await assert.rejects(s.client.refreshNetwork(),{status:403});assert.equal(stops,1);assert.equal(s.client.state().network,null);assert.equal(s.client.state().leasePending,false);assert.equal(s.client.state().authenticated,false);assert.equal(s.client.state().access,null);
  const release=s.calls.find(call=>call.url?.endsWith('/release'));assert.equal(release.options.headers.authorization,undefined);assert.equal(release.options.headers['x-mx-lease-capability'],'lease-capability');
});
test('failed network setup releases using capability; expired login still permits lease cleanup',async t=>{const f=await fixture(t),s=setup(importClientProfile(f.profile));await s.client.login('admin','password');s.core.createLauncherNetworkSession=async()=>{s.expire();return s.session;};await assert.rejects(s.client.connect({installation:{installId:'i',deviceId:'d',keyPair:{}}}),/login is required/);const release=s.calls.find(value=>value.url?.endsWith('/release'));assert.equal(release.options.headers.authorization,undefined);assert.equal(release.options.headers['x-mx-lease-capability'],'lease-capability');assert.equal(s.client.state().leasePending,false);});
test('snapshot rejects wrong DNS or routes and engine demands ownership before mutation',async t=>{const f=await fixture(t),imported=importClientProfile(f.profile),s=setup(imported);assert.ok(checkedSnapshot(imported,s.session,s.core));s.session.routePlan.routeCidrs=['0.0.0.0/0'];assert.throws(()=>checkedSnapshot(imported,s.session,s.core),/outside/);s.session.routePlan.routeCidrs=['10.203.0.0/24'];s.session.snapshot.dns.matchDomains=['corp.invalid'];assert.throws(()=>checkedSnapshot(imported,s.session,s.core),/DNS scope/);await assert.rejects(applyWithLauncherEngine({imported,session:s.session,core:s.core,wireguard:{},context:{},platform:'win32'}),/ownership/);});
test('applied tunnel alone is not reported as connected',async t=>{const f=await fixture(t),imported=importClientProfile(f.profile),s=setup(imported);let released=false;const wireguard={connectLauncherWireGuardPeer:async()=>({ok:true}),stopLauncherWireGuardPeer:async()=>({ok:true}),getLauncherWireGuardPeerStatus:()=>({active:true,interfaceName:'test',peers:[]}),probeLauncherWireGuardRoute:()=>({ok:true})};const result=await applyWithLauncherEngine({imported,session:s.session,core:s.core,wireguard,platform:'darwin',context:{userDataDir:'test',profileName:'test',acquireOwnership:async()=>({release:async()=>{released=true;}})},verifyDns:async()=>true});assert.equal(result.evidence.connected,false);assert.equal(result.evidence.handshakeReady,false);await result.stop();assert.equal(released,true);});
test('a lease for another user is refused before peer application',async t=>{const f=await fixture(t),s=setup(importClientProfile(f.profile));await s.client.login('admin','password');s.session.lease.userId='another-user';await assert.rejects(s.client.connect({installation:{installId:'i',deviceId:'d',keyPair:{}}}),/another user/);assert.equal(s.calls.some(value=>value.url?.endsWith('/sync')),false);});
test('live lease renews without rotating capability, and identity drift stops the owned network',async t=>{
  const f=await fixture(t),s=setup(importClientProfile(f.profile),{tokenLifetime:8*3600000});let stops=0;
  const wireguard={connectLauncherWireGuardPeer:async()=>({ok:true}),stopLauncherWireGuardPeer:async()=>{stops++;return {ok:true};},getLauncherWireGuardPeerStatus:()=>({active:true,interfaceName:'test',peers:[{publicKey:'B'.repeat(43)+'=',latestHandshakeSeconds:1}]}),getLauncherWireGuardSplitDnsStatus:()=>({ready:true}),probeLauncherWireGuardRoute:()=>({ok:true})};
  await s.client.login('admin','password');await s.client.connect({installation:{installId:'i',deviceId:'d',keyPair:{},platform:'darwin'},context:{userDataDir:'test',profileName:'test',acquireOwnership:async()=>({release:async()=>{}})},engineOptions:{wireguard,platform:'darwin',verifyDns:async()=>true}});
  s.advance(3600001);assert.equal((await s.client.refreshNetwork()).network.connected,true);const input=s.calls.find(value=>value.renew).renew;assert.equal(input.leaseCapability,'lease-capability');assert.equal(input.newLeaseCapability,'lease-capability');assert.equal(input.platform,'darwin');
  s.api.enrollLease=async()=>({...s.session.lease,leaseIp:'10.204.0.2'});s.advance(3600001);await assert.rejects(s.client.refreshNetwork(),/identity or lifetime changed/);assert.equal(stops,1);assert.equal(s.client.state().network,null);assert.equal(s.client.state().leasePending,false);
});
test('close permits pending remote release only after local cleanup, and blocks unconfirmed local cleanup',async t=>{
  const f=await fixture(t),imported=importClientProfile(f.profile);
  for(const cleanupOk of [true,false]){
    const s=setup(imported,{tokenLifetime:8*3600000,releaseStatus:503});
    const wireguard={connectLauncherWireGuardPeer:async()=>({ok:true}),stopLauncherWireGuardPeer:async()=>({ok:cleanupOk}),getLauncherWireGuardPeerStatus:()=>({active:true,interfaceName:'test',peers:[]}),probeLauncherWireGuardRoute:()=>({ok:true})};
    await s.client.login('admin','password');await s.client.connect({installation:{installId:'i',deviceId:'d',keyPair:{}},context:{userDataDir:'test',profileName:'test',acquireOwnership:async()=>({release:async()=>{}})},engineOptions:{wireguard,platform:'darwin',verifyDns:async()=>true}});
    if(cleanupOk){assert.deepEqual(await s.client.close(),{closed:true,remoteReleasePending:true});assert.equal(s.client.state().network,null);assert.equal(s.client.state().leasePending,true);}
    else {await assert.rejects(s.client.close(),/cleanup/);assert.ok(s.client.state().network);wireguard.stopLauncherWireGuardPeer=async()=>({ok:true});await s.client.close();}
  }
});

test('new lease capability satisfies the server v1 contract and survives sync, renewal and release without entering public state',async t=>{
  const f=await fixture(t),s=setup(importClientProfile(f.profile),{tokenLifetime:8*3600000}),issued=[];
  // Mirrors the server's acceptance boundary, not the client's minting code.
  // launcher-core forwards newLeaseCapability unchanged as x-mx-new-lease-capability.
  s.core.createLauncherNetworkSession=async(_api,input)=>{
    assert.match(input.newLeaseCapability,/^mxlc1\.[A-Za-z0-9_-]{43}$/,'server rejects an unversioned capability');
    assert.equal(Buffer.from(input.newLeaseCapability.slice(6),'base64url').length,32);
    assert.equal(input.leaseCapability,undefined);issued.push(input.newLeaseCapability);s.calls.push({enroll:input});
    s.session.lease.capability=input.newLeaseCapability;return s.session;
  };
  const wireguard={connectLauncherWireGuardPeer:async()=>({ok:true}),stopLauncherWireGuardPeer:async()=>({ok:true}),getLauncherWireGuardPeerStatus:()=>({active:true,interfaceName:'test',peers:[{publicKey:'B'.repeat(43)+'=',latestHandshakeSeconds:1}]}),getLauncherWireGuardSplitDnsStatus:()=>({ready:true}),probeLauncherWireGuardRoute:()=>({ok:true})};
  const host={installation:{installId:'i',deviceId:'d',keyPair:{},platform:'darwin'},context:{userDataDir:'test',profileName:'test',acquireOwnership:async()=>({release:async()=>{}})},engineOptions:{wireguard,platform:'darwin',verifyDns:async()=>true}};
  await s.client.login('admin','password');
  for(let round=0;round<2;round++){
    await s.client.connect(host);const capability=issued.at(-1);
    assert.equal(s.calls.filter(call=>call.url?.endsWith('/sync')).at(-1).options.headers['x-mx-lease-capability'],capability);
    s.advance(3600001);await s.client.refreshNetwork();const renewal=s.calls.filter(call=>call.renew).at(-1).renew;
    assert.equal(renewal.leaseCapability,capability);assert.equal(renewal.newLeaseCapability,capability);
    assert.equal(JSON.stringify(s.client.state()).includes(capability),false);
    await s.client.disconnect();assert.equal(s.calls.filter(call=>call.url?.endsWith('/release')).at(-1).options.headers['x-mx-lease-capability'],capability);
  }
  assert.notEqual(issued[0],issued[1]);assert.equal(JSON.stringify(s.client.state()).includes('mxlc1.'),false);
});
