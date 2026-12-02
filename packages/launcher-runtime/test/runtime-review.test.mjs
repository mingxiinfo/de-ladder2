import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { resolve, join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { startRuntime, terminateChild, ownedRuntimeConfig } from '../src/supervisor.mjs';
import { requestRuntimeStop } from '../src/cli.mjs';

const example = JSON.parse(await readFile(new URL('../../launcher-bootstrap/examples/windows-internal.example.json', import.meta.url), 'utf8'));
function fakeChild({ stubborn = false, ignoreTerm = false } = {}) {
  const child = new EventEmitter(); child.pid = 123; child.exitCode = null; child.signalCode = null; child.signals = [];
  child.kill = signal => {
    child.signals.push(signal);
    if (!stubborn && !(ignoreTerm && signal === 'SIGTERM')) queueMicrotask(() => { child.signalCode = signal; child.emit('exit', null, signal); });
    return true;
  };
  return child;
}
function fixture() {
  const profile = structuredClone(example); profile.internal.dataDir = resolve('runtime-review-owned');
  const configFile = join(profile.internal.dataDir, 'runtime.json');
  const config = { schemaVersion: 1, profile, secrets: { databasePassword: 'private-test-value' }, coreDir: 'mock-core', postgresDir: 'mock-postgres', pki: { caFile: 'mock-ca' } };
  const files = new Map([[configFile, config], [join(profile.internal.dataDir, 'runtime-owner.json'), { schemaVersion: 1, deploymentId: profile.deploymentId }]]);
  const children = [], logs = [], unlinks = []; let stops = 0, unlocks = 0;
  const handle = { stop: async () => { stops++; } };
  const missing = () => Object.assign(new Error('missing'), { code: 'ENOENT' });
  const dependencies = {
    json: async path => { if (!files.has(path)) throw missing(); return structuredClone(files.get(path)); },
    realpath: async path => path,
    atomicJson: async (path, value) => { files.set(path, structuredClone(value)); },
    access: async path => { if (!files.has(path)) throw missing(); },
    unlink: async path => { unlinks.push(path); if (!files.delete(path)) throw missing(); },
    acquireStateLock: async () => async () => { unlocks++; },
    verifyCore: async () => {},
    startDatabase: async () => handle,
    spawn: () => { const child = fakeChild(); children.push(child); return child; },
    open: async () => { const log = { fd: 1, closed: false, close: async () => { log.closed = true; } }; logs.push(log); return log; },
    coreHealth: async () => true, identityHealth: async () => true
  };
  return { configFile, config, files, children, logs, unlinks, handle, dependencies,
    options: { dependencies, timeouts: { graceMs: 5, killMs: 5, logMs: 10, databaseMs: 20, acquisitionMs: 30 } },
    status: () => files.get(join(profile.internal.dataDir, 'runtime-status.json')),
    stopFile: join(profile.internal.dataDir, 'runtime.stop'), stops: () => stops, unlocks: () => unlocks };
}

test('owned child that ignores SIGTERM is escalated to SIGKILL within a deadline', async () => {
  const child = fakeChild({ ignoreTerm: true });
  await terminateChild(child, { graceMs: 5, killMs: 5 });
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);
});

test('shutdown attempts every child, log and database even when individual cleanup fails', async () => {
  const setup = fixture(); const runtime = await startRuntime(setup.configFile, setup.options);
  setup.children[0].kill = signal => { setup.children[0].signals.push(signal); return true; };
  setup.logs[0].close = async () => { throw new Error('private-test-value from a log failure'); };
  setup.handle.stop = async () => { setup.handle.attempted = true; throw new Error('private-test-value from database'); };
  await assert.rejects(runtime.stop(), { code: 'RUNTIME_STOP_FAILED' });
  assert.equal(setup.status().state, 'failed');
  assert.ok(setup.status().reasons.includes('CORE_STOP_FAILED'));
  assert.ok(setup.status().reasons.includes('CORE_LOG_CLOSE_FAILED'));
  assert.ok(setup.status().reasons.includes('DATABASE_STOP_FAILED'));
  assert.equal(setup.logs[1].closed, true);
  assert.equal(setup.handle.attempted, true);
  assert.equal(setup.unlocks(), 1);
  assert.equal(JSON.stringify(setup.status()).includes('private-test-value'), false);
});

test('cancellation before startup creates no lock, child or PostgreSQL instance', async () => {
  const setup = fixture(); const controller = new AbortController(); controller.abort();
  await assert.rejects(startRuntime(setup.configFile, { ...setup.options, signal: controller.signal }), { code: 'START_CANCELLED' });
  assert.equal(setup.children.length, 0); assert.equal(setup.unlocks(), 0); assert.equal(setup.stops(), 0);
});

test('cancellation during PostgreSQL acquisition stops the returned owned database before any child starts', async () => {
  const setup = fixture(); const controller = new AbortController(); let started, release;
  const entered = new Promise(resolve => { started = resolve; }); const pending = new Promise(resolve => { release = resolve; });
  setup.dependencies.startDatabase = async ({ signal }) => { assert.ok(signal instanceof AbortSignal); started(); return pending; };
  const launching = startRuntime(setup.configFile, { ...setup.options, signal: controller.signal });
  const rejected = assert.rejects(launching, { code: 'START_CANCELLED' });
  await entered; controller.abort(); release(setup.handle); await rejected;
  assert.equal(setup.stops(), 1); assert.equal(setup.children.length, 0); assert.equal(setup.status().state, 'stopped'); assert.equal(setup.unlocks(), 1);
});

test('a database returned after the cancellation deadline is still stopped and failure stays visible', async () => {
  const setup = fixture(); const controller = new AbortController(); let entered, release;
  const begun = new Promise(resolve => { entered = resolve; }); const pending = new Promise(resolve => { release = resolve; });
  setup.dependencies.startDatabase = async () => { entered(); return pending; };
  const rejected = assert.rejects(startRuntime(setup.configFile, { ...setup.options, timeouts: { ...setup.options.timeouts, acquisitionMs: 5 }, signal: controller.signal }), { code: 'RUNTIME_STOP_FAILED' });
  await begun; controller.abort(); await delay(15);
  assert.equal(setup.status().state, 'failed'); assert.ok(setup.status().reasons.includes('STARTUP_CANCEL_TIMEOUT'));
  release(setup.handle); await rejected;
  assert.equal(setup.stops(), 1); assert.equal(setup.children.length, 0);
});

test('spawn errors and unexpected exits produce failed lifecycle results while cleaning the database', async () => {
  const setup = fixture();
  setup.dependencies.spawn = () => {
    const child = fakeChild(); child.pid = undefined; setup.children.push(child);
    queueMicrotask(() => child.emit('error', new Error('private-test-value')));
    return child;
  };
  await assert.rejects(startRuntime(setup.configFile, setup.options), { code: 'RUNTIME_STOP_FAILED' });
  assert.equal(setup.status().state, 'failed'); assert.equal(setup.stops(), 1); assert.equal(setup.logs[0].closed, true);
  assert.equal(JSON.stringify(setup.status()).includes('private-test-value'), false);
  const running = fixture(); const runtime = await startRuntime(running.configFile, running.options);
  const closed = assert.rejects(runtime.closed, { code: 'RUNTIME_STOP_FAILED' });
  running.children[0].exitCode = 1; running.children[0].emit('exit', 1); await closed;
  assert.ok(running.status().reasons.includes('CORE_PROCESS_EXITED')); assert.equal(running.stops(), 1);
});

test('a stop marker written during startup is acknowledged and never deleted at readiness', async () => {
  const setup = fixture();
  setup.dependencies.verifyCore = async () => { setup.files.set(setup.stopFile, { requestId: 'startup-stop-request' }); await delay(130); };
  await assert.rejects(startRuntime(setup.configFile, setup.options), { code: 'START_CANCELLED' });
  assert.equal(setup.status().state, 'stopped'); assert.equal(setup.status().stopRequestId, 'startup-stop-request');
  assert.equal(setup.files.has(setup.stopFile), true); assert.equal(setup.unlinks.length, 1); assert.equal(setup.children.length, 0);
});

test('cancellation while persisting starting cannot overwrite the final stopped state', async () => {
  const setup = fixture(); const controller = new AbortController(); let entered, release;
  const begun = new Promise(resolve => { entered = resolve; }); const pending = new Promise(resolve => { release = resolve; });
  const write = setup.dependencies.atomicJson;
  setup.dependencies.atomicJson = async (path, value) => { if (value.state === 'starting') { entered(); await pending; } await write(path, value); };
  const rejected = assert.rejects(startRuntime(setup.configFile, { ...setup.options, signal: controller.signal }), { code: 'START_CANCELLED' });
  await begun; controller.abort(); release(); await rejected;
  assert.equal(setup.status().state, 'stopped'); assert.equal(setup.unlocks(), 1); assert.equal(setup.children.length, 0);
});

test('ownership mismatch refuses to clear the stop marker or acquire a process lock', async () => {
  const setup = fixture(); setup.files.set(join(setup.config.profile.internal.dataDir, 'runtime-owner.json'), { schemaVersion: 1, deploymentId: 'another-owner' });
  await assert.rejects(ownedRuntimeConfig(setup.configFile, setup.dependencies), { code: 'RUNTIME_OWNER_INVALID' });
  await assert.rejects(startRuntime(setup.configFile, setup.options), { code: 'RUNTIME_OWNER_INVALID' });
  assert.equal(setup.unlinks.length, 0); assert.equal(setup.unlocks(), 0);
});

test('CLI stop waits for its own acknowledgement rather than accepting an old stopped record', async () => {
  let request, reads = 0;
  const status = await requestRuntimeStop(resolve('runtime.json'), { timeoutMs: 100, pollMs: 1, dependencies: {
    ownedRuntimeConfig: async () => ({ profile: { internal: { dataDir: resolve('owned') } } }),
    atomicJson: async (_path, value) => { request = value; },
    json: async () => { reads++; return reads < 3 ? { state: 'stopped', stopRequestId: 'older-request' } : { state: 'stopped', stopRequestId: request.requestId }; }
  } });
  assert.equal(reads, 3); assert.equal(status.stopRequestId, request.requestId);
});

test('CLI stop reports timeout and failed cleanup without claiming success', async () => {
  let request;
  const dependencies = {
    ownedRuntimeConfig: async () => ({ profile: { internal: { dataDir: resolve('owned') } } }),
    atomicJson: async (_path, value) => { request = value; }, json: async () => ({ state: 'ready' })
  };
  await assert.rejects(requestRuntimeStop(resolve('runtime.json'), { timeoutMs: 8, pollMs: 1, dependencies }), /超时/);
  dependencies.json = async () => ({ state: 'failed', stopRequestId: request.requestId });
  await assert.rejects(requestRuntimeStop(resolve('runtime.json'), { timeoutMs: 100, pollMs: 1, dependencies }), /停止未完成/);
});
