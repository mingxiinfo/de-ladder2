import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter,once } from 'node:events';
import { createConnection } from 'node:net';
import { mkdtemp,readFile,readdir,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import vm from 'node:vm';
import { launchElevatedRuntime,startGuardedElevation,ElevationRuntime } from '../src/windows-elevation.mjs';
import { startElevationWorker } from '../src/windows-elevation-worker.mjs';
import { messages,proof } from '../src/elevation-channel.mjs';
const sid='S-1-5-21-123-456-789-1001',bundle={packageRoot:'C:\\fixture',packageManifestDigest:'a'.repeat(64)};
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

function fakeGuard(){
  const child=new EventEmitter(),events=[];child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.stdin=new EventEmitter();
  child.stdin.end=()=>events.push('release');child.kill=()=>{events.push('kill-unprivileged-guard');child.emit('close',0);return true;};
  return {child,events,spawnProcess:()=>child};
}
test('expired guard ignores late launch and rejects only after its nonprivileged process releases locks',async()=>{
  const fake=fakeGuard(),controller=new AbortController();let rejected=false;
  const pending=startGuardedElevation({command:'fixed fixture',args:[],timeoutMs:1000},{signal:controller.signal,spawnProcess:fake.spawnProcess}).catch(error=>{rejected=true;throw error;});
  const error=Object.assign(new Error('fixture consent expired'),{code:'ELEVATION_CONSENT_TIMEOUT'});
  controller.abort(error);await sleep(10);assert.equal(rejected,false);assert.deepEqual(fake.events,['release']);
  fake.child.stdout.emit('data',Buffer.from('{"status":"launched","pid":1234}\n'));await sleep(10);assert.equal(rejected,false);
  fake.child.emit('close',0);await assert.rejects(pending,value=>value===error);assert.deepEqual(fake.events,['release']);
});

test('guard cancellation and normal launch retain their lock until explicit release',async()=>{
  for(const status of ['cancelled','launched']){
    const fake=fakeGuard(),pending=startGuardedElevation({command:'fixture',args:[],timeoutMs:1000},{spawnProcess:fake.spawnProcess});
    fake.child.stdout.emit('data',Buffer.from(JSON.stringify({status,pid:1234})+'\n'));
    const guard=await pending;assert.equal(guard.result.status,status);assert.deepEqual(fake.events,[]);
    const released=guard.release();assert.deepEqual(fake.events,['release']);fake.child.emit('close',0);await released;
  }
});

async function launcherFixture(t,onLaunch){
  const directory=await mkdtemp(join(tmpdir(),'qp-elevation-timeout-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  let descriptor,secret;
  const run=async invocation=>{
    const script=Buffer.from(invocation.args.at(-1),'base64').toString('utf16le');
    if(script.includes('ProtectedData')){secret=Buffer.from(JSON.parse(invocation.input).data,'base64');return {exitCode:0,stdout:Buffer.alloc(64,9).toString('base64')};}
    if(script.includes('SetAccessControl')){descriptor=JSON.parse(await readFile(JSON.parse(invocation.input).path));return {exitCode:0,stdout:'ok'};}
    return onLaunch({descriptor,secret,invocation});
  };
  return {directory,launch:timeoutMs=>launchElevatedRuntime({stateDir:directory,bundle,expectedRevision:1,sid,run,timeoutMs})};
}
test('expiry revokes descriptor and unauthenticated pipe before a delayed launch result or hello',async t=>{
  let socket,send,accepted=false,releaseLaunch,observed;
  const entered=new Promise(resolve=>{observed=resolve;});
  const fixture=await launcherFixture(t,async({descriptor,secret,invocation})=>{
    assert.ok(invocation.timeoutMs<=500);
    socket=createConnection(descriptor.pipe);send=messages(socket,message=>{if(message.type==='accepted')accepted=true;});await once(socket,'connect');observed();
    await new Promise(resolve=>{releaseLaunch=resolve;});
    send({type:'hello',id:descriptor.id,proof:proof(secret,'worker',descriptor.id)});
    return {exitCode:0,stdout:JSON.stringify({status:'launched',pid:process.pid})};
  });
  const pending=fixture.launch(500);await entered;
  await assert.rejects(pending,{code:'ELEVATION_CONSENT_TIMEOUT'});
  assert.deepEqual(await readdir(fixture.directory),[]);assert.equal(socket.destroyed,true);
  releaseLaunch();await sleep(20);assert.equal(accepted,false);
});

test('authenticated startup timeout drains worker initialization and cannot be revived by late readiness',async t=>{
  let release,entered,worker,closed=false,submitted=0;
  const gate=new Promise(resolve=>{release=resolve;}),began=new Promise(resolve=>{entered=resolve;});
  const fixture=await launcherFixture(t,async({descriptor,secret})=>{
    worker=await startElevationWorker('fixture','fixture',{readDescriptor:async()=>({...descriptor,secret:Buffer.from(secret)}),runtimeFactory:async()=>{
      entered();await gate;return {runner:{settled:async()=>{}},runtime:{close:async()=>{closed=true;},submit:async()=>{submitted++;}}};
    }});
    return {exitCode:0,stdout:JSON.stringify({status:'launched',pid:process.pid})};
  });
  const pending=fixture.launch(500);await began;await assert.rejects(pending,{code:'ELEVATION_STARTUP_TIMEOUT'});
  assert.deepEqual(await readdir(fixture.directory),[]);release();await worker.shutdown();assert.equal(closed,true);assert.equal(submitted,0);assert.equal(worker.socket.destroyed||worker.socket.writableEnded,true);
});

test('early ready cannot disable the shared deadline while the launcher response is still missing',async t=>{
  let socket,releaseLaunch;
  const fixture=await launcherFixture(t,async({descriptor,secret})=>{
    socket=createConnection(descriptor.pipe);const send=messages(socket,message=>{if(message.type==='accepted')send({type:'ready'});});
    socket.once('connect',()=>send({type:'hello',id:descriptor.id,proof:proof(secret,'worker',descriptor.id)}));
    await new Promise(resolve=>{releaseLaunch=resolve;});return {exitCode:0,stdout:JSON.stringify({status:'launched',pid:process.pid})};
  });
  await assert.rejects(fixture.launch(500),{code:'ELEVATION_STARTUP_TIMEOUT'});assert.deepEqual(await readdir(fixture.directory),[]);
  releaseLaunch();await sleep(20);assert.equal(socket.destroyed,true);
});

test('a failed authorization is retried only by a new request after any old worker lease has drained',async()=>{
  const profile=JSON.parse(await readFile(new URL('../examples/windows-internal.example.json',import.meta.url),'utf8'));
  let launches=0,idle=false,checks=0,snapshots=0;
  const status={status:{busy:false,managedHere:false},capabilities:{}},session={connected:true,call:async()=>{snapshots++;return status;}};
  const runtime=new ElevationRuntime({directory:'fixture',profile:async()=>({revision:1,profile})},{},bundle,{platform:'win32',localRuntime:{initialize:async()=>{},snapshot:async()=>status},windowsIdentity:async()=>({sid,elevated:false}),
    assertElevationIdle:async()=>{checks++;if(!idle)throw new Error('previous worker draining');},launchElevatedRuntime:async()=>{launches++;if(launches===1)throw Object.assign(new Error('timeout'),{code:'ELEVATION_STARTUP_TIMEOUT'});return session;}});
  await runtime.initialize();await assert.rejects(runtime.ensureElevated({expectedRevision:1}));assert.equal(launches,1);
  await assert.rejects(runtime.ensureElevated({expectedRevision:1}),/previous worker draining/);assert.equal(launches,1);assert.equal(checks,1);
  idle=true;await runtime.ensureElevated({expectedRevision:1});assert.equal(launches,2);assert.equal(runtime.elevationStatus().elevated,true);
  assert.equal(snapshots,0,'authorization must not wait on an extra snapshot RPC');
  session.call=async()=>{throw new Error('status read failed');};await assert.rejects(runtime.snapshot(),/status read failed/);assert.equal(runtime.elevationStatus().elevated,true);
});

test('authorization UI has cleanup headroom and reconciles HTTP timeout without replaying authorization or submitting work',async()=>{
  const source=await readFile(new URL('../ui/app.js',import.meta.url),'utf8');
  const declaration=source.slice(source.indexOf('async function ensureElevation('),source.indexOf('\nasync function saveSshCredential('));
  for(const result of ['ready','pending','unknown']){
    let elevation={available:true,elevated:false},calls=0,refreshed=0,budget;
    const context=vm.createContext({clearTimeout,notice(){},update(){},scheduleSetup(){},flushSetup:async()=>{},elevationPrompt:()=>'',elevationStatus:()=>elevation,
      api:async(path,method,body,options)=>{calls++;budget=options.timeoutMs;throw Object.assign(new Error('raw browser timeout'),{name:'TimeoutError'});},
      refresh:async()=>{refreshed++;if(result==='unknown')throw new Error('offline');elevation={available:true,elevated:result==='ready',requesting:result==='pending'};}});
    vm.runInContext('let elevating=false, setupTimer, revision=1;\n'+declaration,context);
    await assert.rejects(context.ensureElevation(),error=>error.code==='ELEVATION_STATUS_UNCONFIRMED'&&!error.message.includes('raw browser timeout')&&!error.message.includes('重复创建同一任务'));
    assert.equal(budget,180000);assert.equal(calls,1);assert.equal(refreshed,1);assert.equal(vm.runInContext('elevating',context),false);
  }
  let calls=0,reads=0;
  const context=vm.createContext({clearTimeout,notice(){},update(){},scheduleSetup(){},flushSetup:async()=>{},elevationPrompt:()=>'',elevationStatus:()=>({available:true,elevated:false}),
    api:async()=>{calls++;return {elevated:true};},refresh:async()=>{reads++;throw Object.assign(new Error('status timeout'),{name:'TimeoutError'});}});
  vm.runInContext('let elevating=false, setupTimer, revision=1;\n'+declaration,context);
  await assert.rejects(context.ensureElevation(),error=>error.code==='ELEVATION_STATUS_READ_FAILED'&&error.message.includes('授权已完成'));
  assert.equal(calls,1);assert.equal(reads,1);
});
