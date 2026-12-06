import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { startBootstrapServer } from '../src/server.mjs';
import { BootstrapState } from '../src/state.mjs';
import { createPlan } from '../src/plan.mjs';
import { validateServiceRules } from '../../launcher-runtime/src/service-rules.mjs';

const example = JSON.parse(await readFile(new URL('../examples/windows-internal.example.json', import.meta.url), 'utf8'));
const clone = value => structuredClone(value);
const business = { id: 'real-business', name: 'QP Tunnel Demo', protocol: 'http', upstream: { host: '127.0.0.1', port: 3001, scheme: 'http' }, internalPort: 13001, domesticPort: 3001, access: 'public', enabled: true };
const health = url => fetch(url, { headers: { Connection: 'close' } }).then(response => response.json());

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'qp-demo-api-')), profile = clone(example);
  profile.internal.dataDir = join(directory, 'runtime');
  const state = new BootstrapState(directory); await state.initialize(); await state.saveProfile(profile, 0);
  const configFile = join(profile.internal.dataDir, 'runtime.json');
  await state.saveRuntimeReference({ schemaVersion: 1, configFile, deploymentId: profile.deploymentId,
    profileDigest: createPlan(profile).profileDigest, profileRevision: 1 });
  const config = { schemaVersion: 1, profile, serviceInstall: { schemaVersion: 1 } };
  const model = { revision: 1, appliedRevision: 1, services: [clone(business)], appliedServices: [clone(business)], task: null,
    capabilities: { autoInternalPort: true, publicHttp: true }, ports: { publicHost: 'demo.example.test' }, gateway: { phase: 'ready', listeners: [] } };
  const flags = { authorized: true, failRemoval: false, beforeTask: null }, calls = [], writes = [], tasks = new Map(), apps = [];
  const dependencies = { verifyBundle: async () => true, verifyNetworkBundle: async () => false,
    operations: { ownedRuntimeConfig: async file => {
      assert.equal(file, configFile);
      if (!flags.authorized) throw Object.assign(new Error('fixture protected configuration'), { code: 'EPERM' });
      return config;
    }, readStatus: async () => ({ state: 'ready' }) },
    serviceOperations: { inspectInstalledWindowsService: async () => ({ installed: true, owned: true, state: 'Running', ready: true }) },
    adminOperations: { requestServices: async (owned, options) => {
      assert.equal(owned, config); calls.push(options.method === 'PUT' ? 'put' : options.taskId ? 'task' : 'services');
      if (options.method === 'PUT') {
        const input = options.body, previous = tasks.get(input.requestId);
        if (previous) return { taskId: previous.id, revision: previous.revision };
        if (model.revision !== input.expectedRevision) throw Object.assign(new Error('服务版本冲突'), { code: 'SERVICE_REVISION_CONFLICT', status: 409 });
        const services = validateServiceRules(profile, input.services.map((rule, index) => ({ ...rule, internalPort: rule.internalPort ?? 47000 + index })));
        const task = { id: input.requestId, revision: ++model.revision, services, status: 'queued', events: [],
          rejected: flags.failRemoval && !services.some(rule => rule.id !== business.id) };
        model.services = clone(services); model.task = task; tasks.set(task.id, task); writes.push(clone(input));
        return { taskId: task.id, revision: task.revision };
      }
      if (options.taskId) {
        const task = tasks.get(options.taskId);
        if (!task) throw Object.assign(new Error('任务不存在'), { code: 'SERVICE_TASK_NOT_FOUND', status: 404 });
        if (flags.beforeTask) await flags.beforeTask(task);
        if (task.status === 'queued') {
          if (task.rejected) { task.status = 'failed'; task.error = { code: 'SERVICE_REMOTE_REJECTED', message: '公网变更失败并已回退' }; }
          else { task.status = 'completed'; task.error = null; model.appliedServices = clone(task.services); model.appliedRevision = task.revision; }
        }
        return clone(task);
      }
      return clone(model);
    } }
  };
  const options = { stateDir: directory, port: 0, runtimeBundle: { coreDir: join(directory, 'core'), postgresDir: join(directory, 'postgres') },
    runtimeDependencies: dependencies, inspectors: { local: async () => { throw new Error('No host inspection'); }, domestic: async () => { throw new Error('No SSH'); } } };
  const launch = async () => {
    const app = await startBootstrapServer(options); apps.push(app);
    const beginClose = app.runtime.beginClose.bind(app.runtime);
    app.runtime.beginClose = () => { calls.push('begin-close'); beginClose(); };
    return app;
  };
  const app = await launch();
  t.after(async () => {
    flags.authorized = true; flags.failRemoval = false; flags.beforeTask = null;
    for (const instance of apps) await instance.close();
    await rm(directory, { recursive: true, force: true });
  });
  const call = (path, body, headers = {}) => fetch(app.url + path, { method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: 'Bearer ' + app.token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const start = async () => { const response = await call('/api/demo/start', {}); assert.equal(response.status, 200); return response.json(); };
  const publish = async demo => {
    const response = await call('/api/demo/publish', { expectedRevision: model.revision, service: demo.publication.service });
    assert.equal(response.status, 200, await response.clone().text()); return response.json();
  };
  return { app, call, start, publish, model, flags, calls, writes, directory, launch, options };
}

test('HTTP start and publish preserve other services and stop removes only the recorded Demo rule', async t => {
  const f = await fixture(t), local = await f.start();
  assert.equal(local.publication.state, 'local'); assert.equal(f.writes.length, 0);
  const published = await f.publish(local);
  assert.equal(published.publication.state, 'published'); assert.equal(published.publication.applied.upstreamPort, local.port);
  assert.equal((await health(published.healthUrl)).instanceId, published.instanceId);
  assert.deepEqual(f.model.appliedServices.find(rule => rule.id === business.id), business);
  assert.equal((await f.call('/api/state').then(response => response.json())).demo.publication.serviceId, published.publication.serviceId);
  const stopped = await f.call('/api/demo/stop', {}).then(response => response.json());
  assert.equal(stopped.running, false); assert.deepEqual(f.model.appliedServices, [business]);
  await assert.rejects(fetch(local.url));
  const next = await f.start(); assert.equal(next.port, local.port); assert.equal(next.publication.serviceId, local.publication.serviceId);
});

test('publish HTTP boundary checks authorization, origins, payloads and current system permission', async t => {
  const f = await fixture(t), local = await f.start(), body = { expectedRevision: 1, service: local.publication.service };
  for (const [headers, status] of [[{ Authorization: '' }, 401], [{ Origin: 'https://foreign.example' }, 403],
    [{ 'Sec-Fetch-Site': 'cross-site' }, 403], [{ 'Content-Type': 'text/plain' }, 415]]) {
    assert.equal((await f.call('/api/demo/publish', body, headers)).status, status);
  }
  for (const value of [{}, { ...body, expectedRevision: -1 }, { ...body, service: [] }, { ...body, destination: 'foreign' }]) {
    assert.equal((await f.call('/api/demo/publish', value)).status, 400);
  }
  assert.equal((await f.call('/api/demo/publish?port=1234', body)).status, 400);
  assert.equal((await f.call('/api/demo/publish', { ...body, service: { ...body.service, id: business.id } })).status, 422);
  assert.equal((await f.call('/api/demo/publish', { ...body, expectedRevision: 0 })).status, 409);
  f.flags.authorized = false;
  const cached = await f.call('/api/runtime/services').then(response => response.json());
  assert.equal(cached.readState.source, 'cache'); assert.equal(cached.capabilities.readOnly, true);
  const denied = await f.call('/api/demo/publish', body); assert.equal(denied.status, 409);
  assert.equal((await denied.json()).code, 'DEMO_AUTHORIZATION_REQUIRED'); assert.equal(f.writes.length, 0);
  f.flags.authorized = true; await f.publish(local);
});

test('HTTP restart updates the live listener only after mapping apply; occupied ports preserve the original', async t => {
  const f = await fixture(t), first = await f.publish(await f.start());
  const occupied = createServer(); await new Promise(resolve => occupied.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => occupied.close(resolve)));
  const rejected = await f.call('/api/demo/restart', { port: occupied.address().port });
  assert.equal(rejected.status, 422); assert.equal((await rejected.json()).code, 'DEMO_PORT_IN_USE');
  assert.equal((await health(first.healthUrl)).instanceId, first.instanceId); assert.equal(f.writes.length, 1); assert.equal(occupied.listening, true);
  f.flags.beforeTask = async task => {
    const rule = task.services.find(rule => rule.id === first.publication.serviceId);
    assert.equal((await health(first.healthUrl)).instanceId, first.instanceId);
    assert.equal((await health(`http://127.0.0.1:${rule.upstream.port}/healthz`)).listening.port, rule.upstream.port);
  };
  const response = await f.call('/api/demo/restart', { port: 0 }); assert.equal(response.status, 200);
  const next = await response.json(); f.flags.beforeTask = null;
  assert.notEqual(next.port, first.port); assert.equal(next.publication.applied.domesticPort, first.publication.applied.domesticPort);
  assert.equal(next.publication.applied.internalPort, first.publication.applied.internalPort);
  assert.equal((await health(next.healthUrl)).instanceId, next.instanceId); await assert.rejects(fetch(first.url));
});

test('failed exit cleanup retains HTTP, Demo and the state lock; retry cleans before runtime closes', async t => {
  const f = await fixture(t), first = await f.publish(await f.start());
  f.flags.failRemoval = true;
  await assert.rejects(f.app.close(), { code: 'DEMO_APPLY_FAILED' });
  assert.equal(f.calls.includes('begin-close'), false);
  const current = await f.call('/api/demo'); assert.equal(current.status, 200); assert.equal((await current.json()).instanceId, first.instanceId);
  assert.equal((await health(first.healthUrl)).instanceId, first.instanceId);
  await assert.rejects(startBootstrapServer(f.options), { code: 'BOOTSTRAP_LOCKED' });
  f.flags.failRemoval = false; await f.app.close();
  assert.deepEqual(f.model.appliedServices, [business]);
  assert.ok(f.calls.lastIndexOf('put') < f.calls.indexOf('begin-close'));
  await assert.rejects(fetch(f.app.url + '/api/demo')); await assert.rejects(fetch(first.url));
  const reopened = await f.launch();
  assert.equal((await fetch(reopened.url + '/api/demo', { headers: { Authorization: 'Bearer ' + reopened.token } }).then(response => response.json())).running, false);
  await reopened.close();
});

test('exit drains an accepted publication before withdrawing its mapping and closing the runtime', async t => {
  const f = await fixture(t), local = await f.start();
  let entered, release;
  const arrived = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
  f.flags.beforeTask = async () => { entered(); await gate; };
  const publish = f.publish(local); await arrived;
  const closing = f.app.close();
  assert.equal((await f.call('/api/demo')).status, 503);
  f.flags.beforeTask = null; release();
  const result = await publish; assert.equal(result.publication.state, 'published');
  await closing; assert.deepEqual(f.model.appliedServices, [business]);
  assert.ok(f.calls.lastIndexOf('put') < f.calls.indexOf('begin-close'));
  await assert.rejects(fetch(result.url));
});

test('HTTP can publish a new explicit port when a restored binding is occupied by another process', async t => {
  const f = await fixture(t), first = await f.publish(await f.start());
  const file = join(f.directory, 'demo-publication.json'), remembered = await readFile(file, 'utf8'), remoteBefore = clone(f.model);
  await f.app.close();
  // Recreate the durable snapshot of an interrupted console: runtime mapping retained,
  // temporary listener gone. This is fixture state, not a real process kill or deployment.
  await writeFile(file, remembered); Object.assign(f.model, remoteBefore);
  const occupied = createServer(); await new Promise(resolve => occupied.listen(first.port, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => occupied.close(resolve)));
  const restored = await f.launch();
  const call = (path, body) => fetch(restored.url + path, { method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + restored.token, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const conflict = await call('/api/demo/start', {}); assert.equal(conflict.status, 422); assert.equal((await conflict.json()).code, 'DEMO_PORT_IN_USE');
  const available = createServer(); await new Promise(resolve => available.listen(0, '127.0.0.1', resolve));
  const port = available.address().port; await new Promise(resolve => available.close(resolve));
  const state = await call('/api/demo').then(response => response.json());
  const response = await call('/api/demo/publish', { expectedRevision: f.model.revision,
    service: { ...state.publication.service, upstream: { host: '127.0.0.1', port, scheme: 'http' } } });
  assert.equal(response.status, 200, await response.clone().text()); const published = await response.json();
  assert.equal(published.port, port); assert.equal(published.publication.state, 'published');
  assert.equal((await health(published.healthUrl)).instanceId, published.instanceId);
  assert.equal(occupied.listening, true); assert.equal(occupied.address().port, first.port);
});

test('start cannot resume a persisted publication while another installation or runtime task is active', async t => {
  const f = await fixture(t), task = { taskId: randomUUID(), kind: 'runtime', scope: 'prepare', status: 'queued', createdAt: new Date().toISOString() };
  await f.app.state.writeTask(task);
  try {
    const response = await f.call('/api/demo/start', {}); assert.equal(response.status, 409);
    assert.equal(f.writes.length, 0); assert.equal((await f.call('/api/demo').then(response => response.json())).running, false);
  } finally { await f.app.state.writeTask({ ...task, status: 'completed', finishedAt: new Date().toISOString() }); }
});
