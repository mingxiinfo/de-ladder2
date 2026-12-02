import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildSshInvocation, DOMESTIC_INSPECTION_SCRIPT, inspectDomestic, inspectLocal, listenerSnapshot, parseListeners, runProcess } from '../src/preflight.mjs';

function profile() {
  return {
    internal: { os: 'windows', runtime: 'native', dataDir: 'E:\\Launcher Data', ports: { api: 18090, identity: 18443, dns: 53 }, database: { mode: 'managed', port: 5432 } },
    domestic: { os: 'linux', runtime: 'native', ssh: { host: 'edge.example.test', port: 22, user: 'root', identityFile: '', knownHostsFile: '' } },
    network: { endpoint: { host: 'edge.example.test', port: 51820 } },
    access: { publicBaseUrl: 'https://edge.example.test' },
  };
}

function output({ system = 'Linux', listener = '', ports = 'ss' } = {}) {
  return `MX_PREFLIGHT_V1\nos|${system}\nuid|0\nsystemd|yes\npackage-manager|apt-get\ntool|tar|yes\ntool|wg|no\ntool|nginx|no\ntool|docker|no\ntool|psql|no\ntool|sudo|yes\nports|${ports}\n${listener}\nports-end\nMX_PREFLIGHT_END\n`;
}

test('SSH construction isolates user configuration, forwarding and host-key mutations', () => {
  const p = profile();
  p.domestic.ssh.identityFile = 'C:\\User Space\\id_ed25519';
  p.domestic.ssh.knownHostsFile = 'C:\\User Space\\known_hosts';
  const call = buildSshInvocation(p, { platform: 'win32', sshPath: 'C:\\Program Files\\Git\\usr\\bin\\ssh.exe' });
  assert.equal(call.shell, false);
  assert.deepEqual(call.args.slice(0, 3), ['-F', '/dev/null', '-T']);
  assert.deepEqual(buildSshInvocation(p, { platform: 'win32', sshPath: 'C:\\Windows\\System32\\OpenSSH\\ssh.exe' }).args.slice(0, 3), ['-F', 'NUL', '-T']);
  for (const option of ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'UpdateHostKeys=no', 'PasswordAuthentication=no', 'KbdInteractiveAuthentication=no', 'ClearAllForwardings=yes', 'ForwardAgent=no', 'PermitLocalCommand=no', 'ProxyCommand=none', 'ProxyJump=none', 'ControlMaster=no', 'ControlPath=none', 'ControlPersist=no', 'Tunnel=no']) assert.ok(call.args.includes(option), option);
  assert.ok(call.args.includes(p.domestic.ssh.identityFile));
  assert.ok(call.args.includes('UserKnownHostsFile="C:/User Space/known_hosts"'));
  assert.deepEqual(call.args.slice(-4), ['--', 'edge.example.test', 'sh', '-s']);
  assert.equal(call.input, DOMESTIC_INSPECTION_SCRIPT);
  assert.ok(!call.input.includes(p.domestic.ssh.host));
  assert.ok(!call.args.some(arg => arg.includes('accept-new')));
});

test('host, user, ports and control-character injection never reach a runner', async () => {
  const changes = [
    p => { p.domestic.ssh.host = '-oProxyCommand=touch /tmp/injected'; },
    p => { p.domestic.ssh.host = 'edge.test; id'; },
    p => { p.domestic.ssh.host = '999.999.999.999'; },
    p => { p.domestic.ssh.user = 'root; id'; },
    p => { p.domestic.ssh.port = '22 -oProxyCommand=x'; },
    p => { p.domestic.ssh.identityFile = 'file\ncommand'; },
    p => { p.network.endpoint.port = 65536; },
  ];
  for (const change of changes) {
    const p = profile(); change(p);
    const result = await inspectDomestic(p, { run: () => assert.fail('runner must not execute') });
    assert.equal(result.status, 'blocked');
  }
});

test('SSH allows IP literals and agent authentication without reading a key', () => {
  const p = profile(); p.domestic.ssh.host = '2001:db8::1';
  const call = buildSshInvocation(p, { platform: 'linux' });
  assert.equal(call.args[1], '/dev/null');
  assert.ok(!call.args.includes('-i'));
  assert.ok(call.args.includes('2001:db8::1'));
});

test('remote exit failure, timeout, output limit and malformed response are blocked', async () => {
  for (const result of [
    { exitCode: 255, stderr: 'PRIVATE KEY CONTENT SHOULD NOT APPEAR', stdout: output() },
    { exitCode: 0, timedOut: true, stdout: output() },
    { exitCode: 0, outputLimited: true, stdout: output() },
    { exitCode: 0, stdout: 'not a preflight' },
    { exitCode: 0, error: 'ENOENT', stdout: output() },
  ]) {
    const report = await inspectDomestic(profile(), { run: async () => result });
    assert.equal(report.status, 'blocked');
    assert.ok(!JSON.stringify(report).includes('PRIVATE KEY'));
  }
});

test('read-only remote facts separate installation readiness and detect occupied ports', async () => {
  const pending = await inspectDomestic(profile(), { run: async call => {
    assert.equal(call.input, DOMESTIC_INSPECTION_SCRIPT);
    return { exitCode: 0, stdout: output() };
  } });
  assert.equal(pending.status, 'warning');
  assert.equal(pending.capabilities.installationImplemented, false);
  assert.equal(pending.capabilities.runtimeReadiness, 'not-ready');
  const occupied = await inspectDomestic(profile(), { run: async () => ({ exitCode: 0, stdout: output({ listener: 'udp UNCONN 0 0 0.0.0.0:51820 0.0.0.0:*' }) }) });
  assert.equal(occupied.status, 'blocked');
  const unknown = await inspectDomestic(profile(), { run: async () => ({ exitCode: 0, stdout: output({ ports: 'unavailable' }) }) });
  assert.equal(unknown.status, 'blocked');
  const wrongOs = await inspectDomestic(profile(), { run: async () => ({ exitCode: 0, stdout: output({ system: 'Darwin' }) }) });
  assert.equal(wrongOs.status, 'blocked');
  const brokenPorts = await inspectDomestic(profile(), { run: async () => ({ exitCode: 0, stdout: output({ listener: 'permission denied reading network namespace' }) }) });
  assert.equal(brokenPorts.status, 'blocked');
});

function snapshot() {
  return { platform: 'win32', arch: 'x64', nodeVersion: '22.10.0', tools: { ssh: 'ssh.exe', tar: 'tar.exe', sc: 'sc.exe' }, dataPath: { ok: true, exists: false, ancestor: 'E:\\' }, listeners: [] };
}

test('Windows missing production tools cannot produce a passed bootstrap', async () => {
  const current = snapshot(); current.tools.ssh = null;
  const blocked = await inspectLocal(profile(), { probe: async () => current });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.checks.find(c => c.id === 'tool.ssh').status, 'blocked');
  const readyForPlanning = await inspectLocal(profile(), { probe: async () => snapshot() });
  assert.equal(readyForPlanning.status, 'warning');
  assert.equal(readyForPlanning.checks.find(c => c.id === 'runtime.psql').status, 'warning');
  assert.equal(readyForPlanning.capabilities.installationImplemented, false);
});

test('Windows local preflight executes the fixed System32 netstat even when user PATH contains a namesake', { skip: process.platform !== 'win32' }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'qp-tunnel-netstat-preflight-'));
  t.after(async () => { assert.ok(directory.startsWith(path.join(tmpdir(), 'qp-tunnel-netstat-preflight-'))); await rm(directory, { recursive: true, force: true }); });
  await writeFile(path.join(directory, 'netstat.exe'), 'untrusted PATH fixture');
  const previousPath = process.env.PATH, calls = [];
  const stub = t.mock.method(childProcess, 'spawn', (command, args) => {
    calls.push({ command, args });
    const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true;
    setImmediate(() => { child.stdout.end('TCP 127.0.0.1:54321 0.0.0.0:0 LISTENING 123\n'); child.stderr.end(); child.emit('close', 0); });
    return child;
  });
  try {
    process.env.PATH = directory + ';' + (previousPath || ''); syncBuiltinESMExports();
    const input = profile(); input.internal.dataDir = directory;
    const result = await inspectLocal(input);
    assert.deepEqual(calls, [{ command: path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'netstat.exe'), args: ['-ano'] }]);
    assert.equal(result.checks.find(check => check.id === 'port.api').status, 'passed');
  } finally {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    stub.mock.restore(); syncBuiltinESMExports();
  }
});

test('local OS mismatch, unknown ports, denied data path and older Node block', async () => {
  for (const override of [{ platform: 'linux' }, { listeners: null }, { dataPath: { ok: false } }, { nodeVersion: '20.1.0' }]) {
    const report = await inspectLocal(profile(), { probe: async () => ({ ...snapshot(), ...override }) });
    assert.equal(report.status, 'blocked');
  }
  const collision = await inspectLocal(profile(), { probe: async () => ({ ...snapshot(), listeners: [{ protocol: 'tcp', port: 18090 }] }) });
  assert.equal(collision.status, 'blocked');
  assert.equal((await inspectLocal(profile(), { probe: async () => undefined })).status, 'blocked');
  const linux = profile(); linux.internal.os = 'linux'; linux.internal.dataDir = '/var/lib/launcher';
  const noSystemd = await inspectLocal(linux, { probe: async () => ({ ...snapshot(), platform: 'linux', tools: { ssh: '/usr/bin/ssh', tar: '/usr/bin/tar', systemctl: '/usr/bin/systemctl' }, systemdActive: false }) });
  assert.equal(noSystemd.checks.find(c => c.id === 'service-manager').status, 'blocked');
});

test('listener formats inspect TCP listeners and UDP bindings, not outgoing TCP sessions', () => {
  assert.deepEqual(parseListeners('TCP 127.0.0.1:18090 0.0.0.0:0 LISTENING 123\nTCP 127.0.0.1:50000 1.2.3.4:443 ESTABLISHED 123\nUDP [::]:53 *:* 12', 'windows'), [{ protocol: 'tcp', port: 18090 }, { protocol: 'udp', port: 53 }]);
  assert.deepEqual(parseListeners('tcp4 0 0 *.18443 *.* LISTEN\nudp4 0 0 *.53 *.*', 'netstat'), [{ protocol: 'tcp', port: 18443 }, { protocol: 'udp', port: 53 }]);
});

test('Windows listener parsing accepts localized or undecodable headings without accepting unknown output', () => {
  for (const heading of ['活动连接\n协议 本地地址 外部地址 状态 PID', '\ufffd\ufffd\ufffd\ufffd\n\ufffd\ufffd \ufffd\ufffd\ufffd\ufffd']) {
    assert.deepEqual(listenerSnapshot({ exitCode: 0, stdout: `${heading}\nTCP 0.0.0.0:18090 0.0.0.0:0 LISTENING 17\nUDP [::]:53 *:* 18` }, 'windows'), [{ protocol: 'tcp', port: 18090 }, { protocol: 'udp', port: 53 }]);
  }
  assert.equal(listenerSnapshot({ exitCode: 0, stdout: '拒绝访问' }, 'windows'), null);
  assert.equal(listenerSnapshot({ exitCode: 0, stdout: 'TCP invalid invalid LISTENING 2' }, 'windows'), null);
  assert.equal(listenerSnapshot({ exitCode: 0, stdout: 'TCP 0.0.0.0:80 0.0.0.0:0 LISTENING 2', outputLimited: true }, 'windows'), null);
});

test('process runner reports missing command, deadline and capped output without SSH', async () => {
  const missing = await runProcess({ command: 'launcher-preflight-missing-command', timeoutMs: 1000 });
  assert.equal(missing.error, 'ENOENT');
  const timeout = await runProcess({ command: process.execPath, args: ['-e', 'setTimeout(()=>{},5000)'], timeoutMs: 80 });
  assert.equal(timeout.timedOut, true);
  const limited = await runProcess({ command: process.execPath, args: ['-e', 'process.stdout.write("x".repeat(10000))'], maxOutputBytes: 64 });
  assert.equal(limited.outputLimited, true);
  assert.ok(Buffer.byteLength(limited.stdout) <= 64);
});
