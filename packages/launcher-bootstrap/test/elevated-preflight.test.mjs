import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { startBootstrapServer } from '../src/server.mjs';
import { RuntimeController } from '../src/runtime-controller.mjs';
import { validateRuntimeRequest } from '../src/windows-elevation-worker.mjs';
import { createPlan } from '../src/plan.mjs';

const profile = JSON.parse(await readFile(new URL('../examples/windows-internal.example.json', import.meta.url), 'utf8'));
const profileDigest = createPlan(profile).profileDigest;
const blocked = message => ({ status: 'blocked', checks: [{ id: 'data-path', status: 'blocked', message }] });
const snapshot = () => ({
  status: { prepared: false, busy: false, managedHere: false, profileMatches: false },
  capabilities: { available: true, prepare: true, stop: false, reason: null },
  network: { capabilities: { available: true }, status: { phase: 'idle' } },
  service: { capabilities: { available: true }, status: { installed: false, ready: false } },
});

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'qp-tunnel-elevated-preflight-'));
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  const localReads = [], calls = [];
  let launches = 0, inspectFailure = null;
  const session = {
    connected: true,
    async call(method, args = []) {
      calls.push({ method, args: structuredClone(args) });
      validateRuntimeRequest({ type: 'request', id: '1', method, args });
      if (method === 'snapshot') return snapshot();
      if (method === 'inspectLocal') {
        if (inspectFailure) throw inspectFailure;
        return blocked('authorized-session-check');
      }
      if (['close', 'beginClose'].includes(method)) return;
      throw new Error(`Unexpected mutation or remote operation: ${method}`);
    },
    disconnect() { this.connected = false; },
  };
  const localRuntime = {
    initialize: async () => {}, snapshot: async () => snapshot(),
    beginClose() {}, close: async () => {}, assertProfileChangeAllowed() {},
    submit: async () => { throw new Error('Must not install local services'); },
  };
  let app;
  t.after(async () => { try { await app?.close(); } finally { await rm(directory, { recursive: true, force: true }); } });
  app = await startBootstrapServer({ stateDir: directory, port: 0,
    runtimeBundle: { packageRoot: directory, packageManifestDigest: 'a'.repeat(64) },
    // Keep the default server inspectors: this is the production routing regression.
    elevationDependencies: {
      platform: 'win32', localRuntime,
      windowsIdentity: async () => ({ sid: 'S-1-5-21-123-456-789-1001', elevated: false }),
      launchElevatedRuntime: async () => { launches++; return session; },
      inspectLocal: async (...args) => { localReads.push(args); return blocked('regular-session-check'); },
    },
  });
  await app.state.saveProfile(profile, 0);
  const call = (path, body) => fetch(app.url + path, {
    method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + app.token,
      ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const authorize = async () => {
    const response = await call('/api/elevation', { expectedRevision: 1 });
    assert.equal(response.status, 200, await response.text());
  };
  const preflight = async (requestId, selected = profile) => {
    const response = await call('/api/preflight', { scope: 'local', profile: selected, requestId });
    assert.equal(response.status, 202);
    const task = await response.json(); await app.tasks.settled();
    return app.state.task(task.taskId);
  };
  return { app, call, authorize, preflight, localReads, calls, session,
    get launches() { return launches; }, failInspection(error) { inspectFailure = error; } };
}

test('manual local preflight uses ordinary access until explicit UAC, then reuses its session', async t => {
  const f = await fixture(t);
  const regular = await f.preflight('regular-preflight');
  assert.equal(regular.status, 'blocked');
  assert.equal(regular.result.checks[0].message, 'regular-session-check');
  assert.equal(f.localReads.length, 1); assert.equal(f.launches, 0);
  await f.authorize();
  const privileged = await f.preflight('privileged-preflight');
  assert.equal(privileged.status, 'blocked');
  assert.equal(privileged.result.checks[0].message, 'authorized-session-check');
  assert.equal(privileged.result.capabilities.executionContext, 'authorized-session');
  assert.equal(f.localReads.length, 1); assert.equal(f.launches, 1);
  assert.deepEqual(f.calls.filter(call => call.method === 'inspectLocal'), [
    { method: 'inspectLocal', args: [{ expectedRevision: 1, profileDigest }] },
  ]);
});

test('installation local preflight routes through the existing worker and stops before SSH or mutation', async t => {
  const f = await fixture(t); await f.authorize();
  const response = await f.call('/api/install', { expectedRevision: 1, requestId: 'install-local-preflight',
    adminAccount: 'admin', adminPassword: 'fixture-password' });
  assert.equal(response.status, 202);
  const accepted = await response.json(); await f.app.installation.settled();
  const task = await f.app.state.task(accepted.taskId);
  assert.equal(task.status, 'blocked');
  assert.equal(task.progress.stages[0].status, 'failed');
  assert.equal(task.progress.stages[0].checks[0].message, 'authorized-session-check');
  assert.equal(task.progress.stages[1].status, 'pending');
  const children = (await f.app.state.tasks()).filter(item => item.kind !== 'installation');
  assert.equal(children.length, 1); assert.equal(children[0].scope, 'local');
  assert.equal(children[0].result.capabilities.executionContext, 'authorized-session');
  assert.equal(f.localReads.length, 0); assert.equal(f.launches, 1);
  assert.equal(f.calls.filter(call => call.method === 'inspectLocal').length, 1);
  assert.equal(f.calls.some(call => call.method === 'submit'), false);
});

test('an authorized preflight rejects an unsaved profile without sending paths to the worker', async t => {
  const f = await fixture(t); await f.authorize();
  const changed = structuredClone(profile); changed.deploymentId = 'another-deployment';
  const task = await f.preflight('unsaved-preflight', changed);
  assert.equal(task.status, 'failed');
  assert.equal(task.errorCode, 'LOCAL_PREFLIGHT_AUTHORIZATION');
  assert.match(task.error, /保存当前配置/);
  assert.equal(f.calls.some(call => call.method === 'inspectLocal'), false);
  assert.equal(f.localReads.length, 0); assert.equal(f.launches, 1);
});

for (const duringCall of [false, true]) test(`a lost authorized session does not silently fall back or request UAC (during call: ${duringCall})`, async t => {
  const f = await fixture(t); await f.authorize();
  if (duringCall) f.failInspection(Object.assign(new Error('管理员检查连接已断开。'), { status: 503 }));
  else f.session.connected = false;
  const task = await f.preflight('disconnected-preflight');
  assert.equal(task.status, 'failed');
  assert.equal(task.errorCode, 'LOCAL_PREFLIGHT_AUTHORIZATION');
  assert.match(task.error, /断开/);
  assert.equal(f.localReads.length, 0); assert.equal(f.launches, 1);
  assert.equal(f.calls.filter(call => call.method === 'inspectLocal').length, duringCall ? 1 : 0);
});

test('privileged preflight RPC accepts only a saved revision and digest, never paths, profiles or commands', () => {
  const request = { expectedRevision: 1, profileDigest };
  const message = args => ({ type: 'request', id: '1', method: 'inspectLocal', args });
  assert.deepEqual(validateRuntimeRequest(message([request])).args, [request]);
  const invalid = [[], [request, {}], [null], [[]], ['C:\\Windows\\System32'],
    [{ ...request, path: 'C:\\Windows\\System32' }], [{ ...request, profile }],
    [{ ...request, options: { run: 'powershell.exe' } }], [{ ...request, command: 'whoami' }],
    [{ ...request, expectedRevision: 0 }], [{ ...request, expectedRevision: '1' }],
    [{ ...request, expectedRevision: 1.5 }], [{ ...request, profileDigest: '../arbitrary-path' }]];
  for (const args of invalid) assert.throws(() => validateRuntimeRequest(message(args)), error => error.status === 400);
});

test('worker controller rechecks revision and digest and inspects only the current saved profile', async () => {
  let saved = { revision: 7, profile: structuredClone(profile) };
  const reads = [];
  const runtime = new RuntimeController({ profile: async () => saved }, {}, null,
    { inspectLocal: async (...args) => { reads.push(args); return blocked('saved-profile-only'); } });
  const request = { expectedRevision: 7, profileDigest };
  assert.equal((await runtime.inspectLocal(request)).checks[0].message, 'saved-profile-only');
  assert.equal(reads.length, 1); assert.equal(reads[0].length, 1); assert.equal(reads[0][0], saved.profile);
  await assert.rejects(runtime.inspectLocal({ ...request, expectedRevision: 6 }), /配置已变化/);
  await assert.rejects(runtime.inspectLocal({ ...request, profileDigest: 'b'.repeat(64) }), /配置已变化/);
  await assert.rejects(runtime.inspectLocal({ ...request, path: 'C:\\private' }), error => error.status === 400);
  saved = { ...saved, profile: { ...saved.profile, deploymentId: 'changed-during-dispatch' } };
  await assert.rejects(runtime.inspectLocal(request), /配置已变化/);
  assert.equal(reads.length, 1);
});
