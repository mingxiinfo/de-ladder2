import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile,writeFile,mkdtemp,mkdir,rm,symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import {spawnSync} from 'node:child_process';
import { windowsNetworkScript,validateWindowsNetworkInspection,installWindowsSiteNetwork,prepareSiteNetwork,systemPeerTools } from '../src/site-network.mjs';

const example=JSON.parse(await readFile(new URL('../../launcher-bootstrap/examples/windows-internal.example.json',import.meta.url),'utf8'));
test('Windows network actions bind only the tunnel address and keep untrusted values out of PowerShell syntax',()=>{
  const script=windowsNetworkScript(example,'qpl-12345678-i','apply-firewall');
  assert.match(script,/IsInRole/);assert.match(script,/-LocalAddress \$v.localAddress/);assert.match(script,/-RemoteAddress \$v.remoteAddresses/);
  assert.doesNotMatch(script,/Set-NetFirewallProfile|Remove-NetFirewallRule/);
  const encoded=script.match(/FromBase64String\('([^']+)'\)/)[1],request=JSON.parse(Buffer.from(encoded,'base64'));
  assert.equal(request.localAddress,example.network.internalAddress);
  assert.deepEqual(request.tcp,[example.internal.ports.identity,example.internal.ports.dns]);
  assert.ok(!request.tcp.includes(example.internal.ports.api));
  assert.throws(()=>windowsNetworkScript(example,'x; whoami','inspect'),/配置无效/);
  assert.throws(()=>windowsNetworkScript(example,'qpl-test','arbitrary'),/动作无效/);
});

const hash=value=>createHash('sha256').update(value).digest('hex');
function rules(profile){const prefix=`QPJoy-${hash(profile.deploymentId).slice(0,10)}`;return ['TCP','UDP'].map(protocol=>({name:`${prefix}-${protocol}`,description:`qpjoy:${prefix}`,enabled:'True',direction:'Inbound',action:'Allow',profile:'Any',edgeTraversal:'Block',protocol,
  localAddresses:[profile.network.internalAddress],remoteAddresses:[`${profile.network.domesticAddress}/32`,profile.network.clientSubnet],localPorts:(protocol==='TCP'?[profile.internal.ports.identity,profile.internal.ports.dns]:[profile.internal.ports.dns]).map(String),remotePorts:['Any'],program:'Any',service:'Any',interfaces:['Any'],interfaceType:'Any'}));}
function inspection(profile,executable,confFile){return {service:{name:'WireGuardTunnel$qpl-test-i',path:`"${executable}" /tunnelservice "${confFile}"`,state:'Running',startMode:'Auto',account:'LocalSystem'},rules:rules(profile)};}

test('owned Windows service requires an exact command and firewall policy, not just matching substrings or two names',()=>{
  const executable='C:\\Program Files\\WireGuard\\wireguard.exe',confFile='C:\\owned\\network\\qpl-test-i.conf',valid=inspection(example,executable,confFile);
  const verify=input=>validateWindowsNetworkInspection(input,example,'qpl-test-i',{executable,confFile});
  assert.equal(verify(valid).complete,true);
  for(const change of [value=>{value.service.path+=' /extra';},value=>{value.service.path=`"C:\\foreign.exe" "${executable}" /tunnelservice "${confFile}"`;},value=>{value.service.account='OtherUser';},value=>{value.rules[0].remoteAddresses=['Any'];},value=>{value.rules[0].localPorts=['Any'];},value=>{value.rules[0].action='Block';},value=>{value.rules[1].enabled='False';},value=>{value.rules[1].name=value.rules[0].name;},value=>{value.rules[0].interfaces=['Ethernet'];}]){const input=structuredClone(valid);change(input);assert.throws(()=>verify(input));}
  assert.match(windowsNetworkScript(example,'qpl-test-i','inspect'),/Get-NetFirewallAddressFilter/);
  assert.match(windowsNetworkScript(example,'qpl-test-i','inspect'),/Get-NetFirewallPortFilter/);
});

async function installFixture(t){
  const root=await mkdtemp(join(tmpdir(),'windows-site-review-')),directory=join(root,'network');await mkdir(directory);
  t.after(()=>rm(root,{recursive:true,force:true}));
  const profile=structuredClone(example);profile.internal.dataDir=root;
  const installRoot=join(root,'protected-code'),networkConfigDir=join(installRoot,'managed-network');await mkdir(networkConfigDir,{recursive:true});await writeFile(join(installRoot,'.launcher-service-owner.json'),JSON.stringify({schemaVersion:1,deploymentId:profile.deploymentId,role:'install'}));
  const wireguardDir=join(installRoot,'payload','wireguard'),executable=join(wireguardDir,'wireguard.exe'),confFile=join(networkConfigDir,'qpl-test-i.conf'),stateFile=join(directory,'windows-network.json');
  const network={interfaces:{internal:'qpl-test-i'},internal:{wireguard:'test-owned-wireguard-config\n'}};
  let current={service:null,rules:[]};const calls=[];let failInstall=false,failFirewall=false,failRemoval=false;
  const run=async(command,args)=>{
    if(command===executable){calls.push(args[0]);if(args[0]==='/installtunnelservice'){current.service=inspection(profile,executable,confFile).service;if(failInstall)throw new Error('Command failed after creating service');}else if(args[0]==='/uninstalltunnelservice'){if(failRemoval)throw new Error('Cannot remove');current.service=null;}return {code:0,stdout:''};}
    const script=Buffer.from(args.at(-1),'base64').toString('utf16le');
    if(script.includes('New-NetFirewallRule')){calls.push('apply');current.rules=rules(profile);if(failFirewall){current.rules=current.rules.slice(0,1);throw new Error('Second rule failed');}}
    else if(script.includes('Remove-NetFirewallRule')){calls.push('remove');current.rules=[];}
    else {calls.push('inspect');return {code:0,stdout:JSON.stringify(current)};}
    return {code:0,stdout:''};
  };
  return {profile,confFile,stateFile,calls,network,get current(){return current;},set current(value){current=value;},set failInstall(value){failInstall=value;},set failFirewall(value){failFirewall=value;},set failRemoval(value){failRemoval=value;},
    installed:async()=>{current=inspection(profile,executable,confFile);await writeFile(confFile,network.internal.wireguard);await writeFile(join(installRoot,'.launcher-network-owner.json'),JSON.stringify({schemaVersion:1,deploymentId:profile.deploymentId,profileDigest:'test-digest',path:'managed-network/qpl-test-i.conf',sha256:hash(network.internal.wireguard)}));await writeFile(stateFile,JSON.stringify({schemaVersion:1,profileDigest:'test-digest',configHash:hash(network.internal.wireguard),confFile,status:'installed'}));},
    run:()=>installWindowsSiteNetwork(join(root,'runtime.json'),{wireguardDir,networkConfigDir,run,prepare:async()=>({config:{profile,serviceCode:{installRoot}},network,directory,profileDigest:'test-digest'})})};
}

test('already-installed shortcut verifies the actual WireGuard file and the complete firewall policy', {skip:process.platform!=='win32'}, async t=>{
  const setup=await installFixture(t);await setup.installed();
  assert.equal((await setup.run()).status,'installed');
  await writeFile(setup.confFile,'changed private configuration');await assert.rejects(setup.run(),/配置已变化/);
  await writeFile(setup.confFile,setup.network.internal.wireguard);setup.current.rules[0].remoteAddresses=['Any'];await assert.rejects(setup.run(),/防火墙规则/);
  assert.ok(!setup.calls.includes('/installtunnelservice'));assert.ok(!setup.calls.includes('remove'));
});

test('a command failure after creating the WireGuard service still removes only that owned service', {skip:process.platform!=='win32'}, async t=>{
  const setup=await installFixture(t);setup.failInstall=true;
  await assert.rejects(setup.run(),/回退状态：completed/);
  assert.equal(setup.current.service,null);assert.ok(setup.calls.includes('/uninstalltunnelservice'));
  assert.equal(JSON.parse(await readFile(setup.stateFile,'utf8')).rollback,'completed');
});

test('partial firewall failure cleans created rules, while failed service removal is recorded unknown', {skip:process.platform!=='win32'}, async t=>{
  const setup=await installFixture(t);setup.failFirewall=true;setup.failRemoval=true;
  await assert.rejects(setup.run(),/回退状态：unknown/);
  assert.equal(setup.current.rules.length,0);assert.ok(setup.current.service);assert.equal(JSON.parse(await readFile(setup.stateFile,'utf8')).rollback,'unknown');
});

test('redirected network directory is rejected before changing ACLs or generating protected keys',async t=>{
  const root=await mkdtemp(join(tmpdir(),'site-owner-review-')),dataDir=join(root,'owned'),foreign=join(root,'foreign');await mkdir(dataDir);await mkdir(foreign);
  t.after(()=>rm(root,{recursive:true,force:true}));
  const profile=structuredClone(example);profile.internal.os={win32:'windows',linux:'linux',darwin:'macos'}[process.platform];profile.internal.dataDir=dataDir;
  await writeFile(join(dataDir,'runtime-owner.json'),JSON.stringify({schemaVersion:1,deploymentId:profile.deploymentId}));
  await writeFile(join(dataDir,'runtime.json'),JSON.stringify({schemaVersion:1,profile}));
  await symlink(foreign,join(dataDir,'network'),process.platform==='win32'?'junction':'dir');let changes=0;
  await assert.rejects(prepareSiteNetwork(join(dataDir,'runtime.json'),{dependencies:{privateDirectory:async()=>{changes++;}}}),/重定向/);
  assert.equal(changes,0);
});

test('site preparation uses the certificate DNS SAN while preserving the IP upstream and public Host',async t=>{
  const root=await mkdtemp(join(tmpdir(),'site-tls-name-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const profile=structuredClone(example);profile.internal.os={win32:'windows',linux:'linux',darwin:'macos'}[process.platform];profile.internal.dataDir=root;
  const configFile=join(root,'runtime.json');
  await writeFile(join(root,'runtime-owner.json'),JSON.stringify({schemaVersion:1,deploymentId:profile.deploymentId}));
  await writeFile(configFile,JSON.stringify({schemaVersion:1,profile}));
  const prepared=await prepareSiteNetwork(configFile,{dependencies:{privateDirectory:async()=>{}}});
  const nginx=prepared.network.domestic.nginx;
  assert.ok(nginx.includes(`proxy_ssl_name "launcher.${profile.access.dns.zone}";`));
  assert.ok(nginx.includes(`proxy_pass https://${profile.network.internalAddress}:${profile.internal.ports.identity};`));
  assert.ok(nginx.includes(`proxy_set_header Host "${new URL(profile.access.publicBaseUrl).host}";`));
  assert.match(nginx,/proxy_ssl_verify on;/);
});

test('generated Windows scripts parse without executing any privileged command', {skip:process.platform!=='win32'},()=>{
  const scripts=['inspect','apply-firewall','remove-firewall'].map(action=>Buffer.from(windowsNetworkScript(example,'qpl-test-i',action),'utf8').toString('base64'));
  const parser=`$items=@('${scripts.join("','")}');foreach($encoded in $items){$tokens=$null;$errors=$null;[void][System.Management.Automation.Language.Parser]::ParseInput([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded)),[ref]$tokens,[ref]$errors);if($errors.Count){exit 1}}`;
  const result=spawnSync(join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(parser,'utf16le').toString('base64')],{windowsHide:true,timeout:10000});
  assert.equal(result.status,0,'Windows scripts must be syntactically valid');
});

test('unattended peer synchronization uses only real system OpenSSH files and reports missing tools without PATH fallback',async()=>{
  const checked=[];const tools=await systemPeerTools({check:async path=>{checked.push(path);}});
  const directory=join(process.env.SystemRoot||'C:\\Windows','System32','OpenSSH');assert.deepEqual(checked,[join(directory,'ssh.exe'),join(directory,'ssh-keygen.exe')]);assert.equal(tools.sshPath,checked[0]);
  await assert.rejects(systemPeerTools({check:async()=>{throw new Error('redirected or missing');}}),{code:'SITE_NETWORK_PUBLIC'});
});
