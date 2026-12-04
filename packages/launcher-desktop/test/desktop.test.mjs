import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { once, EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { consoleOrigin, consoleLink, isConsoleUrl, isConsoleRequest, parseDesktopArguments, quitDecision, approvedExternalUrl, resolveDesktopExternalUrl } from '../src/policy.mjs';
import { launchBackend } from '../src/backend-client.mjs';
import { runBackend } from '../src/backend.mjs';
import { parseDevArguments } from '../scripts/dev.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url)), desktopRoot = join(root, 'packages', 'launcher-desktop');
const origin = 'http://127.0.0.1:18099';
test('the desktop accepts only its precise loopback origin and blocks external navigation', () => {
  assert.equal(consoleOrigin(origin), origin);
  for (const bad of ['https://127.0.0.1:18099', 'http://localhost:18099', 'http://127.0.0.1:18099/?token=x', 'http://user@127.0.0.1:18099']) assert.throws(() => consoleOrigin(bad));
  assert.equal(isConsoleUrl(origin + '/#token=a', origin, { document: true }), true);
  for (const bad of ['http://127.0.0.1:18098/', origin + '/api/profile', origin + '/?external=1', 'https://example.com/', 'file:///C:/Windows/win.ini']) assert.equal(isConsoleUrl(bad, origin, { document: true }), false);
  assert.equal(isConsoleRequest(origin + '/api/state', origin), true);
  assert.equal(isConsoleRequest('blob:' + origin + '/owned-export', origin), true);
  assert.equal(isConsoleRequest('blob:https://example.com/external', origin), false);
  assert.equal(isConsoleRequest('https://example.com/pixel', origin), false);
});
test('browser handoff carries only this instance token; invalid tokens are rejected', () => {
  assert.equal(consoleLink(origin, 'a'.repeat(64)), origin + '/#token=' + 'a'.repeat(64));
  assert.throws(() => consoleLink(origin, 'x&url=https://outside.test'));
});

test('desktop opens only saved management paths and enabled applied public HTTP services', () => {
  const publicBaseUrl = 'https://gateway.example:8443/';
  const service = (domesticPort, changes = {}) => ({ protocol: 'http', access: 'public', enabled: true, domesticPort, ...changes });
  const services = { gateway: { phase: 'ready' }, ports: { publicHost: 'gateway.example' }, capabilities: { publicHttp: true },
    services: [service(9999)], appliedServices: [service(3001), service(3002, { enabled: false }), service(3003, { access: 'h2i' }), service(3004, { protocol: 'tcp' }), service(80), service(443)] };
  const context = { publicBaseUrl, services };
  for (const url of ['https://gateway.example:8443/', 'https://gateway.example:8443/admin/', 'https://gateway.example:3001/', 'http://gateway.example:3001/',
    'http://gateway.example/', 'https://gateway.example:80/', 'http://gateway.example:443/', 'https://gateway.example/']) assert.equal(approvedExternalUrl(url, context), url);
  for (const url of ['https://gateway.example:8443/admin/other', 'https://gateway.example:8443/admin', 'https://gateway.example:3001/private', 'https://gateway.example:3001/?token=x',
    'https://gateway.example:3001/#secret', 'https://user@gateway.example:3001/', 'https://gateway.example:3002/', 'https://gateway.example:3003/', 'https://gateway.example:3004/',
    'https://gateway.example:9999/', 'https://gateway.example.evil:3001/', 'http://gateway.example:8443/', 'file:///secret', 'javascript:alert(1)']) assert.equal(approvedExternalUrl(url, context), null, url);
  assert.equal(approvedExternalUrl('https://gateway.example:3001/', { publicBaseUrl, services: { ...services, gateway: { phase: 'unavailable' } } }), null);
  assert.equal(approvedExternalUrl('https://gateway.example:3001/', { publicBaseUrl, services: { ...services, ports: { publicHost: 'other.example' } } }), null);
  assert.equal(approvedExternalUrl('http://gateway.example:3001/', { publicBaseUrl, services: { ...services, capabilities: {} } }), null);
  assert.equal(approvedExternalUrl('https://gateway.example:3001/', { publicBaseUrl, services: { ...services, capabilities: {} } }), 'https://gateway.example:3001/');
});

test('external link resolution reads current authenticated state and surfaces unavailable or disallowed targets', async () => {
  const paths = [], publicBaseUrl = 'https://gateway.example/';
  let serviceReadsFail = false;
  const read = async path => {
    paths.push(path);
    if (path === '/api/state') return { profile: { access: { publicBaseUrl } } };
    if (serviceReadsFail) throw new Error('服务状态无法读取');
    return { gateway: { phase: 'ready' }, ports: { publicHost: 'gateway.example' }, appliedServices: [{ protocol: 'http', access: 'public', enabled: true, domesticPort: 3001 }] };
  };
  assert.equal(await resolveDesktopExternalUrl('https://gateway.example/admin/', { read }), 'https://gateway.example/admin/');
  assert.deepEqual(paths, ['/api/state'], 'management links need no runtime read or installed gateway'); paths.length = 0;
  assert.equal(await resolveDesktopExternalUrl('https://gateway.example:3001/', { read }), 'https://gateway.example:3001/');
  assert.deepEqual(paths, ['/api/state', '/api/runtime/services']);
  await assert.rejects(resolveDesktopExternalUrl('https://gateway.example:9999/', { read }), /当前已应用.*公网网页服务/);
  serviceReadsFail = true; await assert.rejects(resolveDesktopExternalUrl('https://gateway.example:3001/', { read }), /服务状态无法读取/);
  await assert.rejects(resolveDesktopExternalUrl('https://gateway.example/admin/', { read: async () => ({ profile: null }) }), /尚未保存公网入口/);
});
test('quit policy blocks busy or unknown state and distinguishes temporary from SCM services', () => {
  assert.equal(quitDecision(null), 'busy');
  assert.equal(quitDecision({ busy: true, managedHere: false }), 'busy');
  assert.equal(quitDecision({ busy: false, managedHere: true }), 'temporary-runtime');
  assert.equal(quitDecision({ busy: false, managedHere: false, systemServiceInstalled: true }), 'ready');
});
test('desktop command arguments retain explicit scope and reject invalid ports or unknown flags', () => {
  const parsed = parseDesktopArguments(['--source-root', root, '--state-dir', desktopRoot, '--port', '0', '--development-mode', 'source', '--no-show'], {});
  assert.equal(parsed.root, root.replace(/[\\/]$/, '')); assert.equal(parsed.port, 0); assert.equal(parsed.show, false);
  for (const args of [['--port', '-1'], ['--port', '65536'], ['--state-dir', 'relative'], ['--kill-old'], ['--development-mode', 'production']]) assert.throws(() => parseDesktopArguments(args, {}));
  const dev = parseDevArguments(['--prepare-bundle', '--electron', process.execPath, '--no-show']);
  assert.equal(dev.prepareBundle, true); assert.equal(dev.port, 0); assert.match(dev.stateDir, /launcher-desktop/);
});
test('a real Node backend serves the same web UI, owns an isolated instance and exits cleanly', { timeout: 30_000 }, async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'qpjoy-desktop-test-'));
  const backend = launchBackend({ node: process.execPath, desktopRoot, root, stateDir, port: 0, developmentMode: 'source' });
  let ready;
  try {
    ready = await backend.ready;
    assert.equal(ready.instance.developmentMode, 'source'); assert.notEqual(ready.instance.pid, process.pid);
    const response = await fetch(ready.url + '/api/state', { headers: { Authorization: `Bearer ${ready.token}` } });
    assert.equal(response.status, 200); const state = await response.json(); assert.equal(state.profile, null);
    assert.equal(state.runtime.service.capabilities.available, false);
    assert.equal((await fetch(ready.url + '/api/state')).status, 401);
    assert.match(await (await fetch(ready.url)).text(), /<html/);
    const descriptor = JSON.parse(await readFile(join(stateDir, 'console-instance.json'), 'utf8'));
    assert.equal(descriptor.instance.instanceId, ready.instance.instanceId);
    assert.equal(JSON.stringify(descriptor).includes(ready.token), false);
    const status = await backend.request('status'); assert.equal(status.status.busy, false);
    assert.equal((await backend.request('quit')).decision, 'closed');
    await assert.rejects(access(join(stateDir, 'console-instance.json')));
  } finally { if (!backend.finished) await backend.request('quit'); }
});
test('loss of shell IPC does not terminate the backend abruptly; idle state closes normally', { timeout: 30_000 }, async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'qpjoy-desktop-orphan-test-'));
  const backend = launchBackend({ node: process.execPath, desktopRoot, root, stateDir, port: 0, developmentMode: 'source' });
  await backend.ready;
  const exited = once(backend.child, 'exit'); backend.child.disconnect();
  const [code] = await exited; assert.equal(code, 0);
  await assert.rejects(access(join(stateDir, 'console-instance.json')));
});
test('shell loss before backend ready is noticed after startup and leaves no inaccessible orphan', { timeout: 30_000 }, async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'qpjoy-desktop-early-loss-'));
  const backend = launchBackend({ node: process.execPath, desktopRoot, root, stateDir, port: 0, developmentMode: 'source' });
  const rejected = assert.rejects(backend.ready, /后台未能启动/), exited = once(backend.child, 'exit');
  backend.child.disconnect();
  await rejected; const [code] = await exited; assert.equal(code, 0);
  await assert.rejects(access(join(stateDir, 'console-instance.json')));
});
test('a pending preflight prevents desktop quit and receives an explicit busy response', { timeout: 30_000 }, async () => {
  class Channel extends EventEmitter {
    connected = true;
    send(message, callback) { this.emit('reply', message); callback?.(); }
    disconnect() { this.connected = false; this.emit('disconnect'); }
  }
  const stateDir = await mkdtemp(join(tmpdir(), 'qpjoy-desktop-busy-')), channel = new Channel();
  const handle = await runBackend({ root, stateDir, port: 0, developmentMode: 'source' }, channel);
  const task = { taskId: randomUUID(), requestId: 'desktop-busy-test', kind: 'preflight', scope: 'local', status: 'running', createdAt: new Date().toISOString() };
  try {
    await handle.bootstrap.state.writeTask(task);
    const busy = once(channel, 'reply'); channel.emit('message', { id: 'quit-while-busy', type: 'quit' });
    assert.equal((await busy)[0].decision, 'busy');
    assert.equal((await fetch(handle.bootstrap.url + '/api/instance')).status, 200);
    await handle.bootstrap.state.writeTask({ ...task, status: 'completed', finishedAt: new Date().toISOString() });
    const idle = once(channel, 'reply'); channel.emit('message', { id: 'quit-after-work', type: 'quit' });
    assert.equal((await idle)[0].decision, 'closed');
    await assert.rejects(access(join(stateDir, 'console-instance.json')));
  } finally { await handle.close(); }
});
