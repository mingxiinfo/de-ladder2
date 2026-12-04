import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeH2iClient } from '../src/client.mjs';
import { importClientProfile } from '../src/profile.mjs';
import { fixture,networkSession } from './helpers.mjs';

function harness(imported,t){
  let clock=Date.now(),released=0,stopped=0;
  const faults={},calls=[],session=networkSession(),secret='private-response-never-render';
  const api={enrollLease:async()=>({...session.lease,expiresAt:new Date(clock+86400000).toISOString()})};
  const core={createLauncherClient:()=>api,createLauncherNetworkSession:async()=>{if(faults.enroll)throw faults.enroll;return session;},routePlanFromSnapshot:()=>session.routePlan};
  const fetchImpl=async url=>{
    const path=new URL(url).pathname;calls.push(path);let result,status=200;
    if(path==='/internal/v1/sdk/oauth/token'){
      if(faults.transport)throw faults.transport;status=faults.tokenStatus??200;
      result={token:{access_token:secret,token_type:'Bearer',auth_provider:'local-password',audience:'mx-sdk',subject:'user:user-1',principal:{kind:'user',userId:'user-1'},expires_at:new Date(clock+86400000).toISOString()}};
    }else if(path==='/internal/v1/mincave/session'){
      if(faults.accessTransport)throw faults.accessTransport;status=faults.accessStatus??200;
      result={allowed:true,userId:'user-1',authProvider:'local-password',role:'admin',applications:[{id:'demo',name:'Demo',url:'https://launcher.lab.internal'}]};
    }else if(path.endsWith('/domestic-peer/sync'))result={domesticPeerSync:{status:faults.sync?'failed':'passed',execution:'executed'}};
    else if(path.endsWith('/release'))result={released:true};
    else throw new Error(`Unapproved fixture destination: ${path}`);
    return {ok:status===200,status,json:async()=>result};
  };
  const wireguard={
    connectLauncherWireGuardPeer:async()=>({ok:true}),
    stopLauncherWireGuardPeer:async()=>{stopped++;return {ok:!faults.cleanup};},
    getLauncherWireGuardPeerStatus:async()=>({active:!faults.tunnel,interfaceName:'fixture-wg',peers:faults.handshake?[]:[{publicKey:session.routePlan.domesticRelayPublicKey,latestHandshakeSeconds:1}]}),
    probeLauncherWireGuardRoute:async()=>{if(faults.route)throw Object.assign(new Error(secret),{code:'FIXTURE'});return {ok:true};},
    getLauncherWireGuardSplitDnsStatus:async()=>({ready:!faults.splitDns}),
  };
  const client=createNativeH2iClient({imported,core,wireguard,fetchImpl,now:()=>clock});
  const host={installation:{installId:'install-1',deviceId:'device-1',keyPair:{},platform:'darwin'},
    context:{userDataDir:'fixture',profileName:'fixture',acquireOwnership:async()=>({release:async()=>{released++;}})},
    engineOptions:{platform:'darwin',verifyDns:async()=>faults.dns??true}};
  t.after(async()=>{faults.cleanup=false;faults.accessStatus=200;faults.accessTransport=null;await client.close();});
  return {client,host,faults,calls,session,secret,advance(ms){clock+=ms;},get released(){return released;},get stopped(){return stopped;},
    step(id){return client.state().diagnostics.steps.find(value=>value.id===id);},async connect(){await client.login('admin','password-not-persisted');return client.connect(host);}};
}

test('diagnostics use existing approved checks and never treat login, app listing or opening a window as business health',async t=>{
  const s=harness(importClientProfile((await fixture(t)).profile),t);
  assert.equal(s.client.state().diagnostics.state,'not-connected');assert.equal(s.step('profile').status,'passed');
  s.client.reportPreparation('blocked');assert.equal(s.step('preparation').status,'blocked');
  await s.client.login('admin','password-not-persisted');assert.equal(s.step('identity').status,'passed');assert.equal(s.step('account').status,'passed');
  assert.equal(s.client.state().diagnostics.state,'not-connected');assert.equal(s.step('application').status,'unknown');
  const connected=await s.client.connect(s.host);assert.equal(connected.network.connected,true);assert.equal(connected.diagnostics.state,'connected');
  assert.equal(connected.diagnostics.steps.length,12);
  assert.ok(connected.diagnostics.steps.filter(value=>value.id!=='application').every(value=>value.status==='passed'));
  s.client.reportApplication('passed');assert.equal(s.step('application').status,'unknown');assert.match(s.step('application').message,/业务功能仍需自行验证/);
  s.client.reportApplication('failed',new Error(s.secret));assert.equal(s.step('application').status,'failed');assert.match(s.step('application').action,/应用服务/);
  s.client.reportApplication('passed');assert.equal(s.client.state().diagnostics.state,'connected');
  for(const secret of [s.secret,'password-not-persisted','secret-private','lease-capability'])assert.equal(JSON.stringify(s.client.state()).includes(secret),false);
  assert.deepEqual(s.calls,['/internal/v1/sdk/oauth/token','/internal/v1/mincave/session','/internal/v1/launcher-network/leases/lease-1/domestic-peer/sync']);
});

test('TLS, unavailable public entry and account denial have separate safe actionable diagnostics',async t=>{
  const imported=importClientProfile((await fixture(t)).profile);
  for(const [fault,id,pattern] of [[{transport:Object.assign(new Error('raw-secret'),{code:'CERT_HAS_EXPIRED'})},'identity',/证书/],
    [{transport:Object.assign(new Error('raw-secret'),{code:'ENOTFOUND'})},'identity',/身份入口连接/],
    [{tokenStatus:503},'identity',/服务器暂时/],[{tokenStatus:401},'account',/账号验证失败/],[{tokenStatus:403},'account',/服务器授权/]]){
    const s=harness(imported,t);Object.assign(s.faults,fault);await assert.rejects(s.client.login('admin','password'));
    assert.equal(s.step(id).status,'failed');assert.match(s.step(id).message,pattern);assert.ok(s.step(id).action);
    assert.equal(s.step(id==='identity'?'account':'identity').status,id==='identity'?'blocked':'passed');
    assert.equal(s.client.state().diagnostics.state,'degraded');assert.equal(JSON.stringify(s.client.state()).includes('raw-secret'),false);
  }
});

test('network evidence expires after 30 seconds and only a new real check restores connected status',async t=>{
  const s=harness(importClientProfile((await fixture(t)).profile),t);await s.connect();
  const checkedAt=s.client.state().diagnostics.checkedAt;s.advance(31000);
  let state=s.client.state();assert.equal(state.network.connected,false);assert.equal(state.network.stale,true);assert.equal(state.diagnostics.state,'unknown');
  assert.equal(state.diagnostics.checkedAt,checkedAt);assert.equal(s.step('handshake').status,'unknown');
  state=await s.client.refreshNetwork();assert.equal(state.network.connected,true);assert.equal(state.diagnostics.state,'connected');assert.notEqual(state.diagnostics.checkedAt,checkedAt);
});

test('a thrown route check preserves completed evidence and marks unchecked later stages unknown',async t=>{
  const s=harness(importClientProfile((await fixture(t)).profile),t);await s.connect();s.faults.route=true;s.advance(1000);
  await assert.rejects(s.client.refreshNetwork());assert.equal(s.client.state().network.connected,false);
  for(const id of ['dns','tunnel','handshake'])assert.equal(s.step(id).status,'passed',id);
  assert.equal(s.step('route').status,'failed');assert.equal(s.step('splitDns').status,'unknown');
  assert.equal(s.released,0);assert.equal(s.stopped,0);assert.equal(JSON.stringify(s.client.state()).includes(s.secret),false);
});

test('a DNS or handshake failure is visible even when the tunnel was applied successfully',async t=>{
  const s=harness(importClientProfile((await fixture(t)).profile),t);await s.connect();
  s.faults.dns={directReady:true,systemReady:false};await s.client.refreshNetwork();
  assert.equal(s.step('dns').status,'failed');assert.match(s.step('dns').message,/系统解析/);assert.equal(s.step('tunnel').status,'passed');assert.equal(s.client.state().network.connected,false);
  s.faults.dns=true;s.faults.handshake=true;await s.client.refreshNetwork();assert.equal(s.step('dns').status,'passed');assert.equal(s.step('handshake').status,'failed');
});

test('failed disconnect clears online status while preserving lease and ownership until cleanup succeeds',async t=>{
  const s=harness(importClientProfile((await fixture(t)).profile),t);await s.connect();s.faults.cleanup=true;
  await assert.rejects(s.client.disconnect(),/cleanup/);let state=s.client.state();
  assert.equal(state.network.connected,false);assert.equal(state.network.cleanupPending,true);assert.equal(state.leasePending,true);assert.equal(state.diagnostics.state,'degraded');
  assert.equal(s.released,0);assert.equal(s.calls.filter(path=>path.endsWith('/release')).length,0);
  state=await s.client.refreshNetwork();assert.equal(state.network.connected,false);assert.equal(state.network.cleanupPending,true);assert.equal(s.released,0);
  await assert.rejects(s.client.login('other','password'),/Disconnect/);
  s.faults.cleanup=false;state=await s.client.disconnect();assert.equal(state.network,null);assert.equal(state.leasePending,false);assert.equal(s.released,1);
  assert.equal(s.calls.filter(path=>path.endsWith('/release')).length,1);
});

test('setup failure plus failed rollback retains a recoverable lease and attributes the real failed check',async t=>{
  const s=harness(importClientProfile((await fixture(t)).profile),t);s.faults.route=true;s.faults.cleanup=true;
  await assert.rejects(s.connect(),/cleanup could not be confirmed/);
  assert.equal(s.client.state().network.cleanupPending,true);assert.equal(s.client.state().leasePending,true);assert.equal(s.released,0);
  assert.equal(s.step('route').status,'failed');assert.equal(s.step('preparation').status,'passed');assert.equal(s.step('splitDns').status,'unknown');
  assert.equal(s.calls.some(path=>path.endsWith('/release')),false);
  s.faults.cleanup=false;await s.client.disconnect();assert.equal(s.released,1);
});

test('account revocation keeps cleanup failure visible and retains resources for a later disconnect',async t=>{
  const s=harness(importClientProfile((await fixture(t)).profile),t);await s.connect();s.faults.accessStatus=403;s.faults.cleanup=true;
  await assert.rejects(s.client.refreshNetwork());const state=s.client.state();
  assert.equal(state.authenticated,false);assert.equal(state.network.connected,false);assert.equal(state.network.cleanupPending,true);assert.equal(state.leasePending,true);
  assert.equal(s.step('account').status,'failed');assert.equal(s.step('tunnel').status,'failed');assert.equal(s.released,0);
  s.faults.cleanup=false;await s.client.disconnect();assert.equal(s.released,1);
});

test('lease and Domestic failures are attributed before applying any local tunnel',async t=>{
  const imported=importClientProfile((await fixture(t)).profile);
  for(const id of ['lease','domestic']){
    const s=harness(imported,t);if(id==='lease')s.session.lease.expiresAt=new Date(0).toISOString();else s.faults.sync=true;
    await assert.rejects(s.connect());assert.equal(s.step(id).status,'failed');assert.equal(s.step('tunnel').status,'blocked');assert.equal(s.stopped,0);
  }
});
