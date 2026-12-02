import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp,mkdir,readFile,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomicJson } from '../src/io.mjs';
import { reconcileH2iPeers,readAppliedH2iPeers } from '../src/h2i-peers.mjs';

async function fixture(t) {
  const directory=await mkdtemp(join(tmpdir(),'launcher-h2i-peers-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const profile=JSON.parse(await readFile(new URL('../../launcher-bootstrap/examples/windows-internal.example.json',import.meta.url),'utf8'));
  profile.internal.os=({win32:'windows',linux:'linux',darwin:'macos'})[process.platform];profile.internal.dataDir=directory;
  await writeFile(join(directory,'runtime-owner.json'),JSON.stringify({deploymentId:profile.deploymentId}));
  const runtime={profile},time=new Date('2026-12-02T00:00:00Z');
  const leases=[{leaseId:'lease-1',productId:'mx-h2i',identityKind:'user',leaseProfile:'employee',userId:'user-1',domesticSiteId:profile.domestic.id,
    publicKey:Buffer.alloc(32,1).toString('base64'),leaseIp:'10.204.0.1',status:'active',expiresAt:'2026-12-02T00:01:00Z',capabilityDigest:'must-not-export'}];
  let blocked=false,active=true;
  const store={listLauncherNetworkLeases:async()=>leases,getUserCenterUser:async userId=>({userId,status:active?'active':'disabled',appAccess:{deniedAppIds:[]}}),
    getLauncherProductUserAccess:async(productId,userId)=>({productId,userId,blocked})};
  const options={domain:{launcherNetworkLeaseIsActive:(lease,now)=>lease.status==='active'&&Date.parse(lease.expiresAt)>now.getTime()},
    now:()=>time,io:{privateDirectory:path=>mkdir(path,{recursive:true}),atomicJson}};
  return {runtime,time,leases,store,options,block:()=>{blocked=true;},disable:()=>{active=false;}};
}

test('desired peers contain only public lease fields and have stable generation across refreshes',async t=>{
  const f=await fixture(t);const first=await reconcileH2iPeers(f.store,f.runtime,f.options);
  assert.deepEqual(Object.keys(first.peers[0]),['publicKey','address','userId','leaseId']);
  assert.equal(first.peers[0].address,'10.204.0.1/32');
  assert.equal(first.generation,createHash('sha256').update(JSON.stringify(first.peers)).digest('hex'));
  f.time.setSeconds(5);const second=await reconcileH2iPeers(f.store,f.runtime,f.options);
  assert.equal(first.generation,second.generation);assert.notEqual(first.generatedAt,second.generatedAt);
  assert.equal(Date.parse(second.expiresAt)-Date.parse(second.generatedAt),15000);
  const persisted=await readFile(join(f.runtime.profile.internal.dataDir,'network','desired-peers.json'),'utf8');
  assert.equal(persisted.includes('must-not-export'),false);
});

test('revocation, disabled users, expired leases and released leases disappear on reconciliation',async t=>{
  for(const change of [f=>f.block(),f=>f.disable(),f=>{f.time.setMinutes(2);},f=>{f.leases[0].status='released';}]) {
    const f=await fixture(t);const before=await reconcileH2iPeers(f.store,f.runtime,f.options);change(f);
    const after=await reconcileH2iPeers(f.store,f.runtime,f.options);
    assert.equal(after.peers.length,0);assert.notEqual(after.generation,before.generation);
  }
});

test('missing explicit membership and foreign or malformed peers are never exported',async t=>{
  const f=await fixture(t);
  f.leases.push({...f.leases[0],leaseId:'foreign',domesticSiteId:'other'});
  f.leases.push({...f.leases[0],leaseId:'bad-ip',leaseIp:'192.0.2.50'});
  f.leases.push({...f.leases[0],leaseId:'bad-key',publicKey:'invalid'});
  assert.equal((await reconcileH2iPeers(f.store,f.runtime,f.options)).peers.length,1);
  f.store.getLauncherProductUserAccess=async()=>null;
  assert.equal((await reconcileH2iPeers(f.store,f.runtime,f.options)).peers.length,0);
});

test('applied evidence must match deployment, generation and freshness before reporting success',async t=>{
  const f=await fixture(t),desired=await reconcileH2iPeers(f.store,f.runtime,f.options),now=()=>f.time.getTime();
  assert.equal((await readAppliedH2iPeers(f.runtime,desired,{now})).ready,false);
  const evidence={schemaVersion:1,deploymentId:f.runtime.profile.deploymentId,generation:desired.generation,status:'applied',checkedAt:f.time.toISOString()};
  const read=async()=>JSON.stringify(evidence);
  assert.equal((await readAppliedH2iPeers(f.runtime,desired,{now,read})).ready,true);
  evidence.generation='different';assert.equal((await readAppliedH2iPeers(f.runtime,desired,{now,read})).ready,false);
  evidence.generation=desired.generation;evidence.status='failed';assert.equal((await readAppliedH2iPeers(f.runtime,desired,{now,read})).ready,false);
  evidence.status='applied';evidence.checkedAt='2026-12-01T23:59:30Z';assert.equal((await readAppliedH2iPeers(f.runtime,desired,{now,read})).ready,false);
  f.time.setSeconds(16);assert.equal((await readAppliedH2iPeers(f.runtime,desired,{now,read})).code,'native_desired_peers_expired');
});
