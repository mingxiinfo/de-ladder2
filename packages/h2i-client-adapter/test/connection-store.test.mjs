import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir,symlink,link} from 'node:fs/promises';
import {join} from 'node:path';
import {X509Certificate} from 'node:crypto';
import {createConnectionStore,connectionId,connectionLimit} from '../src/connection-store.mjs';
import {importClientProfile} from '../src/profile.mjs';
import {fixture,setOrigin} from './helpers.mjs';

function connection(f,number=0){const value=structuredClone(f.profile);value.deploymentId=`device-${number}`;setOrigin(value,`https://device-${number}.invalid`);return importClientProfile(value);}

test('stores only normalized public configuration, restores the selected connection, and deduplicates with a fixed recent limit',async t=>{
  const f=await fixture(t),file=join(f.dir,'connections.json');let time=Date.now();const store=createConnectionStore({directory:f.dir,now:()=>time});
  assert.deepEqual(await store.load(),{currentId:null,connections:[],error:null});
  const value=structuredClone(f.profile);value.password='fixture-password';value.token='fixture-token';value.network.privateKey='fixture-private';value.trust.otp='fixture-code';
  value.deviceAccess={deviceCode:'123456789',accessScope:'published-services',password:'fixture-password',token:'fixture-token'};
  const normalized=importClientProfile(value);await store.save({...normalized,password:'fixture-password'});
  const text=await readFile(file,'utf8');for(const secret of ['fixture-password','fixture-token','fixture-private','fixture-code','access_token','PRIVATE KEY'])assert.equal(text.includes(secret),false);
  assert.equal(JSON.parse(text).entries[0].caPem,normalized.caPem);assert.deepEqual(store.get(connectionId(normalized)).imported.profile,normalized.profile);
  const restarted=createConnectionStore({directory:f.dir});await restarted.load();assert.deepEqual(restarted.get(connectionId(normalized)).imported.profile.deviceAccess,{deviceCode:'123456789',accessScope:'published-services'});
  for(let i=0;i<=connectionLimit;i++){time++;await store.save(connection(f,i));}
  assert.equal(store.list().length,connectionLimit);assert.equal(store.list().at(-1).deploymentId,'device-1');
  const previous=connection(f,3);time++;await store.select(connectionId(previous));assert.equal(store.list()[0].deploymentId,'device-3');
  await store.save(previous);assert.equal(store.list().filter(value=>value.id===connectionId(previous)).length,1);
  const restored=createConnectionStore({directory:f.dir});const result=await restored.load();assert.equal(result.currentId,connectionId(previous));assert.equal(result.connections[0].current,true);assert.equal(result.connections[0].available,true);
  assert.equal('password' in restored.get(result.currentId),false);assert.equal('client' in result,false);assert.equal('network' in result,false);
});

test('a damaged entry does not disable a valid connection, and is never silently written back or removed',async t=>{
  const f=await fixture(t),file=join(f.dir,'connections.json'),store=createConnectionStore({directory:f.dir});await store.load();await store.save(connection(f,1));await store.save(connection(f,2));
  const saved=JSON.parse(await readFile(file,'utf8')),invalidId=saved.entries[0].id,validId=saved.entries[1].id;saved.entries[0].caPem='corrupted CA';saved.entries[0].password='must-not-be-copied';
  const damaged=JSON.stringify(saved);await writeFile(file,damaged);
  const restored=createConnectionStore({directory:f.dir});const result=await restored.load();assert.match(result.error,/部分连接资料/);assert.equal(result.connections.filter(value=>value.available).length,1);assert.throws(()=>restored.get(invalidId),/不可用/);
  assert.equal(restored.get(validId).imported.profile.deploymentId,'device-1');await restored.select(validId);assert.equal(await readFile(file,'utf8'),damaged);assert.match(restored.snapshot().error,/当前窗口/);
  await restored.forget(invalidId);assert.equal(restored.snapshot().error,null);const repaired=await readFile(file,'utf8');assert.equal(repaired.includes('must-not-be-copied'),false);assert.equal(JSON.parse(repaired).entries.length,1);
});

test('invalid JSON and expired CA fail closed, preserving the original bytes during subsequent imports',async t=>{
  const f=await fixture(t),file=join(f.dir,'connections.json');await writeFile(file,'{ damaged');
  const broken=createConnectionStore({directory:f.dir}),initial=await broken.load();assert.match(initial.error,/原文件已保留/);assert.ok(initial.error.includes(f.dir));assert.match(initial.error,/先退出 Connect/);assert.match(initial.error,/改名.*保留备份.*重启/);await broken.save(connection(f));assert.equal(await readFile(file,'utf8'),'{ damaged');assert.equal(broken.list().length,1);assert.match(broken.snapshot().error,/当前窗口/);assert.match(broken.snapshot().error,/改名.*保留备份/);
  const directory=join(f.dir,'expiry');await mkdir(directory);const fresh=createConnectionStore({directory});await fresh.load();await fresh.save(connection(f));const original=await readFile(join(directory,'connections.json'),'utf8');
  const expired=createConnectionStore({directory,now:()=>Date.parse(new X509Certificate(f.ca).validTo)+1});const result=await expired.load();assert.equal(result.connections[0].available,false);assert.throws(()=>expired.get(result.currentId),/不可用/);assert.equal(await readFile(join(directory,'connections.json'),'utf8'),original);
});

test('concurrent file edits do not get overwritten, while the newly imported connection remains usable in memory',async t=>{
  const f=await fixture(t),file=join(f.dir,'connections.json'),store=createConnectionStore({directory:f.dir});await store.load();await store.save(connection(f,1));
  const modified=(await readFile(file,'utf8'))+' ';await writeFile(file,modified);await store.save(connection(f,2));assert.equal(await readFile(file,'utf8'),modified);assert.equal(store.list()[0].deploymentId,'device-2');assert.match(store.snapshot().error,/未能保存/);
});

test('directory redirects and hard-linked store files are rejected without modifying their target',async t=>{
  const f=await fixture(t),outside=join(f.dir,'outside'),redirect=join(f.dir,'redirect');await mkdir(outside);await symlink(outside,redirect,'junction');
  const sentinel=join(outside,'connections.json');await writeFile(sentinel,'unchanged');const redirected=createConnectionStore({directory:redirect});assert.match((await redirected.load()).error,/无法读取/);await redirected.save(connection(f));assert.equal(await readFile(sentinel,'utf8'),'unchanged');
  await link(sentinel,join(f.dir,'connections.json'));const hardlinked=createConnectionStore({directory:f.dir});assert.match((await hardlinked.load()).error,/无法读取/);await hardlinked.save(connection(f));assert.equal(await readFile(sentinel,'utf8'),'unchanged');
});

test('a repeated trusted import updates the saved configuration instead of retaining stale scope',async t=>{
  const f=await fixture(t),store=createConnectionStore({directory:f.dir});await store.load();const first=connection(f);await store.save(first);
  const changed=structuredClone(first.profile);changed.network.lanCidrs=['192.168.8.0/24'];const second=importClientProfile(changed,first.caPem);assert.equal(connectionId(first),connectionId(second));await store.save(second);
  const reopened=createConnectionStore({directory:f.dir});const result=await reopened.load();assert.equal(result.connections.length,1);assert.deepEqual(reopened.get(result.currentId).imported.profile.network.lanCidrs,['192.168.8.0/24']);
});
