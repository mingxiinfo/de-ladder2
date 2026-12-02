import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { macClientNames,discoverMacTools,parseMacRoutes,validateMacRoutes,parseMacStatus,renderMacConfig,createMacNetworkHost,assertMacAclListing } from '../src/macos-host.mjs';
import { macNetworkScript,authorizeMacScript } from '../src/macos-command.mjs';
import { applyWithLauncherEngine } from '../src/engine.mjs';
import { importClientProfile } from '../src/profile.mjs';
import { fixture,networkSession } from './helpers.mjs';
const digest=value=>createHash('sha256').update(value).digest('hex');
function request(imported){const session=networkSession();session.routePlan.leaseIp=session.lease.leaseIp;session.wireGuard.privateKey='A'.repeat(43)+'=';
  const config=renderMacConfig({privateKey:session.wireGuard.privateKey,routePlan:session.routePlan},imported);
  return {names:macClientNames(imported),profileId:imported.profileId,uid:501,clientPid:123,tools:Object.fromEntries(['wg','wg-quick','wireguard-go','bash'].map(name=>[name,{path:`/opt/homebrew/Cellar/${name}/1/bin/${name}`,sha256:digest(name)}])),config,configHash:digest(config),publicKey:'C'.repeat(43)+'=',peerKey:'B'.repeat(43)+'=',generation:'12345678-1234-1234-1234-123456789abc'};
}
test('macOS commands use fixed owned paths and never global DNS, unscoped removal or shell hooks',async t=>{
  const f=await fixture(t),imported=importClientProfile(f.profile),input=request(imported),up=macNetworkScript('up',input),down=macNetworkScript('down',input);
  assert.equal(input.names.name.length,14);assert.match(input.names.root,/^\/Library\/Application Support\/QPTunnelConnect\/qph-[a-f0-9]{10}$/);
  assert.match(up,/set -C; printf/);assert.match(up,/check_owner/);assert.match(up,/check_tools/);assert.match(up,/operation\.lock/);assert.match(down,/check_active; check_resolver; current_interface/);
  assert.match(up,/exec 9>"\$LOCK"/);assert.match(up,/\/usr\/bin\/lockf -s -t 0 9/);assert.match(down,/trap release_lock EXIT/);assert.match(up,/wg-quick" up "\$ROOT\/\$NAME.conf" 9>&-/);assert.match(up,/\(\n  exec 9>&-/);assert.doesNotMatch(up+down,/mkdir "\$LOCK"|rmdir "\$LOCK"|lock_pid/);
  assert.match(down,/show "\$IFACE" public-key/);assert.doesNotMatch(up+down,/networksetup|setdnsservers|launchctl|rm -rf|sudo |PostUp|SaveConfig|token|password/i);
  assert.match(up,/acl=\$\(\/bin\/ls -lde "\$1"\) \|\| return 1/);assert.match(up,/NR > 1 && \/\[\[:space:\]\]allow\[\[:space:\]\]\//);
  const downOperation=down.slice(down.indexOf('ancestors "$ROOT"; check_owner'));
  assert.ok(downOperation.indexOf('printf \'absent\'; exit 0; fi')<downOperation.indexOf('\ncheck_tools\n'),'partial tool preparation without network resources must be recoverable');
  assert.equal(up.includes(input.config),false);assert.equal(up.includes(input.profileId),false);assert.match(up,/\/usr\/bin\/base64 -D/);
  for(const name of ['wg','wg-quick','wireguard-go','bash']){
    const copied=up.indexOf(`/bin/cp -P "$SOURCE" "$ROOT/bin/${name}"`),checked=up.indexOf(`plain "$ROOT/bin/${name}" && [ "$(digest "$ROOT/bin/${name}")"`,copied),chown=up.indexOf(`/usr/sbin/chown -h root:wheel "$ROOT/bin/${name}"`,copied),chmod=up.indexOf(`/bin/chmod 755 "$ROOT/bin/${name}"`,copied);
    assert.ok(copied>=0&&checked>copied&&chown>checked&&chmod>chown,'copied inode must be checked before any chown/chmod');
  }
  for(const names of [{...input.names,root:'/tmp/foreign'},{...input.names,resolver:'/private/etc/hosts'},{...input.names,zone:'lab.internal;id'},{...input.names,resolverBody:'nameserver 8.8.8.8'}])assert.throws(()=>macNetworkScript('up',{...input,names}),/Invalid/);
  assert.throws(()=>macNetworkScript('shell',input),/Invalid/);
});
test('Mac ACL validation retains system deny-delete but refuses extra grants hidden by mode bits',()=>{
  assertMacAclListing('drwxr-xr-x+ root wheel path\n 0: group:everyone deny delete');
  for(const right of ['write','append','delete','add_file','add_subdirectory','delete_child','writeattr','writeextattr','writesecurity','chown','read'])assert.throws(()=>assertMacAclListing(`drwxr-xr-x+ root wheel path\n 0: user:another allow ${right}`),/ACL/);
});
test('authorization uses stdin with no secret in process arguments and never returns raw command errors',async()=>{
  const calls=[];await authorizeMacScript('printf \'encoded-private-material\'\n',{run:async(file,args,options)=>{calls.push({file,args,options});return 'applied';}});
  assert.equal(calls[0].file,'/usr/bin/osascript');assert.deepEqual(calls[0].args,['-l','AppleScript']);assert.match(calls[0].options.input,/with administrator privileges/);assert.equal(calls[0].args.join().includes('private'),false);
});
test('generated up/down scripts parse in a shell without executing any network command',async t=>{
  const shell=process.platform==='win32'?'C:/Program Files/Git/bin/bash.exe':'/bin/sh';if(!existsSync(shell))return t.skip('No local shell syntax checker');
  const f=await fixture(t),input=request(importClientProfile(f.profile));
  for(const action of ['up','down'])execFileSync(shell,['-n'],{input:macNetworkScript(action,input),stdio:['pipe','pipe','pipe'],windowsHide:true});
});
test('Mac tool discovery resolves only explicit Homebrew executables and rejects writable or redirected files',async()=>{
  const base={canonical:async file=>file.replace('/bin/','/Cellar/product/1/bin/'),stat:async()=>({isFile:()=>true,isSymbolicLink:()=>false,nlink:1,mode:0o755,size:100}),read:async()=>Buffer.from('fixture binary')};
  const found=await discoverMacTools(base);assert.equal(Object.keys(found).length,4);assert.equal(found.wg.sha256,digest('fixture binary'));
  await assert.rejects(discoverMacTools({...base,stat:async()=>({...await base.stat(),mode:0o777})}),/Homebrew/);
  await assert.rejects(discoverMacTools({...base,canonical:async()=>'/tmp/wg'}),/Homebrew/);
  let prompts=0;const host=createMacNetworkHost({platform:'darwin',tools:async()=>found,systemTools:async()=>{},authorize:async()=>{prompts++;}});assert.equal((await host.status()).available,true);assert.equal(prompts,0);
  const unsupported=await createMacNetworkHost({platform:'darwin',tools:async()=>found,systemTools:async()=>{throw new Error('missing');}}).status();assert.equal(unsupported.available,false);assert.match(unsupported.reason,/lockf/);
  assert.equal((await createMacNetworkHost({platform:'win32'}).status()).available,false);
});
test('Mac route preflight rejects overlapping physical/VPN networks but permits a default route',()=>{
  const routes=parseMacRoutes('Destination Gateway Flags Netif\ndefault 192.168.1.1 UGSc en0\n127 127.0.0.1 UCS lo0\n192.168.1 link#4 UCS en0\n10.203/24 link#8 UCS utun8');
  assert.deepEqual(routes,['127.0.0.0/8','192.168.1.0/24','10.203.0.0/24']);assert.throws(()=>validateMacRoutes(routes,['10.203.0.0/24']),/重叠/);
  validateMacRoutes(routes,['10.205.0.0/24']);assert.throws(()=>validateMacRoutes(['10.0.0.0/8'],['10.203.0.0/24']),/重叠/);
});
test('Mac public status rejects stale, foreign or future evidence and never assumes a handshake',()=>{
  const profileId='a'.repeat(64),generation='nonce',peerKey='B'.repeat(43)+'=',now=100000;
  const raw=`${profileId}\nutun9\n${peerKey}\n98\n100\n${generation}\n`,options={profileId,generation,peerKey,now};
  assert.equal(parseMacStatus(raw,options).peers[0].latestHandshakeSeconds,2);
  for(const change of [{generation:'another'},{profileId:'b'.repeat(64)},{peerKey:'C'.repeat(43)+'='},{now:110000},{now:90000}])assert.equal(parseMacStatus(raw,{...options,...change}).active,false);
  assert.equal(parseMacStatus(raw.replace('\n98\n','\n0\n'),options).peers[0].latestHandshakeSeconds,null);
});
test('fixed WG renderer refuses route and key injection and excludes global DNS',async t=>{
  const f=await fixture(t),imported=importClientProfile(f.profile),session=networkSession();session.routePlan.leaseIp=session.lease.leaseIp;
  const options={routePlan:session.routePlan,privateKey:'A'.repeat(43)+'='};assert.doesNotMatch(renderMacConfig(options,imported),/DNS|PostUp|SaveConfig|0\.0\.0\.0\/0/);
  assert.throws(()=>renderMacConfig({...options,privateKey:'x\nPostUp = id'},imported),/无效/);
  assert.throws(()=>renderMacConfig({...options,routePlan:{...options.routePlan,routeCidrs:['0.0.0.0/0']}},imported),/不符合/);
});
test('Darwin engine requires independent split DNS ownership evidence even with route, handshake and DNS success',async t=>{
  const f=await fixture(t),imported=importClientProfile(f.profile),session=networkSession();let dnsReady=false;
  const wireguard={connectLauncherWireGuardPeer:async()=>({ok:true}),stopLauncherWireGuardPeer:async()=>({ok:true}),getLauncherWireGuardPeerStatus:()=>({active:true,interfaceName:'utun1',peers:[{publicKey:session.routePlan.domesticRelayPublicKey,latestHandshakeSeconds:1}]}),probeLauncherWireGuardRoute:()=>({ok:true}),getLauncherWireGuardSplitDnsStatus:()=>({ready:dnsReady})};
  const network=await applyWithLauncherEngine({imported,session,core:{routePlanFromSnapshot:()=>session.routePlan},wireguard,platform:'darwin',verifyDns:async()=>true,context:{userDataDir:'test',profileName:'test',acquireOwnership:async()=>({release:async()=>{}})}});
  assert.equal(network.evidence.connected,false);assert.equal(network.evidence.splitDnsReady,false);dnsReady=true;assert.equal((await network.check()).connected,true);await network.stop();
});
