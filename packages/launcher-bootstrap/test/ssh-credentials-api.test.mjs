import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { startBootstrapServer } from '../src/server.mjs';
import { createPlan } from '../src/plan.mjs';

const example = JSON.parse(await readFile(new URL('../examples/windows-internal.example.json', import.meta.url), 'utf8'));
const password = 'api-SSH-fixture-private-"汉字-only';

async function fixture(t, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'qp-tunnel-credential-api-'));
  const encrypted = new Map(), cryptoCalls = [], invocations = [];
  const credentialDependencies = { platform: 'win32', run: async invocation => {
    const input = JSON.parse(invocation.input); cryptoCalls.push(input.action);
    if (input.action === 'probe') return { exitCode: 0, stdout: 'ok' };
    if (input.action === 'protect') {
      const cipher = randomBytes(48).toString('base64'); encrypted.set(cipher, { entropy: input.entropy, data: input.data });
      return { exitCode: 0, stdout: cipher };
    }
    const record = encrypted.get(input.data);
    if (!record || record.entropy !== input.entropy) return { exitCode: 1, stdout: '', stderr: password };
    return { exitCode: 0, stdout: record.data };
  }, ...overrides.credentialDependencies };
  const inspectors = { local: async () => ({ status: 'passed', checks: [] }), domestic: async (_profile, options) => {
    invocations.push({ received: options?.sshPassword, options }); return { status: 'passed', checks: [] };
  }, ...overrides.inspectors };
  let app;
  const launch = async () => { app = await startBootstrapServer({ stateDir: directory, port: 0, credentialDependencies, inspectors }); };
  await launch();
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const call = (route, method = 'GET', body, headers = {}) => fetch(`${app.url}${route}`, {
    method, headers: { Authorization: `Bearer ${app.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  await call('/api/profile', 'PUT', { expectedRevision: 0, profile: example });
  const save = (fields = {}) => call('/api/ssh/credential', 'POST', { expectedRevision: 1, remember: true, sshPassword: password, ...fields });
  return { directory, get app() { return app; }, call, save, invocations, cryptoCalls, inspectors,
    restart: async () => { await app.close(); await launch(); } };
}

test('credential API persists only protected data, restores status and supports explicit forget', async t => {
  const f = await fixture(t);
  assert.equal((await f.save()).status, 200);
  const snapshot = await (await f.call('/api/state')).json();
  assert.deepEqual(snapshot.sshCredential, { available: true, saved: true, clearable: true, provider: 'windows-dpapi' });
  assert.equal(JSON.stringify(snapshot).includes(password), false);
  assert.equal((await f.save({ sshPassword: '' })).status, 200);
  const files = ['profile.json', 'ssh-credential.json'];
  for (const file of files) assert.equal((await readFile(join(f.directory, file), 'utf8')).includes(password), false);
  await f.restart();
  assert.equal((await (await f.call('/api/state')).json()).sshCredential.saved, true);
  assert.equal((await f.call('/api/ssh/credential', 'POST', { expectedRevision: 1, remember: false })).status, 200);
  const forgotten = (await (await f.call('/api/state')).json()).sshCredential;
  assert.equal(forgotten.saved, false); assert.equal(forgotten.clearable, false);
  assert.equal((await f.save({ sshPassword: '' })).status, 422);
  await assert.rejects(readFile(join(f.directory, 'ssh-credential.json')), { code: 'ENOENT' });
});

test('corrupt and different-target credentials remain explicitly forgettable through the API', async t => {
  const f = await fixture(t); await f.save();
  const other = structuredClone(example); other.domestic.ssh.host = '203.0.113.99';
  assert.equal((await f.call('/api/profile', 'PUT', { expectedRevision: 1, profile: other })).status, 200);
  let status = (await (await f.call('/api/state')).json()).sshCredential;
  assert.equal(status.saved, false); assert.equal(status.clearable, true);
  assert.equal((await f.call('/api/ssh/credential', 'POST', { expectedRevision: 2, remember: false })).status, 200);
  await assert.rejects(readFile(join(f.directory, 'ssh-credential.json')), { code: 'ENOENT' });
  await writeFile(join(f.directory, 'ssh-credential.json'), 'damaged-ciphertext-fixture');
  status = (await (await f.call('/api/state')).json()).sshCredential;
  assert.equal(status.saved, false); assert.equal(status.clearable, true); assert.match(status.reason, /损坏/);
  assert.equal((await f.call('/api/ssh/credential', 'POST', { expectedRevision: 2, remember: false })).status, 200);
  status = (await (await f.call('/api/state')).json()).sshCredential;
  assert.equal(status.clearable, false); assert.equal(status.reason, undefined);
});

test('only explicit saved-password SSH requests decrypt, and invocation credentials are cleared after use', async t => {
  const f = await fixture(t); assert.equal((await f.save()).status, 200);
  const body = { profile: example, scope: 'domestic', requestId: 'saved-password-preflight', useSavedSshPassword: true };
  const accepted = await f.call('/api/preflight', 'POST', body);
  assert.equal(accepted.status, 202); const task = await accepted.json(); await f.app.tasks.settled();
  assert.equal(f.invocations[0].received, password); assert.equal(f.invocations[0].options.sshPassword, '');
  assert.equal(f.cryptoCalls.filter(action => action === 'unprotect').length, 1);
  assert.equal(JSON.stringify(await f.app.state.tasks()).includes(password), false);
  for (const file of await readdir(join(f.directory, 'tasks'))) assert.equal((await readFile(join(f.directory, 'tasks', file), 'utf8')).includes(password), false);
  const repeat = await f.call('/api/preflight', 'POST', body);
  assert.equal(repeat.status, 202); assert.equal((await repeat.json()).taskId, task.taskId);
  assert.equal(f.cryptoCalls.filter(action => action === 'unprotect').length, 1);
  // Agent/key callers do not opt in; an unrelated saved password is never silently injected.
  const agent = await f.call('/api/preflight', 'POST', { profile: example, scope: 'domestic', requestId: 'agent-password-preflight' });
  assert.equal(agent.status, 202); await f.app.tasks.settled();
  assert.equal(f.invocations[1].received, undefined);
  assert.equal(f.cryptoCalls.filter(action => action === 'unprotect').length, 1);
  assert.equal((await f.call('/api/preflight', 'POST', { ...body, requestId: 'local-no-password', scope: 'local' })).status, 409);
  assert.equal((await f.call('/api/preflight', 'POST', { ...body, requestId: 'ambiguous-password', sshPassword: 'transient-fixture' })).status, 400);
  assert.equal(f.invocations.length, 2);
});

test('stale profile, changed target and selected key authentication cannot use a saved password', async t => {
  const f = await fixture(t); await f.save();
  assert.equal((await f.save({ expectedRevision: 0 })).status, 409);
  const other = structuredClone(example); other.domestic.ssh.host = '203.0.113.99';
  const body = { profile: other, scope: 'domestic', requestId: 'foreign-target-password', useSavedSshPassword: true };
  assert.equal((await f.call('/api/preflight', 'POST', body)).status, 409);
  assert.equal(f.invocations.length, 0);
  assert.equal((await f.call('/api/profile', 'PUT', { expectedRevision: 1, profile: other })).status, 200);
  assert.equal((await (await f.call('/api/state')).json()).sshCredential.saved, false);
  assert.ok([409, 422].includes((await f.call('/api/preflight', 'POST', { ...body, requestId: 'missing-target-password' })).status));
  assert.equal(f.invocations.length, 0);
  const keyProfile = structuredClone(example); keyProfile.domestic.ssh.identityFile = 'C:\\fixture\\id_ed25519';
  assert.equal((await f.call('/api/profile', 'PUT', { expectedRevision: 2, profile: keyProfile })).status, 200);
  assert.ok([409, 422].includes((await f.call('/api/preflight', 'POST', { ...body, profile: keyProfile, requestId: 'key-rejects-password' })).status));
  assert.equal(f.invocations.length, 0);
});

test('credential mutations require token, same-origin and valid fields, and never echo secrets on errors', async t => {
  const f = await fixture(t);
  assert.equal((await f.save()).status, 200);
  const body = { expectedRevision: 1, remember: true, sshPassword: password };
  assert.equal((await f.call('/api/ssh/credential', 'POST', body, { Authorization: 'invalid' })).status, 401);
  assert.equal((await f.call('/api/ssh/credential', 'POST', body, { Origin: 'https://foreign.example' })).status, 403);
  for (const payload of [{ ...body, remember: 'true' }, { ...body, extra: password }, { ...body, sshPassword: '\0' }, { ...body, expectedRevision: '1' }]) {
    const response = await f.call('/api/ssh/credential', 'POST', payload);
    assert.ok([400, 422].includes(response.status)); assert.equal((await response.text()).includes(password), false);
  }
});

test('active preflight prevents forgetting or replacing a credential until the accepted operation settles', async t => {
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; }), began = new Promise(resolve => { entered = resolve; });
  const f = await fixture(t, { inspectors: { domestic: async () => { entered(); await gate; return { status: 'passed', checks: [] }; } } });
  await f.save();
  const before = await readFile(join(f.directory, 'ssh-credential.json'), 'utf8');
  try {
    assert.equal((await f.call('/api/preflight', 'POST', { profile: example, scope: 'domestic', requestId: 'credential-active-check', useSavedSshPassword: true })).status, 202);
    await began;
    assert.equal((await f.save({ sshPassword: 'replacement-fixture' })).status, 409);
    assert.equal((await f.call('/api/ssh/credential', 'POST', { expectedRevision: 1, remember: false })).status, 409);
    assert.equal(await readFile(join(f.directory, 'ssh-credential.json'), 'utf8'), before);
  } finally { release(); await f.app.tasks.settled(); }
  assert.equal((await f.call('/api/ssh/credential', 'POST', { expectedRevision: 1, remember: false })).status, 200);
});

test('install resolves a saved password only in memory, and duplicate accepted installs do not decrypt again', async t => {
  const f = await fixture(t); await f.save();
  const submit = f.app.installation.submit.bind(f.app.installation);
  let received, passed;
  f.app.installation.submit = async body => { received = body.sshPassword; passed = body; return { taskId: randomUUID(), status: 'queued' }; };
  const response = await f.call('/api/install', 'POST', { expectedRevision: 1, requestId: 'inject-install-password', adminPassword: 'admin-fixture-123', useSavedSshPassword: true });
  assert.equal(response.status, 202); assert.equal(received, password);
  assert.equal(passed.sshPassword, ''); assert.equal(passed.adminPassword, '');
  assert.equal(Object.hasOwn(passed, 'useSavedSshPassword'), false);
  f.app.installation.submit = submit;
  const profileDigest = createPlan(example).profileDigest;
  const record = { taskId: randomUUID(), requestId: 'install-already-accepted', kind: 'installation', scope: 'install', profileDigest,
    requestDigest: createHash('sha256').update(JSON.stringify({ profileDigest, revision: 1, adminAccount: 'admin' })).digest('hex'),
    status: 'completed', createdAt: new Date().toISOString() };
  await f.app.state.writeTask(record);
  await writeFile(join(f.directory, 'ssh-credential.json'), 'corrupt-fixture');
  const before = f.cryptoCalls.filter(action => action === 'unprotect').length;
  const repeat = await f.call('/api/install', 'POST', { expectedRevision: 1, requestId: record.requestId, useSavedSshPassword: true });
  assert.equal(repeat.status, 202); assert.equal((await repeat.json()).taskId, record.taskId);
  assert.equal(f.cryptoCalls.filter(action => action === 'unprotect').length, before);
  const fresh = await f.call('/api/install', 'POST', { expectedRevision: 1, requestId: 'reject-corrupt-credential', useSavedSshPassword: true });
  assert.ok([409, 422].includes(fresh.status)); assert.equal((await fresh.text()).includes(password), false);
});

test('an unavailable secure store does not prevent explicit transient SSH authentication', async t => {
  const f = await fixture(t, { credentialDependencies: { platform: 'linux' } });
  assert.equal((await (await f.call('/api/state')).json()).sshCredential.available, false);
  assert.ok([409, 422].includes((await f.save()).status));
  const response = await f.call('/api/preflight', 'POST', { profile: example, scope: 'domestic', requestId: 'transient-unsupported-storage', sshPassword: password });
  assert.equal(response.status, 202); await f.app.tasks.settled();
  assert.equal(f.invocations[0].received, password); assert.equal(f.invocations[0].options.sshPassword, '');
  await assert.rejects(readFile(join(f.directory, 'ssh-credential.json')), { code: 'ENOENT' });
});
