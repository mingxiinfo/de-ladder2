import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startBootstrapServer } from '../src/server.mjs';
import { BootstrapState } from '../src/state.mjs';

const example = JSON.parse(await readFile(new URL('../examples/windows-internal.example.json', import.meta.url), 'utf8'));
const draft = () => {
  const profile = structuredClone(example);
  profile.domestic.ssh.host = ''; profile.domestic.ssh.port = 0;
  profile.access.publicBaseUrl = ''; profile.access.issuer = '';
  profile.internal.ports.dns = 15353;
  return profile;
};
const update = (setup, fields = {}) => ({ expectedRevision: setup.revision, expectedProfileRevision: setup.profileRevision,
  step: setup.step, view: setup.view, auth: setup.auth, adminAccount: setup.adminAccount, draft: setup.draft, ...fields });

async function fixture(t, inspectors) {
  const directory = await mkdtemp(join(tmpdir(), 'qpjoy-setup-state-'));
  let app = await startBootstrapServer({ stateDir: directory, port: 0, inspectors });
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  return {
    directory, get app() { return app; },
    async restart() { await app.close(); app = await startBootstrapServer({ stateDir: directory, port: 0, inspectors }); },
    call(route, method = 'GET', body) { return fetch(`${app.url}${route}`, { method,
      headers: { Authorization: `Bearer ${app.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) }); },
    async snapshot() { return (await this.call('/api/state')).json(); }
  };
}

test('wizard draft survives a new backend and keeps incomplete non-secret advanced choices', async t => {
  const f = await fixture(t);
  const initial = await f.snapshot();
  assert.equal(initial.setup.revision, 0); assert.equal(initial.setup.auth, 'password');
  const profile = draft();
  const saved = await (await f.call('/api/setup', 'PUT', update(initial.setup, { draft: profile, auth: 'key', adminAccount: 'owner' }))).json();
  assert.equal(saved.revision, 1);
  await f.restart();
  const reopened = await f.snapshot();
  assert.deepEqual(reopened.setup, saved); assert.equal(reopened.profile, null);
  assert.equal(reopened.setup.draft.internal.ports.dns, 15353);
  assert.equal(reopened.setup.draft.deploymentId, profile.deploymentId);
  const reset = await f.call('/api/setup/restart', 'POST', { expectedRevision: saved.revision, expectedProfileRevision: 0 });
  assert.equal(reset.status, 200);
  assert.deepEqual((await reset.json()).draft, profile);
});

test('wizard persistence rejects secrets, arbitrary fields and malformed shapes without changing the checkpoint', async t => {
  const f = await fixture(t), initial = (await f.snapshot()).setup;
  const payloads = [
    { ...update(initial, { draft: draft() }), sshPassword: 'secret-fixture' },
    { ...update(initial, { draft: draft() }), adminPassword: 'secret-fixture' },
    update(initial, { draft: { ...draft(), password: 'secret-fixture' } }),
    update(initial, { draft: { ...draft(), domestic: { ...draft().domestic, ssh: { ...draft().domestic.ssh, privateKey: 'secret-fixture' } } } }),
    update(initial, { draft: JSON.parse('{"__proto__":{"password":"secret-fixture"}}') }),
    update(initial, { draft: { schemaVersion: 1 } }),
    update(initial, { draft: { ...draft(), deploymentId: 'x'.repeat(4097) } }),
    update(initial, { step: 3 }), update(initial, { auth: 'remember-password' })
  ];
  for (const payload of payloads) {
    const response = await f.call('/api/setup', 'PUT', payload);
    assert.equal(response.status, 422);
    assert.doesNotMatch(await response.text(), /secret-fixture/);
  }
  assert.deepEqual((await f.snapshot()).setup, initial);
  await assert.rejects(readFile(join(f.directory, 'setup.json')), { code: 'ENOENT' });
});

test('wizard restart preserves the saved configuration, installation records and runtime reference', async t => {
  const f = await fixture(t);
  const profile = structuredClone(example); profile.internal.ports.dns = 15353;
  profile.network.site = { driver: 'openvpn', port: 1195, transport: 'udp' };
  assert.equal((await f.call('/api/profile', 'PUT', { profile, expectedRevision: 0 })).status, 200);
  const current = (await f.snapshot()).setup;
  const edits = structuredClone(profile); edits.internal.ports.dns = 25453;
  const setup = await (await f.call('/api/setup', 'PUT', update(current, { draft: edits, step: 2, view: 'overview', auth: 'agent' }))).json();
  const task = { taskId: randomUUID(), requestId: 'saved-installation', kind: 'installation', scope: 'install', status: 'completed', createdAt: new Date().toISOString() };
  await f.app.state.writeTask(task);
  const recordedTask = await f.app.state.task(task.taskId);
  const reference = { deploymentId: profile.deploymentId, profileRevision: 1, configFile: 'fixture-owned-config' };
  await f.app.state.saveRuntimeReference(reference);
  const bytes = await readFile(join(f.directory, 'profile.json'), 'utf8');
  const response = await f.call('/api/setup/restart', 'POST', { expectedRevision: setup.revision, expectedProfileRevision: 1 });
  assert.equal(response.status, 200);
  const restarted = await response.json();
  assert.equal(restarted.step, 0); assert.equal(restarted.view, 'setup'); assert.equal(restarted.draft, null); assert.equal(restarted.auth, 'agent');
  assert.equal(await readFile(join(f.directory, 'profile.json'), 'utf8'), bytes);
  assert.deepEqual(await f.app.state.task(task.taskId), recordedTask);
  assert.deepEqual(await f.app.state.runtimeReference(), reference);
});

test('profile changes invalidate old drafts, preserve auth and reject stale wizard writes', async t => {
  const f = await fixture(t);
  await f.call('/api/profile', 'PUT', { profile: example, expectedRevision: 0 });
  const current = (await f.snapshot()).setup;
  const setup = await (await f.call('/api/setup', 'PUT', update(current, { draft: draft(), step: 1, view: 'advanced', auth: 'key', adminAccount: 'owner' }))).json();
  const changed = structuredClone(example); changed.internal.ports.dns = 15353;
  await f.call('/api/profile', 'PUT', { profile: changed, expectedRevision: 1 });
  const next = (await f.snapshot()).setup;
  assert.equal(next.revision, setup.revision); assert.equal(next.profileRevision, 2);
  assert.equal(next.draft, null); assert.equal(next.step, 0); assert.equal(next.view, 'setup');
  assert.equal(next.auth, 'key'); assert.equal(next.adminAccount, 'owner');
  assert.equal((await f.call('/api/setup', 'PUT', update(setup))).status, 409);
  assert.equal((await f.call('/api/setup/restart', 'POST', { expectedRevision: setup.revision, expectedProfileRevision: 1 })).status, 409);
  const payload = update(next, { draft: changed, step: 1 });
  const results = await Promise.all([f.call('/api/setup', 'PUT', payload), f.call('/api/setup', 'PUT', payload)]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
});

test('unchanged profile saves leave revision and file bytes intact while stale callers still conflict', async t => {
  const f = await fixture(t);
  const first = await (await f.call('/api/profile', 'PUT', { profile: example, expectedRevision: 0 })).json();
  const before = await readFile(join(f.directory, 'profile.json'), 'utf8');
  const next = await (await f.call('/api/profile', 'PUT', { profile: structuredClone(example), expectedRevision: first.revision })).json();
  assert.deepEqual(next, first); assert.equal(await readFile(join(f.directory, 'profile.json'), 'utf8'), before);
  const reordered = Object.fromEntries(Object.entries(example).reverse());
  assert.deepEqual(await f.app.state.saveProfile(reordered, first.revision), first);
  assert.equal((await f.call('/api/profile', 'PUT', { profile: example, expectedRevision: 0 })).status, 409);
});

test('active tasks block wizard writes and restart without replaying work', async t => {
  let release, calls = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { local: async () => { calls++; await gate; return { status: 'passed', checks: [] }; } });
  const current = (await f.snapshot()).setup;
  try {
    assert.equal((await f.call('/api/preflight', 'POST', { profile: example, scope: 'local', requestId: 'wizard-busy-preflight' })).status, 202);
    assert.equal((await f.call('/api/setup', 'PUT', update(current, { draft: draft() }))).status, 409);
    assert.equal((await f.call('/api/setup/restart', 'POST', { expectedRevision: 0, expectedProfileRevision: 0 })).status, 409);
  } finally { release(); await f.app.tasks.settled(); }
  assert.equal(calls, 1); assert.equal((await f.snapshot()).setup.revision, 0);
});

test('SSH password remember preference survives backend restart and resetting the wizard', async t => {
  const f=await fixture(t), initial=(await f.snapshot()).setup;
  assert.equal(initial.rememberSshPassword,true);
  const saved=await (await f.call('/api/setup','PUT',update(initial,{draft:draft(),rememberSshPassword:false}))).json();
  assert.equal(saved.rememberSshPassword,false);
  await f.restart();assert.equal((await f.snapshot()).setup.rememberSshPassword,false);
  const reset=await (await f.call('/api/setup/restart','POST',{expectedRevision:saved.revision,expectedProfileRevision:0})).json();
  assert.equal(reset.rememberSshPassword,false);
});

test('corrupt wizard files fail closed without overwriting profile or accepting secrets', async t => {
  const f = await fixture(t);
  const file = join(f.directory, 'setup.json');
  const bad = { revision: 1, profileRevision: 0, step: 0, view: 'setup', auth: 'password', adminAccount: 'admin', draft: null,
    updatedAt: new Date().toISOString(), sshPassword: 'secret-fixture' };
  await writeFile(file, JSON.stringify(bad));
  const state = new BootstrapState(f.directory);
  await assert.rejects(state.setup(), /向导状态损坏/);
  await assert.rejects(state.initialize(), /向导状态损坏/);
  const response = await f.call('/api/setup/restart', 'POST', { expectedRevision: 1, expectedProfileRevision: 0 });
  assert.equal(response.status, 500); assert.doesNotMatch(await response.text(), /secret-fixture/);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), bad);
});
