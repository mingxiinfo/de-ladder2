import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import { createConnection } from 'node:net';
import { startBootstrapServer } from '../src/server.mjs';
import { BootstrapState, PreflightTasks, acquireStateLock } from '../src/state.mjs';

const example = JSON.parse(await readFile(new URL('../examples/windows-internal.example.json', import.meta.url), 'utf8'));
test('manual SSH checks use transient credentials and never persist them in task state',async t=>{
  let received,invocation;
  const {app,call}=await fixture(t,{local:async()=>({status:'passed',checks:[]}),domestic:async(_profile,options)=>{invocation=options;received=options.sshPassword;return {status:'passed',checks:[]};}});
  const response=await call('/api/preflight','POST',{profile:example,scope:'domestic',requestId:'manual-password-check',sshPassword:'fixture-transient-password'});
  assert.equal(response.status,202);await app.tasks.settled();
  assert.equal(received,'fixture-transient-password');assert.equal(invocation.sshPassword,'');
  assert.doesNotMatch(JSON.stringify(await app.state.tasks()),/fixture-transient-password|sshPassword/);
  assert.equal((await call('/api/preflight','POST',{profile:example,scope:'local',requestId:'local-reject-password',sshPassword:'fixture'})).status,422);
});
async function fixture(t, inspectors) {
  const directory = await mkdtemp(join(tmpdir(), 'launcher-bootstrap-test-'));
  const app = await startBootstrapServer({ stateDir: directory, port: 0, inspectors });
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const call = (route, method = 'GET', body, headers = {}) => fetch(`${app.url}${route}`, {
    method, headers: { Authorization: `Bearer ${app.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  return { app, call, directory };
}

test('console shutdown drains an accepted preflight before releasing its state lock', { timeout: 5000 }, async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { app, call, directory } = await fixture(t, { local: async () => { await gate; return { status: 'passed', checks: [] }; } });
  const accepted = await call('/api/preflight', 'POST', { profile: example, scope: 'local', requestId: 'shutdown-preflight-test' });
  assert.equal(accepted.status, 202);
  const task = await accepted.json();
  let finished = false;
  const closing = app.close().then(() => { finished = true; });
  try {
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(finished, false);
    await assert.rejects(acquireStateLock(directory));
  } finally { release(); await closing; }
  assert.equal((await app.state.task(task.taskId)).status, 'completed');
});

test('shutdown closes speculative browser sockets after draining accepted writes and responses', { timeout: 5000 }, async t => {
  const { app, call } = await fixture(t);
  const speculative = createConnection({ host: '127.0.0.1', port: Number(new URL(app.url).port) });
  speculative.on('error', () => {});
  await once(speculative, 'connect');
  t.after(() => speculative.destroy());
  const disconnected = once(speculative, 'close');
  let entered, release;
  const began = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const save = app.state.saveProfile.bind(app.state);
  app.state.saveProfile = async (...args) => { entered(); await gate; return save(...args); };
  const saving = call('/api/profile', 'PUT', { profile: example, expectedRevision: 0 });
  await began;
  let finished = false;
  const closing = app.close().then(() => { finished = true; });
  try {
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(finished, false);
  } finally { release(); }
  const response = await saving;
  assert.equal(response.status, 200);
  assert.equal((await response.json()).revision, 1);
  await closing; await disconnected;
  assert.equal((await app.state.profile()).revision, 1);
});

test('loopback API requires token and rejects foreign origins/Host, while UI has restrictive headers', async t => {
  const { app, call } = await fixture(t);
  assert.equal(app.server.address().address, '127.0.0.1');
  const page = await fetch(app.url);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(await page.text(), /<title>QP Tunnel · 本设备<\/title>/);
  assert.equal((await fetch(`${app.url}/api/state`)).status, 401);
  assert.equal((await call('/api/state', 'GET', null, { Origin: 'https://example.org' })).status, 403);
  // A browser DNS-rebinding request would carry its foreign Host header.
  const { request } = await import('node:http');
  const status = await new Promise((resolve,reject) => {
    const req = request(`${app.url}/api/state`, { headers: { Host: 'example.org', Authorization: `Bearer ${app.token}` } }, res => { res.resume(); resolve(res.statusCode); });
    req.on('error',reject); req.end();
  });
  assert.equal(status, 403);
});

test('profile save validates, survives restart, and rejects stale concurrent writes', async t => {
  const { app, call, directory } = await fixture(t);
  const invalid = structuredClone(example); invalid.domestic.ssh.password = 'never-store-this';
  assert.equal((await call('/api/profile','PUT',{profile:invalid,expectedRevision:0})).status,422);
  assert.equal((await app.state.profile()).revision,0);
  const saves = await Promise.all([1,2].map(() => call('/api/profile','PUT',{profile:example,expectedRevision:0})));
  assert.deepEqual(saves.map(response=>response.status).sort(),[200,409]);
  const persisted = await new BootstrapState(directory).profile();
  assert.equal(persisted.revision,1);
  assert.deepEqual(persisted.profile,example);
  const state = await (await call('/api/state')).json();
  assert.equal(state.capabilities.installation,false);
});

test('preflight requests are idempotent across polls and duplicates cannot change targets', async t => {
  let calls = 0;
  const inspectors = { local: async () => { calls++; return {status:'blocked',checks:[{id:'dns',status:'blocked',message:'端口已占用'}]}; }, domestic: async () => { throw new Error('must not run'); } };
  const { app, call } = await fixture(t,inspectors);
  const body = {profile:example,scope:'local',requestId:'same-request-123'};
  const responses = await Promise.all([call('/api/preflight','POST',body),call('/api/preflight','POST',body)]);
  const [a,b] = await Promise.all(responses.map(response=>response.json()));
  assert.equal(a.taskId,b.taskId);
  await app.tasks.settled(); assert.equal(calls,1);
  const task = await (await call(`/api/tasks/${a.taskId}`)).json();
  assert.equal(task.status,'blocked');
  assert.equal(task.result.checks[0].id,'dns');
  assert.equal((await call('/api/preflight','POST',{...body,scope:'domestic'})).status,409);
  assert.equal((await call('/api/install','POST',{})).status,400);
  assert.equal((await app.state.tasks()).length,1);
});

test('interrupted task is preserved and marked unknown after restart without repeating inspection', async t => {
  const directory = await mkdtemp(join(tmpdir(),'launcher-state-test-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const state = new BootstrapState(directory); await state.initialize();
  const task = {taskId:'abcdefab-1234-1234-1234-abcdefabcdef',requestId:'restart-request',scope:'local',profileDigest:'digest',status:'running',createdAt:new Date().toISOString()};
  await state.writeTask(task);
  const restored = new BootstrapState(directory); await restored.initialize();
  assert.equal((await restored.task(task.taskId)).status,'interrupted');
  const runner = new PreflightTasks(restored,{local:()=>{throw new Error('must not restart automatically');}});
  assert.equal((await runner.submit({...task,profile:example})).status,'interrupted');
});

test('state directory has a single active bootstrap owner', async t => {
  const directory = await mkdtemp(join(tmpdir(),'launcher-lock-test-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const unlock = await acquireStateLock(directory);
  await assert.rejects(acquireStateLock(directory),/已有引导服务/);
  await unlock();
  const again = await acquireStateLock(directory); await again();
});

test('Windows kernel lock excludes another process and releases after a crash', {skip:process.platform !== 'win32'}, async t => {
  const directory = await mkdtemp(join(tmpdir(),'launcher-process-lock-'));
  const source = `import {acquireStateLock} from ${JSON.stringify(new URL('../src/state.mjs',import.meta.url).href)}; await acquireStateLock(${JSON.stringify(directory)}); console.log('ready'); setInterval(()=>{},1000);`;
  const child = spawn(process.execPath,['--input-type=module','-e',source],{stdio:['ignore','pipe','pipe'],windowsHide:true});
  t.after(async()=>{child.kill();await rm(directory,{recursive:true,force:true});});
  await once(child.stdout,'data');
  await assert.rejects(acquireStateLock(directory),/已有引导服务/);
  const exited=once(child,'exit'); child.kill(); await exited;
  const unlock=await acquireStateLock(directory); await unlock();
});

test('plan preview has no task side effects and never declares unimplemented installation ready', async t => {
  const {app,call} = await fixture(t);
  const response = await call('/api/plan','POST',{profile:example});
  assert.equal(response.status,200);
  const plan = await response.json();
  assert.equal(plan.readyToInstall,false);
  assert.ok(plan.steps.some(step=>step.status==='blocked'));
  assert.deepEqual(await app.state.tasks(),[]);
  assert.equal((await call('/api/preflight','POST',{profile:example,scope:'shell',requestId:'abcdefgh'})).status,400);
  assert.equal((await call('/api/tasks/../../profile.json')).status,404);
});

test('a transient running-state write failure leaves a failed task without executing inspection', async t => {
  let calls = 0;
  const {app,call} = await fixture(t,{local:async()=>{calls++;return {status:'passed',checks:[]};}});
  const writeTask = app.state.writeTask.bind(app.state);
  app.state.writeTask = async task => {
    if (task.status === 'running') throw Object.assign(new Error('private storage detail'),{code:'EBUSY'});
    return writeTask(task);
  };
  const task = await (await call('/api/preflight','POST',{profile:example,scope:'local',requestId:'transient-write-failure'})).json();
  await app.tasks.settled();
  const persisted = await app.state.task(task.taskId);
  assert.equal(persisted.status,'failed');
  assert.equal(calls,0);
  assert.equal(JSON.stringify(persisted).includes('private storage detail'),false);
  const state = await (await call('/api/state')).json();
  assert.equal(state.taskError,null);
});

test('persistent task write failure is visible and prevents new or repeated inspection submissions', async t => {
  let calls = 0;
  const {app,call} = await fixture(t,{local:async()=>{calls++;return {status:'passed',checks:[]};}});
  const writeTask = app.state.writeTask.bind(app.state);
  app.state.writeTask = async task => {
    if (task.status !== 'queued') throw Object.assign(new Error('private storage detail'),{code:'ENOSPC'});
    return writeTask(task);
  };
  const body = {profile:example,scope:'local',requestId:'persistent-write-failure'};
  assert.equal((await call('/api/preflight','POST',body)).status,202);
  await app.tasks.settled();
  const state = await (await call('/api/state')).json();
  assert.match(state.taskError,/任务状态无法保存/);
  assert.equal(state.taskError.includes('private storage detail'),false);
  assert.equal(calls,0);
  for (const requestId of [body.requestId,'another-request-after-failure']) {
    assert.equal((await call('/api/preflight','POST',{...body,requestId})).status,503);
  }
  assert.equal((await app.state.tasks()).length,1);
});

test('failure to persist a queued task returns 503 without dispatching inspection', async t => {
  let calls = 0;
  const {app,call} = await fixture(t,{local:async()=>{calls++;return {status:'passed',checks:[]};}});
  app.state.writeTask = async () => { throw Object.assign(new Error('write denied'),{code:'EACCES'}); };
  assert.equal((await call('/api/preflight','POST',{profile:example,scope:'local',requestId:'initial-write-failure'})).status,503);
  await app.tasks.settled();
  assert.equal(calls,0);
  assert.deepEqual(await app.state.tasks(),[]);
  assert.match((await (await call('/api/state')).json()).taskError,/任务状态无法保存/);
});

test('shutdown holds the state lock until a disconnected client profile save has settled', async t => {
  const {app,directory} = await fixture(t);
  let entered, release;
  const saveEntered = new Promise(resolve=>{entered=resolve;});
  const continueSave = new Promise(resolve=>{release=resolve;});
  const saveProfile = app.state.saveProfile.bind(app.state);
  app.state.saveProfile = async (...args) => { entered(); await continueSave; return saveProfile(...args); };
  const body = JSON.stringify({profile:example,expectedRevision:0});
  const req = request(`${app.url}/api/profile`,{method:'PUT',headers:{
    Authorization:`Bearer ${app.token}`,'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)
  }});
  req.on('error',()=>{}); req.end(body);
  await saveEntered;
  const disconnected = new Promise(resolve=>req.once('close',resolve)); req.destroy(); await disconnected;
  let closed = false;
  const closing = app.close().then(()=>{closed=true;});
  try {
    await new Promise(resolve=>setImmediate(resolve));
    await assert.rejects(acquireStateLock(directory),/已有引导服务/);
    assert.equal(closed,false);
  } finally {
    release(); await closing;
  }
  assert.equal((await app.state.profile()).revision,1);
  const unlock = await acquireStateLock(directory); await unlock();
  await app.close();
});

test('concurrent task polling and duplicate submissions do not interfere with atomic state commits', async t => {
  let calls = 0;
  const {app,call} = await fixture(t,{local:async()=>{calls++;return {status:'passed',checks:[]};}});
  for (let iteration = 0; iteration < 10; iteration++) {
    const body = {profile:example,scope:'local',requestId:`concurrent-state-${iteration}`};
    const [first,second,poll] = await Promise.all([
      call('/api/preflight','POST',body),call('/api/preflight','POST',body),call('/api/state')
    ]);
    const a = await first.json(); const b = await second.json();
    assert.equal((await poll.json()).taskError,null);
    assert.equal(a.taskId,b.taskId);
    await app.tasks.settled();
    assert.equal((await app.state.task(a.taskId)).status,'completed');
  }
  assert.equal(calls,10);
  assert.equal(app.tasks.taskError,null);
});

test('startup waits for an orphan elevated worker before recovering its persisted tasks', { skip: process.platform !== 'win32' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'launcher-worker-recovery-'));
  const state = new BootstrapState(directory);
  await state.initialize();
  const taskId = '00000000-0000-4000-8000-000000000040';
  await state.writeTask({ taskId, kind: 'runtime', action: 'deploy-network', status: 'running', createdAt: new Date().toISOString() });
  let releaseWorker = await acquireStateLock(join(directory, 'elevation-session'));
  let app;
  t.after(async () => {
    if (releaseWorker) await releaseWorker();
    if (app) await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  await assert.rejects(startBootstrapServer({ stateDir: directory, port: 0 }), /管理员会话仍在结束任务/);
  assert.equal((await state.task(taskId)).status, 'running');
  // Failed startup must release its own lease, but keep the worker's task untouched.
  const releaseParent = await acquireStateLock(directory); await releaseParent();
  await releaseWorker(); releaseWorker = null;
  app = await startBootstrapServer({ stateDir: directory, port: 0 });
  assert.equal((await app.state.task(taskId)).status, 'interrupted');
  assert.equal((await app.state.tasks()).length, 1);
});

test('authenticated diagnostic export stays available during work, is redacted and never requests elevation', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { app, call } = await fixture(t, { local: async () => { await gate; return { status: 'passed', checks: [] }; } });
  let elevated = 0;
  app.runtime.ensureElevated = async () => { elevated++; throw new Error('unexpected elevation'); };
  const oldTaskId = '00000000-0000-4000-8000-000000000041';
  await app.state.writeTask({ taskId: oldTaskId, kind: 'runtime', scope: 'deploy-network', status: 'failed',
    createdAt: new Date().toISOString(), error: 'password=fixture-diagnostic-secret', errorCode: 'SITE_NETWORK_PUBLIC' });
  try {
    assert.equal((await call('/api/preflight', 'POST', { profile: example, scope: 'local', requestId: 'diagnostic-while-busy' })).status, 202);
    const response = await call('/api/diagnostics/export');
    assert.equal(response.status, 200); assert.match(response.headers.get('content-disposition'), /^attachment; filename="QP-Tunnel-diagnostics-.*\.json"$/);
    assert.match(response.headers.get('cache-control'), /no-store/);
    const raw = await response.text(), report = JSON.parse(raw);
    assert.equal(report.product, 'QP Tunnel'); assert(report.timeline.some(entry => entry.code === 'TASK_QUEUED' || entry.code === 'TASK_RUNNING'));
    assert(report.timeline.some(entry => entry.code === 'SITE_NETWORK_PUBLIC'));
    assert(!raw.includes('fixture-diagnostic-secret')); assert(!raw.includes(app.token));
    assert.equal(report.privacy.uploaded, false); assert.equal(elevated, 0);
    assert.equal((await call('/api/diagnostics?file=C:/private')).status, 400);
    assert.equal((await fetch(`${app.url}/api/diagnostics/export`)).status, 401);
    assert.equal((await call('/api/diagnostics', 'GET', undefined, { Origin: 'https://outside.example' })).status, 403);
  } finally { release(); await app.tasks.settled(); }
});
