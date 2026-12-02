import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, createConnection } from 'node:net';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { ElevationRuntime, launchElevationInvocation, launchElevatedRuntime, windowsIdentity, protectSession, readElevationDescriptor, assertElevationIdle } from '../src/windows-elevation.mjs';
import { acquireStateLock, BootstrapState } from '../src/state.mjs';
import { validateRuntimeRequest, startElevationWorker, bindElevationTasks } from '../src/windows-elevation-worker.mjs';
import { messages, proof, authentic, runtimeRpc } from '../src/elevation-channel.mjs';
import { runProcess } from '../src/preflight.mjs';

const profile = JSON.parse(await readFile(new URL('../examples/windows-internal.example.json', import.meta.url), 'utf8'));
const sid = 'S-1-5-21-123-456-789-1001';
const bundle = { packageRoot: 'C:\\fixture', packageManifestDigest: 'a'.repeat(64) };
const basic = () => ({ status: { prepared: false, busy: false, managedHere: false, profileMatches: false }, capabilities: {} });
function model({ elevated = false, available = true, launch } = {}) {
  const calls = [];
  const local = { initialize: async () => {}, snapshot: async () => basic(), assertProfileChangeAllowed() {},
    saveProfile: async () => { calls.push('local-save'); }, submit: async () => { calls.push('local-submit'); },
    beginClose: () => { calls.push('local-begin-close'); }, close: async () => { calls.push('local-close'); } };
  const session = { connected: true, async call(method, args) { calls.push([method, args]); return method === 'snapshot' ? basic() : { method }; }, disconnect() { this.connected = false; calls.push('disconnect'); } };
  let launches = 0;
  const runtime = new ElevationRuntime({ directory: 'C:\\fixture-state', profile: async () => ({ revision: 1, profile }) }, {}, available ? bundle : null,
    { platform: 'win32', localRuntime: local, windowsIdentity: async () => ({ sid, elevated }),
      launchElevatedRuntime: async options => { launches++; return launch ? launch(options) : session; } });
  return { runtime, local, session, calls, get launches() { return launches; } };
}

test('explicit elevation happens once, reuses its session, and moves only runtime operations', async () => {
  const m = model(); await m.runtime.initialize();
  assert.equal(m.launches, 0); assert.equal((await m.runtime.snapshot()).elevation.elevated, false);
  await Promise.all([m.runtime.ensureElevated({ expectedRevision: 1 }), m.runtime.ensureElevated({ expectedRevision: 1 })]);
  assert.equal(m.launches, 1); assert.equal(m.runtime.elevationStatus().elevated, true);
  await m.runtime.ensureElevated({ expectedRevision: 1 }); assert.equal(m.launches, 1);
  await m.runtime.submit('prepare', { expectedRevision: 1, requestId: 'test-request', adminPassword: 'private-fixture' });
  assert.equal(m.calls.includes('local-submit'), false);
  assert.equal(m.calls.some(call => Array.isArray(call) && call[0] === 'submit'), true);
  await m.runtime.close(); assert.equal(m.session.connected, false); assert.equal(m.calls.at(-1), 'local-close');
});

test('cancelled or unavailable elevation leaves configuration and local runtime untouched', async () => {
  for (const options of [{ available: false }, { launch: async () => { throw Object.assign(new Error('已取消管理员授权'), { status: 409 }); } }]) {
    const m = model(options); await m.runtime.initialize();
    await assert.rejects(m.runtime.ensureElevated({ expectedRevision: 1 }));
    assert.equal(m.runtime.session, null); assert.equal(m.runtime.pending, null);
    assert.deepEqual(m.calls, []);
  }
  const admin = model({ elevated: true }); await admin.runtime.initialize(); await admin.runtime.ensureElevated({ expectedRevision: 1 });
  assert.equal(admin.launches, 0); await admin.runtime.submit('prepare', {}); assert.deepEqual(admin.calls, ['local-submit']);
});

test('admin token forwarding uses only an explicitly established elevation session and never caches the result', async () => {
  const m = model(); await m.runtime.initialize(); const body = { expectedRevision: 1 };
  const value = { token: 'fixture-explicit-ops-token', apiBaseUrl: 'http://127.0.0.1:18090' };
  m.local.adminToken = async input => { assert.deepEqual(input, body); throw Object.assign(new Error('permission'), { code: 'EPERM' }); };
  await assert.rejects(m.runtime.adminToken(body), { code: 'EPERM' }); assert.equal(m.launches, 0);
  await m.runtime.ensureElevated(body);
  const call = m.session.call.bind(m.session);
  m.session.call = async (method, args) => {
    if (method !== 'adminToken') return call(method, args);
    validateRuntimeRequest({ type: 'request', id: '1', method, args }); assert.deepEqual(args, [body]); return value;
  };
  assert.deepEqual(await m.runtime.adminToken(body), value);
  assert.doesNotMatch(JSON.stringify(await m.runtime.snapshot()), /fixture-explicit-ops-token/);
  m.session.call = async () => { throw new Error('session disconnected'); };
  await assert.rejects(m.runtime.adminToken(body), /disconnected/);
  assert.equal(m.launches, 1); m.session.connected = false; await m.runtime.close();
});

test('stale revisions, running local services and disconnected sessions never silently elevate or accept changes', async () => {
  const m = model(); await m.runtime.initialize();
  await assert.rejects(m.runtime.ensureElevated({ expectedRevision: 0 }), /配置已变化/);
  m.local.snapshot = async () => ({ ...basic(), status: { managedHere: true } });
  await assert.rejects(m.runtime.ensureElevated({ expectedRevision: 1 }), /停止临时运行/); assert.equal(m.launches, 0);
  m.local.snapshot = async () => basic(); await m.runtime.ensureElevated({ expectedRevision: 1 });
  m.session.connected = false;
  assert.throws(() => m.runtime.assertProfileChangeAllowed(profile), /会话已断开/);
  await assert.rejects(m.runtime.ensureElevated({ expectedRevision: 1 }), /退出并重新打开/);
});

test('launch invocation has fixed RunAs, hidden window and no plaintext secret or arbitrary shell arguments', () => {
  const invocation = launchElevationInvocation({ node: 'C:\\Node Folder\\node.exe', worker: 'C:\\quoted folder\\worker.mjs', descriptor: 'C:\\state\\.elevation-file.json', digest: 'b'.repeat(64) });
  const script = Buffer.from(invocation.args.at(-1), 'base64').toString('utf16le');
  assert.match(script, /^\$env:PSModulePath=\[IO.Path\]::Combine\(\$PSHOME,'Modules'\)/);
  assert.match(script, /-Verb RunAs -WindowStyle Hidden -PassThru/);
  assert.match(script, /NODE_OPTIONS/); assert.match(script, /1223/);
  assert.equal(invocation.shell, false); assert.equal(invocation.timeoutMs, 120000);
  assert.doesNotMatch(script, /sshPassword|adminPassword|sessionSecret|ExecutionPolicy/);
  const encoded = /FromBase64String\('([^']+)'\)/.exec(script)[1];
  const options = JSON.parse(Buffer.from(encoded, 'base64'));
  assert.equal(options.args, '"C:\\quoted folder\\worker.mjs" "--descriptor" "C:\\state\\.elevation-file.json" "--digest" "' + 'b'.repeat(64) + '"');
});

test('privileged worker rejects arbitrary commands, unknown fields and malformed profiles before dispatch', () => {
  const request = { type: 'request', id: '1', method: 'snapshot', args: [] };
  assert.deepEqual(validateRuntimeRequest(request), request);
  assert.equal(validateRuntimeRequest({ ...request, method: 'diagnostics' }).method, 'diagnostics');
  assert.throws(() => validateRuntimeRequest({ ...request, method: 'diagnostics', args: ['C:\\private'] }), /参数无效/);
  for (const bad of [{ ...request, method: 'exec' }, { ...request, command: 'cmd.exe' }, { ...request, args: ['path'] },
    { ...request, method: 'submit', args: ['arbitrary-command', {}] }, { ...request, method: 'saveProfile', args: [{ shell: 'cmd.exe' }, 1] }]) {
    assert.throws(() => validateRuntimeRequest(bad));
  }
});

test('actual mutual authentication and runtime RPC stay in a single local pipe; disconnect drains accepted worker tasks', async t => {
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\qp-tunnel-elevation-${randomUUID()}` : join(tmpdir(), `qp-tunnel-${randomUUID()}.sock`);
  const secret = randomBytes(32), id = randomBytes(16).toString('hex');
  let channel, handshakeResolve, drained = false, closed = false, release;
  const handshake = new Promise(resolve => { handshakeResolve = resolve; });
  const task = new Promise(resolve => { release = resolve; });
  const server = createServer(socket => {
    let authenticated = false;
    const send = messages(socket, message => {
      if (!authenticated) {
        assert.equal(message.type, 'hello'); assert.equal(authentic(message.proof, proof(secret, 'worker', id)), true);
        authenticated = true; channel = runtimeRpc(socket, send); send({ type: 'accepted', proof: proof(secret, 'parent', id) }); return;
      }
      if (message.type === 'ready') handshakeResolve(); else channel.receive(message);
    }, () => channel?.disconnected());
  });
  await new Promise(resolve => server.listen(pipe, resolve));
  const worker = await startElevationWorker('unused', 'unused', { readDescriptor: async () => ({ pipe, id, secret: Buffer.from(secret) }),
    runtimeFactory: async () => ({ runner: { async settled() { await task; drained = true; } }, runtime: {
      snapshot: async () => basic(), submit: async () => ({ taskId: 'fixture-accepted' }),
      adminToken: async input => { assert.deepEqual(input, { expectedRevision: 1 }); return { token: 'pipe-fixture-token', apiBaseUrl: 'http://127.0.0.1:18090' }; },
      close: async () => { assert.equal(drained, true); closed = true; }
    } }) });
  t.after(() => { release(); worker.socket.destroy(); server.close(); });
  await handshake;
  assert.deepEqual(await channel.call('adminToken', [{ expectedRevision: 1 }]), { token: 'pipe-fixture-token', apiBaseUrl: 'http://127.0.0.1:18090' });
  assert.equal((await channel.call('submit', ['prepare', { adminPassword: 'only-in-pipe' }])).taskId, 'fixture-accepted');
  channel.disconnect();
  await new Promise(resolve => setTimeout(resolve, 30)); assert.equal(closed, false);
  release();
  for (let n = 0; n < 50 && !closed; n++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(closed, true); server.close();
});

test('UAC cancellation cleans its protected descriptor and listener without starting runtime', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'qp-tunnel-elevate-cancel-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let savedDescriptor, protectInvocation;
  const run = async invocation => {
    const script = Buffer.from(invocation.args.at(-1), 'base64').toString('utf16le');
    if (script.includes('ProtectedData')) { protectInvocation = invocation; return { exitCode: 0, stdout: Buffer.alloc(64, 9).toString('base64') }; }
    if (script.includes('SetAccessControl')) {
      const input = JSON.parse(invocation.input); savedDescriptor = JSON.parse(await readFile(input.path));
      assert.equal(input.sid, sid); return { exitCode: 0, stdout: 'ok' };
    }
    return { exitCode: 0, stdout: '{"status":"cancelled"}' };
  };
  await assert.rejects(launchElevatedRuntime({ stateDir: directory, bundle, expectedRevision: 1, sid, run, timeoutMs: 3000 }), /已取消/);
  assert.equal(protectInvocation.input, '');
  assert.equal(savedDescriptor.ciphertext, Buffer.alloc(64, 9).toString('base64'));
  assert.equal(savedDescriptor.secret, undefined); assert.equal(savedDescriptor.token, undefined);
  assert.deepEqual(await readdir(directory), []);
});

test('Windows session descriptor uses verified private ACLs without PowerShell module autoload', { skip: process.platform !== 'win32' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'qp-tunnel-elevation-private-acl-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const identity = await windowsIdentity();
  let secured = false, reachedLaunch = false;
  const run = async invocation => {
    const script = Buffer.from(invocation.args.at(-1), 'base64').toString('utf16le');
    assert.match(script, /^\$env:PSModulePath=\[IO.Path\]::Combine\(\$PSHOME,'Modules'\)/);
    if (script.includes('Start-Process')) { reachedLaunch = true; return { exitCode: 0, stdout: '{"status":"cancelled"}' }; }
    if (script.includes('SetAccessControl')) {
      assert.doesNotMatch(script, /Set-Acl|Get-Acl|SetOwner|Import-Module|ExecutionPolicy/);
      assert.match(script, /GetAccessRules\(\$true,\$true,\[Security.Principal.SecurityIdentifier\]\)/);
      const result = await runProcess(invocation);
      assert.equal(result.exitCode, 0); assert.equal(result.stdout.trim(), 'ok'); secured = true; return result;
    }
    return runProcess(invocation);
  };
  await assert.rejects(launchElevatedRuntime({ stateDir: directory, bundle, expectedRevision: 1, sid: identity.sid, run, timeoutMs: 3000 }), /已取消/);
  assert.equal(secured, true); assert.equal(reachedLaunch, true); assert.deepEqual(await readdir(directory), []);
});

test('PowerShell preparation failures report only the fixed failing stage and clean descriptor files', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'qp-tunnel-elevation-stage-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fail = async () => ({ exitCode: 1, stdout: 'secret-stdout', stderr: 'secret-stderr' });
  await assert.rejects(windowsIdentity(fail), error => error.status === 503 && error.message === 'Windows 账户权限检测失败。请检查系统 PowerShell 后重试。');
  await assert.rejects(protectSession('protect', Buffer.from('sensitive-input'), fail), /Windows 安装会话加密失败/);
  await assert.rejects(protectSession('unprotect', Buffer.from('sensitive-input'), async () => { throw new Error('secret-spawn-error'); }), /Windows 安装会话解密失败/);
  await assert.rejects(launchElevatedRuntime({ stateDir: directory, bundle, expectedRevision: 1, sid,
    run: async invocation => Buffer.from(invocation.args.at(-1), 'base64').toString('utf16le').includes('ProtectedData')
      ? { exitCode: 0, stdout: Buffer.alloc(64, 9).toString('base64') } : fail() }),
    error => error.status === 503 && error.message === 'Windows 授权文件权限设置失败。请检查系统 PowerShell 后重试。');
  assert.deepEqual(await readdir(directory), []);
});

test('an active worker lease blocks restart recovery until its accepted work has drained', { skip: process.platform !== 'win32' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'qp-tunnel-elevation-lease-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const unlock = await acquireStateLock(join(directory, 'elevation-session'));
  try { await assert.rejects(assertElevationIdle(directory), error => error.status === 503 && /仍在结束任务/.test(error.message)); }
  finally { await unlock(); }
  await assertElevationIdle(directory);
});

test('parent disconnect during worker initialization drains without waiting on itself', { timeout: 3000 }, async t => {
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\qp-tunnel-elevation-${randomUUID()}` : join(tmpdir(), `qp-tunnel-${randomUUID()}.sock`);
  const secret = randomBytes(32), id = randomBytes(16).toString('hex');
  let release, entered, closed = false;
  const gate = new Promise(resolve => { release = resolve; }), began = new Promise(resolve => { entered = resolve; });
  const server = createServer(socket => {
    const send = messages(socket, message => {
      assert.equal(authentic(message.proof, proof(secret, 'worker', id)), true);
      send({ type: 'accepted', proof: proof(secret, 'parent', id) });
      began.then(() => socket.destroy());
    });
  });
  await new Promise(resolve => server.listen(pipe, resolve));
  const worker = await startElevationWorker('unused', 'unused', { readDescriptor: async () => ({ pipe, id, secret: Buffer.from(secret) }),
    runtimeFactory: async () => { entered(); await gate; return { runner: { settled: async () => {} }, runtime: { close: async () => { closed = true; } } }; } });
  t.after(() => { release(); worker.socket.destroy(); server.close(); });
  await began; await new Promise(resolve => setTimeout(resolve, 20));
  release(); await worker.shutdown(); assert.equal(closed, true);
});

test('a descriptor cannot authorize a different Windows account', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'qp-tunnel-elevation-account-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'record.json'), value = { schemaVersion: 1, id: randomBytes(16).toString('hex'),
    pipe: `\\\\.\\pipe\\qp-tunnel-elevation-${randomUUID()}`, sid, createdAt: Date.now(), parentPid: process.pid,
    stateDir: directory, packageRoot: directory, packageManifestDigest: 'a'.repeat(64), developmentMode: 'bundle', expectedRevision: 1, ciphertext: 'YWJj' };
  const bytes = Buffer.from(JSON.stringify(value)); await writeFile(file, bytes);
  await assert.rejects(readElevationDescriptor(file, createHash('sha256').update(bytes).digest('hex'), async () => ({ exitCode: 0,
    stdout: JSON.stringify({ sid: 'S-1-5-21-123-456-789-1002', elevated: true }) })), /不支持切换到其他管理员账号/);
});

for (const lostReply of [false, true]) test(`real pipe loss waits for the worker lease, then interrupts only its accepted runtime IDs (lost reply: ${lostReply})`, { skip: process.platform !== 'win32', timeout: 5000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'qp-tunnel-worker-recovery-'));
  const state = new BootstrapState(directory); await state.initialize(); await state.saveProfile(profile, 0);
  const sessionId = randomBytes(16).toString('hex'), otherSession = randomBytes(16).toString('hex');
  const workerState = bindElevationTasks(new BootstrapState(directory), sessionId);
  let lease = await acquireStateLock(join(directory, 'elevation-session'));
  const pipe = `\\\\.\\pipe\\qp-tunnel-elevation-${randomUUID()}`;
  let peer, acceptedId, submissions = 0;
  const server = createServer(socket => {
    peer = socket;
    const send = messages(socket, async message => {
      validateRuntimeRequest(message);
      let result;
      if (message.method === 'snapshot') result = basic();
      else if (message.method === 'submit') {
        submissions++;
        acceptedId = randomUUID();
        result = { taskId: acceptedId, kind: 'runtime', scope: 'prepare', status: 'running', requestId: 'accepted-before-loss', createdAt: new Date().toISOString() };
        await workerState.writeTask(result);
        if (lostReply) { socket.destroy(); return; }
      }
      send({ id: message.id, result });
    });
  });
  await new Promise(resolve => server.listen(pipe, resolve));
  const socket = createConnection(pipe); await once(socket, 'connect');
  let channel;
  const writer = messages(socket, message => channel.receive(message), () => channel.disconnected());
  channel = runtimeRpc(socket, writer); channel.sessionId = sessionId;
  const modelState = model();
  const runtime = new ElevationRuntime(state, {}, bundle, { platform: 'win32', localRuntime: modelState.local,
    windowsIdentity: async () => ({ sid, elevated: false }), launchElevatedRuntime: async () => channel });
  t.after(async () => { if (lease) { await lease(); lease = null; } await runtime.close(); peer?.destroy(); socket.destroy(); server.close(); await rm(directory, { recursive: true, force: true }); });
  await runtime.initialize(); await runtime.ensureElevated({ expectedRevision: 1 });
  const other = { taskId: randomUUID(), kind: 'runtime', scope: 'prepare', status: 'running', createdAt: new Date().toISOString(), elevationSessionId: otherSession };
  const preflight = { ...other, taskId: randomUUID(), kind: 'preflight', elevationSessionId: sessionId };
  const completed = { ...other, taskId: randomUUID(), status: 'completed', elevationSessionId: sessionId };
  await state.writeTask(other); await state.writeTask(preflight); await state.writeTask(completed);
  const submitted = runtime.submit('prepare', { expectedRevision: 1, requestId: 'accepted-before-loss' });
  if (lostReply) await assert.rejects(submitted, /会话已断开/);
  else { await submitted; peer.destroy(); }
  for (let n = 0; n < 20 && channel.connected; n++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(channel.connected, false);
  assert.equal((await runtime.snapshot()).status.busy, true);
  assert.equal((await state.task(acceptedId)).status, 'running');
  assert.throws(() => runtime.assertProfileChangeAllowed(profile), /会话已断开/);
  await lease(); lease = null;
  for (let n = 0; n < 50 && !runtime.recovered; n++) await new Promise(resolve => setTimeout(resolve, 20));
  const snapshot = await runtime.snapshot();
  assert.equal(snapshot.status.busy, false); assert.equal(snapshot.status.phase, 'unknown'); assert.equal(snapshot.service.status.ready, false);
  assert.match(snapshot.status.error, /中断.*重新打开/);
  assert.equal((await state.task(acceptedId)).status, 'interrupted');
  assert.equal((await state.task(other.taskId)).status, 'running');
  assert.equal((await state.task(preflight.taskId)).status, 'running');
  assert.equal((await state.task(completed.taskId)).status, 'completed');
  assert.equal(submissions, 1);
  assert.doesNotThrow(() => runtime.assertProfileChangeAllowed(profile));
  await assert.rejects(runtime.saveProfile(profile, 1), /重新打开控制台后修改/);
});

test('Windows DPAPI round trip is current-user protected and descriptor rejects a changed digest', { skip: process.platform !== 'win32' }, async t => {
  const identity = await windowsIdentity(); assert.match(identity.sid, sidPattern());
  const secret = randomBytes(32), cipher = await protectSession('protect', secret);
  assert.equal(cipher.equals(secret), false); assert.deepEqual(await protectSession('unprotect', cipher), secret);
  const directory = await mkdtemp(join(tmpdir(), 'qp-tunnel-elevation-descriptor-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'record.json'); await writeFile(file, '{}');
  await assert.rejects(readElevationDescriptor(file, 'a'.repeat(64)), /已变化/);
  function sidPattern() { return /^S-1-5-[0-9-]+$/; }
});
