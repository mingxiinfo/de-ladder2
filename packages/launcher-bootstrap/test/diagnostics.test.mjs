import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, link, unlink, symlink, utimes, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { collectDiagnostics, DIAGNOSTIC_LIMITS, redactDiagnosticText, sanitizeDiagnosticDetails } from '../src/diagnostics.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'qp-tunnel-diagnostics-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'bootstrap'), dataDir = join(root, 'runtime');
  await mkdir(join(directory, 'tasks'), { recursive: true }); await mkdir(join(dataDir, 'logs'), { recursive: true });
  const profile = { deploymentId: 'diag-fixture', internal: { os: 'windows', runtime: 'native', dataDir },
    domestic: { ssh: { host: '203.0.113.25', port: 22, user: 'root' } }, network: { site: { driver: 'wireguard' } } };
  await writeFile(join(directory, 'profile.json'), JSON.stringify({ revision: 1, profile }));
  await writeFile(join(directory, 'runtime-reference.json'), JSON.stringify({ schemaVersion: 1, deploymentId: profile.deploymentId, configFile: join(dataDir, 'runtime.json') }));
  await writeFile(join(dataDir, 'runtime-owner.json'), JSON.stringify({ schemaVersion: 1, deploymentId: profile.deploymentId }));
  const serviceId = `QPJoyLauncher${createHash('sha256').update(profile.deploymentId).digest('hex').slice(0, 16)}`;
  const collect = options => collectDiagnostics({ state: { directory }, instance: { version: '0.1.0', kind: 'source', token: 'NEVER-INSTANCE-TOKEN' }, ...options });
  const task = async value => { const id = randomUUID(); await writeFile(join(directory, 'tasks', `${id}.json`), JSON.stringify({ taskId: id, ...value })); return id; };
  return { root, directory, dataDir, profile, serviceId, collect, task };
}

test('diagnostic collection selects public task/status fields and fixed local log names only', async t => {
  const f = await fixture(t);
  await f.task({ kind: 'installation', scope: 'install', status: 'failed', error: '部署失败', errorCode: 'INSTALL_FAILED',
    createdAt: '2026-12-01T00:00:00Z', finishedAt: '2026-12-01T00:01:00Z', password: 'NEVER-TASK-PASSWORD',
    progress: { stages: [{ id: 'domestic', title: '公网服务', status: 'failed', message: '软件源不可达',
      details: [{ id: 'package', title: '安装依赖', status: 'failed' }], checks: [{ id: 'apt', status: 'blocked', message: '网络连接超时' }] }] },
    diagnostics: { code: 'APT_FAILED', message: '无法安装依赖', stdout: 'NEVER-STDOUT', checks: [{ code: 'SOURCE', status: 'failed', message: '203.0.113.25: 软件源不可达' }] } });
  await writeFile(join(f.dataDir, 'runtime-status.json'), JSON.stringify({ state: 'failed', reasons: ['CORE_START_FAILED'], at: '2026-12-01T00:01:00Z', secret: 'NEVER-RUNTIME-STATUS' }));
  await writeFile(join(f.dataDir, 'service-install-journal.json'), JSON.stringify({ phase: 'permissions', deploymentId: f.profile.deploymentId, password: 'NEVER-JOURNAL' }));
  await writeFile(join(f.dataDir, 'core.log'), '2026-12-01 ERROR ECONNREFUSED 127.0.0.1:15432\n');
  await writeFile(join(f.dataDir, 'logs', `${f.serviceId}.wrapper.log`), 'Service process exited: 1\n');
  for (const file of ['runtime.json', '.env', 'peer.conf', 'identity-config.json']) await writeFile(join(f.dataDir, file), 'NEVER-PRIVATE-CONFIG');
  await writeFile(join(f.directory, 'ssh-credential.json'), 'NEVER-ENCRYPTED-CREDENTIAL');
  await writeFile(join(f.dataDir, 'logs', 'other-service.err.log'), 'NEVER-OTHER-SERVICE');
  const result = await f.collect({ runtimeSnapshot: { status: { phase: 'failed', prepared: true, password: 'NEVER-SNAPSHOT' },
    service: { status: { installed: false, state: 'NotInstalled' } } } });
  assert.equal(result.summary.deployment.domestic.host, '203.0.113.25');
  assert.equal(result.timeline.some(entry => entry.code === 'APT_FAILED'), true);
  assert.equal(result.timeline.some(entry => entry.stage === '公网服务 / 安装依赖'), true);
  assert.equal(result.runtime.status.state, 'failed'); assert.equal(result.runtime.serviceJournal.phase, 'permissions');
  assert.equal(result.runtime.snapshot.status.prepared, true);
  assert.match(result.logs.find(log => log.name === 'core.log').text, /ECONNREFUSED/);
  assert.match(result.logs.find(log => log.name.endsWith('.wrapper.log')).text, /exited: 1/);
  assert.equal(result.logs.find(log => log.name === 'identity.log').status, 'unavailable');
  assert.doesNotMatch(JSON.stringify(result), /NEVER-/);
  assert.equal(result.privacy.uploaded, false);
  assert.equal(await readFile(join(f.directory, 'ssh-credential.json'), 'utf8'), 'NEVER-ENCRYPTED-CREDENTIAL');
});

test('recorded task events take precedence and every diagnostic text field is redacted', async t => {
  const f = await fixture(t);
  await f.task({ kind: 'runtime', scope: 'deploy-network', status: 'failed', error: 'legacy-unused',
    events: [{ at: '2026-12-01T00:00:00Z', stage: 'domestic', level: 'error', code: 'PACKAGE_FAILED', message: 'password="fixture-task-secret" apt exit=100', extra: 'NEVER-EXTRA' }],
    diagnostics: { code: 'REMOTE_FAILED', message: 'request body: {"unknown": "NEVER-BODY"}',
      checks: [{ code: 'AUTH', message: 'Bearer fixture-token-secret', status: 'failed', token: 'NEVER-CHECK-TOKEN' }] } });
  const result = await f.collect();
  assert.equal(result.timeline[0].code, 'PACKAGE_FAILED');
  assert.match(result.timeline[0].message, /apt exit=100/);
  assert.doesNotMatch(JSON.stringify(result), /fixture-task-secret|fixture-token-secret|NEVER-|legacy-unused/);
  assert.equal(result.timeline.every(entry => Object.keys(entry).sort().join(',') === 'at,code,level,message,source,stage'), true);
});

test('common credentials, PEM fragments, multiline config and authenticated URLs are removed', () => {
  const cases = [
    'sshPassword="secret-one" password: \'secret two\' PGPASSWORD=secret-three',
    'Authorization: Bearer secret-four\nCookie: sid=secret-five; csrf=secret-six',
    'Bearer secret-seven Basic c2VjcmV0LWVpZ2h0',
    'https://alice:secret-nine@203.0.113.25/path?access_token=secret-ten&%74oken=secret-eleven#secret-twelve',
    '-----BEGIN OPENSSH PRIVATE KEY-----\nsecret-thirteen\n-----END OPENSSH PRIVATE KEY-----\nerror after key',
    'secret-fourteen\n-----END RSA PRIVATE KEY-----',
    '-----BEGIN PRIVATE KEY-----\nsecret-fifteen',
    '<key>secret-sixteen</key>',
    'PrivateKey = secret-seventeen\nPresharedKey=secret-eighteen',
    'ALTER USER test PASSWORD \'secret nineteen\'; --password "secret twenty"',
    'config: {\n  unknown: "secret-twentyone"\n}',
    '{"request":{"body":{"unknown":"secret-twentytwo"}}}',
    '{"secrets":{"unknown":"secret-twentythree"}}',
    'password="secret-twentyfour truncated with spaces',
    '--password \'secret-twentyfive truncated with spaces'
  ];
  for (const value of cases) assert.doesNotMatch(redactDiagnosticText(value), /secret-|secret (?:two|nineteen|twenty)|c2VjcmV0/);
  assert.match(redactDiagnosticText('2026-12-01 ERROR network 203.0.113.25:51828 unreachable'), /203\.0\.113\.25:51828 unreachable/);
  assert.equal(redactDiagnosticText(redactDiagnosticText('password="secret" apt exit=100')), redactDiagnosticText('password="secret" apt exit=100'));
  assert.equal(redactDiagnosticText('x'.repeat(1000), 24).length <= 24, true);
  const details = sanitizeDiagnosticDetails({ code: 'APT_FAILED', message: 'token=secret-final', stdout: 'NEVER-STDOUT',
    checks: [{ code: 'NETWORK', status: 'failed', message: 'timeout', nested: { password: 'NEVER-NESTED' } }] });
  assert.deepEqual(Object.keys(details).sort(), ['checks', 'code', 'message']);
  assert.doesNotMatch(JSON.stringify(details), /secret-final|NEVER-/);
});

test('tails are bounded, partial first lines discarded, and total JSON fits the authenticated RPC', async t => {
  const f = await fixture(t);
  await writeFile(join(f.dataDir, 'core.log'), 'skip-this-line-' + 'x'.repeat(DIAGNOSTIC_LIMITS.logBytes) + '\nlast useful error\n');
  const result = await f.collect(), core = result.logs.find(log => log.name === 'core.log');
  assert.equal(core.truncated, true); assert.equal(core.bytes, DIAGNOSTIC_LIMITS.logBytes);
  assert.equal(core.text, 'last useful error\n'); assert.equal(result.truncation.logs, true);
  const noisy = '\\'.repeat(DIAGNOSTIC_LIMITS.logBytes);
  for (const name of result.logs.map(item => item.name)) await writeFile(join(f.dataDir, name), noisy);
  for (let i = 0; i < 4; i++) await f.task({ kind: 'runtime', events: Array.from({ length: 100 }, () => ({ code: 'ERR', stage: '中'.repeat(120), message: '中'.repeat(600) })) });
  const bounded = await f.collect();
  assert.ok(bounded.timeline.length <= DIAGNOSTIC_LIMITS.timelineEntries);
  assert.equal(bounded.truncation.timeline, true);
  assert.equal(bounded.truncation.report, true);
  assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= DIAGNOSTIC_LIMITS.reportBytes);
  assert.ok(bounded.logs.reduce((total, item) => total + (item.bytes || 0), 0) <= DIAGNOSTIC_LIMITS.totalLogBytes);
});

test('hardlinks, directory links and mismatched ownership never expose file content', async t => {
  const f = await fixture(t);
  const secretFile = join(f.root, 'private-fixture.txt'); await writeFile(secretFile, 'NEVER-LINKED-SECRET');
  await link(secretFile, join(f.dataDir, 'core.log'));
  let result = await f.collect();
  assert.equal(result.logs.find(log => log.name === 'core.log').status, 'unavailable');
  assert.doesNotMatch(JSON.stringify(result), /NEVER-LINKED-SECRET/);
  await unlink(join(f.dataDir, 'core.log'));
  const linkedDir = join(f.root, 'linked-runtime'); await symlink(f.dataDir, linkedDir, process.platform === 'win32' ? 'junction' : 'dir');
  const changed = structuredClone(f.profile); changed.internal.dataDir = linkedDir;
  await writeFile(join(f.directory, 'profile.json'), JSON.stringify({ revision: 1, profile: changed }));
  await writeFile(join(f.directory, 'runtime-reference.json'), JSON.stringify({ schemaVersion: 1, deploymentId: changed.deploymentId, configFile: join(linkedDir, 'runtime.json') }));
  result = await f.collect(); assert.equal(result.runtime.availability.status, 'unavailable'); assert.equal(result.logs.length, 0);
  await unlink(linkedDir);
  await writeFile(join(f.directory, 'profile.json'), JSON.stringify({ revision: 1, profile: f.profile }));
  await writeFile(join(f.directory, 'runtime-reference.json'), JSON.stringify({ schemaVersion: 1, deploymentId: f.profile.deploymentId, configFile: join(f.dataDir, 'runtime.json') }));
  await writeFile(join(f.dataDir, 'runtime-owner.json'), JSON.stringify({ schemaVersion: 1, deploymentId: 'another-deployment' }));
  result = await f.collect(); assert.equal(result.runtime.availability.status, 'unavailable'); assert.equal(result.logs.length, 0);
});

test('task limits, missing state and oversized or corrupt records degrade without failing the export', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 53; i++) {
    const id = await f.task({ kind: 'runtime', status: 'completed', scope: `fixture-${i}`, createdAt: '2026-12-01T00:00:00Z' });
    await utimes(join(f.directory, 'tasks', `${id}.json`), new Date(1700000000000 + i * 1000), new Date(1700000000000 + i * 1000));
  }
  let result = await f.collect(); assert.equal(result.truncation.tasks, true); assert.equal(result.timeline.length, 50);
  assert.equal(result.timeline.some(entry => entry.stage === 'fixture-0'), false);
  await writeFile(join(f.dataDir, 'runtime-status.json'), 'x'.repeat(DIAGNOSTIC_LIMITS.jsonBytes + 1));
  await writeFile(join(f.dataDir, 'service-install-journal.json'), '{invalid');
  await f.task({ kind: 'preflight', progress: { stages: [null, { checks: [null, 42], details: [null] }] }, result: { checks: [null, 42] } });
  result = await f.collect(); assert.match(result.runtime.status.reason, /上限/); assert.match(result.runtime.serviceJournal.reason, /格式无效/);
  const missing = await collectDiagnostics({ state: { directory: join(f.root, 'does-not-exist') } });
  assert.ok(missing.warnings.length); assert.equal(missing.logs.length, 0);
  const invalid = await collectDiagnostics({ state: { directory: 'relative/path' } });
  assert.ok(invalid.warnings.length); assert.equal(invalid.logs.length, 0);
});

test('unreadable owned logs are reported unavailable without blocking other diagnostics', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async t => {
  const f = await fixture(t), file = join(f.dataDir, 'core.log'); await writeFile(file, 'NEVER-NO-PERMISSION'); await chmod(file, 0);
  t.after(() => chmod(file, 0o600).catch(() => {}));
  const result = await f.collect(); assert.equal(result.logs.find(log => log.name === 'core.log').status, 'unavailable');
  assert.doesNotMatch(JSON.stringify(result), /NEVER-NO-PERMISSION/);
});
