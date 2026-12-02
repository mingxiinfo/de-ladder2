import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash,generateKeyPairSync } from 'node:crypto';
import {EventEmitter} from 'node:events';
import {resolve,join} from 'node:path';
import { emptyDesiredPeers,validateDesiredPeers,dnsForPeers,applyDomesticPeers,startNetworkRuntime } from '../src/network-runtime.mjs';
import { validateDnsAnswer } from '../src/dns-health.mjs';

const profile=JSON.parse(await readFile(new URL('../../launcher-bootstrap/examples/windows-internal.example.json',import.meta.url),'utf8'));
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const desired=()=>{const result=emptyDesiredPeers(profile);result.peers=[{publicKey:Buffer.from(generateKeyPairSync('x25519').publicKey.export({format:'jwk'}).x,'base64url').toString('base64'),address:profile.network.clientSubnet.replace(/0\/\d+$/,'1/32'),userId:'user-test',leaseId:'lease-test'}];result.generation=hash(result.peers);return result;};

test('peer worker rejects stale, altered, foreign, out-of-pool and duplicate desired peers',()=>{
  const valid=desired();assert.equal(validateDesiredPeers(valid,profile),valid);
  const checks=[item=>{item.deploymentId='other';},item=>{item.expiresAt=new Date(0).toISOString();},item=>{item.peers[0].address='8.8.8.8/32';item.generation=hash(item.peers);},item=>{item.peers.push({...item.peers[0]});item.generation=hash(item.peers);},item=>{item.peers[0].command='whoami';item.generation=hash(item.peers);}];
  for(const mutate of checks){const item=structuredClone(valid);mutate(item);assert.throws(()=>validateDesiredPeers(item,profile));}
  const dns=dnsForPeers(profile,valid,12);assert.equal(dns.zoneFiles.length,2);assert.equal(dns.zoneFiles[1].clientAddresses[0],valid.peers[0].address.slice(0,-3));
});
test('peer SSH uses the dedicated key and pinned host file; never executes a supplied script',async()=>{
  const snapshot=desired();let invocation;
  const config={profile,siteNetwork:{sshPath:join(process.env.SystemRoot||'C:\\Windows','System32','OpenSSH','ssh.exe'),controlKeyFile:'C:\\owned\\control.key',knownHostsFile:'C:\\owned\\known_hosts'}};
  const receipt=await applyDomesticPeers(config,snapshot,{run:async(command,args,options)=>{invocation={command,args,options};return {code:0,stdout:JSON.stringify({schemaVersion:1,status:'applied',generation:snapshot.generation,deploymentId:profile.deploymentId})};}});
  assert.equal(receipt.status,'applied');assert.equal(invocation.args.at(-1),'qpjoy-peer-sync');assert.ok(invocation.args.includes(config.siteNetwork.controlKeyFile));assert.ok(invocation.args.includes('StrictHostKeyChecking=yes'));assert.equal(JSON.parse(invocation.options.input).generation,snapshot.generation);
  assert.ok(invocation.args.includes('IdentityAgent=none'));assert.ok(invocation.args.includes('GlobalKnownHostsFile=none'));assert.ok(invocation.args.includes('CertificateFile=none'));
  await assert.rejects(applyDomesticPeers(config,snapshot,{run:async()=>({code:0,stdout:'{"status":"applied"}'})}),/does not match/);
  await assert.rejects(applyDomesticPeers({...config,siteNetwork:{...config.siteNetwork,sshPath:'C:\\Users\\other\\ssh.exe'}},snapshot,{run:async()=>{throw new Error('Must not run');}}),/system OpenSSH/);
});

function deferred(){let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};}
async function worker(t,{healthFails=false,cleanupFailsOnce=false,recordFails=false,expiresIn,redirected=false,openvpnDisconnected=false}={}){
  const snapshot=desired();if(expiresIn)snapshot.expiresAt=new Date(Date.now()+expiresIn).toISOString();
  const workerProfile=structuredClone(profile);
  if(openvpnDisconnected){workerProfile.network.site={driver:'openvpn',port:1194,transport:'udp'};snapshot.profileHash=hash(workerProfile);}
  const recorded=deferred(),wait=deferred(),terminated=deferred();const calls={peers:[],states:[],spawns:0,terminations:0,logCloses:0,writes:0};
  const child=new EventEmitter();Object.assign(child,{pid:123,exitCode:null,signalCode:null});
  const config={profile:workerProfile,siteNetwork:{dnsExecutable:'C:\\fixed\\coredns.exe'}};
  const dependencies={
    readFile:async()=>JSON.stringify(snapshot),mkdir:async()=>{},writeFile:async()=>{calls.writes++;},
    lstat:async()=>({isSymbolicLink:()=>false,isDirectory:()=>true,isFile:()=>true}),realpath:async path=>redirected?'C:\\foreign\\directory':resolve(path),
    open:async()=>({fd:9,close:async()=>{calls.logCloses++;}}),spawn:()=>{calls.spawns++;return child;},
    applyDomesticPeers:async(_config,item)=>{calls.peers.push(item.peers.length);},dnsHealth:async()=>{if(healthFails)throw new Error('Health failure');},
    healthWindowsOpenVpn:async()=>({healthy:!openvpnDisconnected,connected:!openvpnDisconnected}),
    atomicJson:async(_file,value)=>{calls.states.push(value.status);recorded.resolve();if(recordFails)throw new Error('Disk full');},
    delay:async(ms,_value,{signal})=>{if(ms===300)return;wait.resolve();await new Promise((done,reject)=>{if(signal.aborted){reject(new Error('abort'));return;}signal.addEventListener('abort',()=>reject(new Error('abort')),{once:true});});}
  };
  const runtime=await startNetworkRuntime(config,{dependencies,terminateChild:async()=>{calls.terminations++;if(cleanupFailsOnce&&calls.terminations===1)throw new Error('Still running');child.exitCode=0;terminated.resolve();}});
  t.after(()=>runtime.stop().catch(()=>{}));return {runtime,calls,child,recorded,wait,terminated};
}

test('network worker stop is idempotent and closes DNS, its log, and remote peers',async t=>{
  const setup=await worker(t);await setup.recorded.promise;await setup.wait.promise;
  await Promise.all([setup.runtime.stop(),setup.runtime.stop()]);assert.equal(setup.calls.spawns,1);assert.equal(setup.calls.terminations,1);assert.equal(setup.calls.logCloses,1);assert.deepEqual(setup.calls.peers,[1,0]);
});
test('DNS health failure stops DNS before publishing failure and tries to revoke remote peers',async t=>{
  const setup=await worker(t,{healthFails:true});await setup.recorded.promise;
  assert.equal(setup.calls.states[0],'failed');assert.equal(setup.child.exitCode,0);assert.deepEqual(setup.calls.peers,[1,0]);await setup.runtime.stop();
});
test('a disconnected OpenVPN backhaul revokes peers before publishing success or starting DNS',async t=>{
  const setup=await worker(t,{openvpnDisconnected:true});await setup.recorded.promise;
  assert.deepEqual(setup.calls.states,['failed']);assert.equal(setup.calls.spawns,0);assert.deepEqual(setup.calls.peers,[1,0]);await setup.runtime.stop();
});
test('a failed DNS termination retains the handle for final cleanup and does not skip peer revocation',async t=>{
  const setup=await worker(t,{healthFails:true,cleanupFailsOnce:true});await assert.rejects(setup.runtime.closed,/stopped/);
  assert.ok(setup.calls.terminations>=2);assert.equal(setup.child.exitCode,0);assert.equal(setup.calls.logCloses,1);assert.ok(setup.calls.peers.includes(0));
});
test('a task-state disk failure still cleans every owned DNS resource and revokes peers',async t=>{
  const setup=await worker(t,{recordFails:true});await assert.rejects(setup.runtime.closed,/Disk full/);
  assert.equal(setup.child.exitCode,0);assert.equal(setup.calls.logCloses,1);assert.ok(setup.calls.peers.includes(0));
});
test('an expired desired snapshot stops DNS while the next poll is still waiting',{timeout:5000},async t=>{
  const setup=await worker(t,{expiresIn:1500});await setup.recorded.promise;await setup.terminated.promise;
  assert.equal(setup.child.exitCode,0);await setup.runtime.stop();assert.equal(setup.calls.logCloses,1);
});
test('redirected DNS output never receives configuration writes or launches a child',async t=>{
  const setup=await worker(t,{redirected:true});await setup.recorded.promise;
  assert.equal(setup.calls.states[0],'failed');assert.equal(setup.calls.writes,0);assert.equal(setup.calls.spawns,0);assert.ok(setup.calls.peers.includes(0));await setup.runtime.stop();
});
test('DNS readiness requires matching A answer and authoritative nonrecursive flags',()=>{
  const header=Buffer.alloc(12);header.writeUInt16BE(42);header.writeUInt16BE(0x8500,2);header.writeUInt16BE(1,4);header.writeUInt16BE(1,6);
  const question=Buffer.from([1,120,0,0,1,0,1]),answer=Buffer.from([0xc0,12,0,1,0,1,0,0,0,30,0,4,10,42,0,2]);
  const packet=Buffer.concat([header,question,answer]);assert.equal(validateDnsAnswer(packet,42,'10.42.0.2'),true);
  assert.throws(()=>validateDnsAnswer(packet,42,'10.42.0.3'));
  const recursive=Buffer.from(packet);recursive.writeUInt16BE(0x8580,2);assert.throws(()=>validateDnsAnswer(recursive,42,'10.42.0.2'));
  assert.throws(()=>validateDnsAnswer(packet.subarray(0,packet.length-1),42,'10.42.0.2'));
});
