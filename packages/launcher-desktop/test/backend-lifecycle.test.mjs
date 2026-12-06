import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { EventEmitter, once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { runBackend } from '../src/backend.mjs';
import { launchBackend } from '../src/backend-client.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
class Channel extends EventEmitter {
  connected = true;
  send(message, callback) { this.emit('reply', message); callback?.(); }
  disconnect() { this.connected = false; this.emit('disconnect'); }
}
async function fixture(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'qp-backend-lifecycle-')), channel = new Channel();
  const handle = await runBackend({ root, stateDir, port: 0, developmentMode: 'source' }, channel);
  const demoClose = handle.bootstrap.demo.close.bind(handle.bootstrap.demo), demoStatus = handle.bootstrap.demo.status;
  const profile = handle.bootstrap.state.profile.bind(handle.bootstrap.state), releases = [];
  t.after(async () => {
    for (const release of releases) release();
    handle.bootstrap.demo.close = demoClose; handle.bootstrap.demo.status = demoStatus; handle.bootstrap.state.profile = profile;
    await handle.close(); await rm(stateDir, { recursive: true, force: true });
  });
  return { ...handle, stateDir, channel, demoClose, demoStatus, profile, releases };
}
async function waitFor(check, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) { assert.ok(Date.now() < deadline, 'Condition did not settle'); await delay(20); }
}

test('concurrent closes share cleanup, report its failure and allow an IPC retry without losing ownership', { timeout: 30000 }, async t => {
  const f = await fixture(t), failed = deferred(), retry = deferred(), started = deferred();
  f.releases.push(failed.resolve, retry.resolve);
  let attempts = 0;
  f.bootstrap.demo.close = async () => {
    attempts++;
    if (attempts === 1) { await failed.promise; throw new Error('Fixture remote cleanup unavailable'); }
    started.resolve(); await retry.promise; await f.demoClose();
  };
  const first = f.close({ disconnect: false }), concurrent = f.close({ disconnect: false });
  assert.strictEqual(first, concurrent);
  const rejected = assert.rejects(first, /Fixture remote cleanup unavailable/);
  failed.resolve(); await rejected; assert.equal(attempts, 1); assert.equal(f.channel.connected, true);
  assert.equal((await fetch(f.bootstrap.url + '/api/instance')).status, 200);
  await access(join(f.stateDir, 'console-instance.json'));
  const reply = once(f.channel, 'reply'); f.channel.emit('message', { id: 'retry-quit', type: 'quit' });
  await started.promise;
  let replied = false; void reply.then(() => { replied = true; }); await delay(0); assert.equal(replied, false);
  retry.resolve(); assert.equal((await reply)[0].decision, 'closed'); assert.equal(attempts, 2);
  await assert.rejects(access(join(f.stateDir, 'console-instance.json')));
  await f.close(); assert.equal(attempts, 2);
});

test('Demo publication busy blocks status-based quit and a task starting during the final guard', { timeout: 30000 }, async t => {
  const f = await fixture(t); let busy = true, closes = 0;
  f.bootstrap.demo.status = () => ({ ...f.demoStatus(), publication: { busy } });
  f.bootstrap.demo.close = async () => { closes++; await f.demoClose(); };
  assert.equal((await f.status()).busy, true);
  let reply = once(f.channel, 'reply'); f.channel.emit('message', { id: 'busy-demo', type: 'quit' });
  assert.equal((await reply)[0].decision, 'busy'); assert.equal(closes, 0);
  busy = false; let reads = 0;
  f.bootstrap.state.profile = async () => { const value = await f.profile(); if (++reads === 2) busy = true; return value; };
  reply = once(f.channel, 'reply'); f.channel.emit('message', { id: 'late-demo', type: 'quit' });
  assert.equal((await reply)[0].decision, 'busy'); assert.equal(closes, 0);
  assert.equal((await fetch(f.bootstrap.url + '/api/instance')).status, 200);
  f.bootstrap.state.profile = f.profile; busy = false;
});

test('IPC loss during failed cleanup retains monitoring and retries with a delay rather than a tight loop', { timeout: 30000 }, async t => {
  const f = await fixture(t), release = deferred(); f.releases.push(release.resolve);
  let attempts = 0;
  f.bootstrap.demo.close = async () => {
    attempts++;
    if (attempts === 1) { await release.promise; throw new Error('Fixture cleanup failure'); }
    await f.demoClose();
  };
  const first = f.close({ disconnect: false }), rejected = assert.rejects(first, /Fixture cleanup failure/);
  f.channel.disconnect(); release.resolve(); await rejected;
  await delay(1500); assert.equal(attempts, 1); await access(join(f.stateDir, 'console-instance.json'));
  await waitFor(() => attempts === 2);
  await f.close(); assert.equal(attempts, 2);
  await assert.rejects(access(join(f.stateDir, 'console-instance.json')));
});

test('quit RPC waits 180 seconds and a timeout never kills or declares the backend closed', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = new EventEmitter(), messages = []; let killed = 0;
  child.connected = true; child.send = (message, callback) => { messages.push(message); callback?.(); }; child.kill = () => { killed++; };
  const backend = launchBackend({ node: process.execPath, desktopRoot: join(root, 'packages/launcher-desktop'), root, stateDir: '/fixture', port: 0 }, { spawnProcess: () => child });
  child.emit('message', { type: 'ready', url: 'http://127.0.0.1:18099', token: 'a'.repeat(64) }); await backend.ready;
  let quitSettled = false;
  const quit = backend.request('quit'), quitting = assert.rejects(quit, /未强制停止/);
  void quit.then(() => { quitSettled = true; }, () => { quitSettled = true; });
  const reading = assert.rejects(backend.request('status'), /未强制停止/);
  t.mock.timers.tick(90000); await reading;
  assert.equal(quitSettled, false); assert.equal(backend.finished, false); assert.equal(killed, 0);
  t.mock.timers.tick(90000); await quitting;
  assert.equal(backend.finished, false); assert.equal(killed, 0);
  child.emit('message', { id: messages.find(message => message.type === 'quit').id, decision: 'closed' });
  assert.equal(backend.finished, true); assert.deepEqual(await backend.request('quit'), { decision: 'closed' }); assert.equal(killed, 0);
});
