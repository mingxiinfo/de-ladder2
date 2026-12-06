import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { BootstrapState, PersistentTasks, PreflightTasks } from '../src/state.mjs';
import { InstallController } from '../src/install-controller.mjs';
import { createPlan } from '../src/plan.mjs';

const profile = JSON.parse(await readFile(new URL('../examples/windows-internal.example.json', import.meta.url), 'utf8'));
const adminPassword = 'private-admin-password-test';
const sshPassword = 'private-ssh-password-test';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'bootstrap-install-'));
  const state = new BootstrapState(directory); await state.initialize(); await state.saveProfile(profile, 0);
  const calls = [], secrets = [], runner = new PersistentTasks(state);
  const model = { prepared: false, network: false, ready: false, installed: false, busy: false, error: null };
  const hooks = {};
  const runtime = {
    snapshot: async () => ({
      capabilities: { available: true, reason: null, stop: false },
      status: { prepared: model.prepared, profileMatches: model.prepared, busy: model.busy, error: model.error },
      network: { capabilities: { available: true }, status: { phase: model.network ? 'completed' : 'unconfigured' } },
      service: { capabilities: { available: true }, status: { installed: model.installed, ready: model.ready } }
    }),
    submit: async (action, body) => {
      calls.push(action); secrets.push({ action, password: body.adminPassword, sshPassword: body.sshPassword });
      model.busy = true;
      return runner.submit({ kind: 'runtime', scope: action, profileDigest: 'fixture-child', requestId: body.requestId }, async ({ progress }) => {
        await progress({ stages: [{ id: 'fixture', title: '执行组件安装', status: 'running' }] });
        await hooks[action]?.();
        if (action === 'prepare') model.prepared = true;
        if (action === 'deploy-network') model.network = true;
        if (action === 'install-service' || action === 'start') { model.installed = true; model.ready = true; }
        return { status: 'passed' };
      }, { onSettled: () => { model.busy = false; } });
    }
  };
  const inspectors = {
    local: async () => { calls.push('local'); return { status: 'passed', checks: [{ id: 'ports', status: 'passed', message: '端口可用。' }] }; },
    domestic: async (_profile, options) => { calls.push('domestic'); secrets.push({ action: 'ssh', sshPassword: options?.sshPassword }); return { status: 'warning', checks: [{ id: 'sudo', status: 'warning', message: '安装阶段核对权限。' }] }; }
  };
  const preflight = new PreflightTasks(state, inspectors, runner);
  const install = new InstallController(state, preflight, runtime);
  t.after(async () => { install.beginClose(); await install.settled(); await runner.settled(); await rm(directory, { recursive: true, force: true }); });
  const body = { expectedRevision: 1, requestId: 'installation-first-request', adminPassword, sshPassword };
  return { directory, state, calls, secrets, hooks, model, inspectors, runtime, runner, preflight, install, body };
}

test('one accepted request drives checks, preparation, network and service without browser polling; credentials stay out of tasks', async t => {
  const x = await fixture(t);
  const task = await x.install.submit(x.body);
  await x.install.settled();
  assert.deepEqual(x.calls, ['local', 'domestic', 'prepare', 'deploy-network', 'install-service']);
  assert.equal((await x.state.task(task.taskId)).status, 'completed');
  const view = await x.install.snapshot();
  assert.equal(view.status.phase, 'completed'); assert.equal(view.status.serviceReady, true); assert.equal(view.status.h2iReady, false);
  assert.equal(view.status.stages.length, 5); assert.ok(view.status.stages.every(stage => stage.status === 'completed'));
  assert.equal(x.secrets.find(call => call.action === 'prepare').password, adminPassword);
  assert.equal(x.secrets.find(call => call.action === 'ssh').sshPassword, sshPassword);
  assert.equal(x.secrets.find(call => call.action === 'deploy-network').sshPassword, sshPassword);
  const persisted = await Promise.all((await readdir(join(x.directory, 'tasks'))).map(file => readFile(join(x.directory, 'tasks', file), 'utf8')));
  assert.doesNotMatch(persisted.join('') + JSON.stringify(view), /private-admin-password-test|private-ssh-password-test|adminPassword|sshPassword/);
});

test('local blocked checks stop before any SSH or installation and preserve actionable checks', async t => {
  const x = await fixture(t);
  x.inspectors.local = async () => { x.calls.push('local'); return { status: 'blocked', checks: [{ id: 'dns', status: 'blocked', message: 'UDP 53 已占用，请核对共享网络服务。' }] }; };
  await x.install.submit(x.body); await x.install.settled();
  assert.deepEqual(x.calls, ['local']);
  const view = await x.install.snapshot();
  assert.equal(view.status.phase, 'blocked'); assert.match(view.status.error, /UDP 53/);
  assert.equal(view.status.stages[0].checks[0].id, 'dns'); assert.equal(view.status.stages[1].status, 'pending');
});

test('eight character initial password passes admission, while seven is rejected before tasks', async t => {
  const x = await fixture(t);
  await assert.rejects(x.install.submit({ ...x.body, adminPassword: 'seven77' }), /8–128/);
  assert.equal((await x.state.tasks()).length, 0);
  await x.install.submit({ ...x.body, adminPassword: 'eight888' }); await x.install.settled();
  assert.equal((await x.install.snapshot()).status.phase, 'completed');
});

test('concurrent duplicates reuse the durable request and a new install cannot compete with an active one', async t => {
  const x = await fixture(t); let release;
  const gate = new Promise(resolve => { release = resolve; });
  x.inspectors.local = async () => { await gate; return { status: 'passed', checks: [] }; };
  try {
    const [first, second] = await Promise.all([x.install.submit(x.body), x.install.submit(x.body)]);
    assert.equal(first.taskId, second.taskId); assert.throws(() => x.install.assertIdle(), /正在执行/);
    await assert.rejects(x.install.submit({ ...x.body, requestId: 'different-install-request' }), /另一项安装/);
    await assert.rejects(x.install.submit({ ...x.body, adminAccount: 'someoneelse' }), /同一请求/);
  } finally { release(); await x.install.settled(); }
  assert.equal(x.calls.filter(call => call === 'prepare').length, 1);
});

test('explicit retry skips already prepared runtime and does not require or replay initial password', async t => {
  const x = await fixture(t); let first = true;
  x.hooks['deploy-network'] = () => { if (first) { first = false; throw new Error(sshPassword); } };
  await x.install.submit(x.body); await x.install.settled();
  assert.equal((await x.install.snapshot()).status.phase, 'blocked');
  await x.install.submit({ expectedRevision: 1, requestId: 'installation-retry-request', sshPassword }); await x.install.settled();
  assert.equal((await x.install.snapshot()).status.phase, 'completed');
  assert.equal(x.calls.filter(call => call === 'prepare').length, 1);
  assert.equal(x.calls.filter(call => call === 'deploy-network').length, 2);
});

test('restart marks interrupted workflow and duplicate request never replays operations', async t => {
  const x = await fixture(t);
  const task = await x.install.submit(x.body); await x.install.settled();
  const completed = await x.state.task(task.taskId);
  await x.state.writeTask({ ...completed, status: 'running', result: undefined });
  await x.state.initialize();
  const restarted = new InstallController(x.state, x.preflight, x.runtime);
  const before = [...x.calls];
  const duplicate = await restarted.submit({ ...x.body, adminPassword: '' }); await restarted.settled();
  assert.equal(duplicate.taskId, task.taskId); assert.equal(duplicate.status, 'interrupted');
  assert.deepEqual(x.calls, before); assert.equal((await restarted.snapshot()).status.phase, 'interrupted');
});

test('closing interrupts coordinator and never starts a later operation', async t => {
  const x = await fixture(t); let release, entered;
  const began = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  x.inspectors.local = async () => { entered(); await gate; return { status: 'passed', checks: [] }; };
  await x.install.submit(x.body); await began;
  x.install.beginClose();
  try {
    await x.install.settled();
    assert.equal((await x.install.snapshot()).status.phase, 'interrupted');
    assert.equal(x.calls.includes('prepare'), false); assert.equal(x.calls.includes('domestic'), false);
  } finally { release(); await x.runner.settled(); }
});

test('durable parent write failure prevents all child operations', async t => {
  const x = await fixture(t); const original = x.state.writeTask.bind(x.state);
  x.state.writeTask = async task => { if (task.kind === 'installation' && task.status === 'queued') throw new Error('disk full'); return original(task); };
  await assert.rejects(x.install.submit(x.body), /任务状态无法保存/);
  assert.deepEqual(x.calls, []); assert.equal(x.install.busy, false);
});

test('installed and healthy site is recognized without failing on its own bound ports', async t => {
  const x = await fixture(t); x.model.prepared = true; x.model.network = true; x.model.installed = true; x.model.ready = true;
  await x.install.submit({ expectedRevision: 1, requestId: randomUUID() }); await x.install.settled();
  assert.deepEqual(x.calls, []); assert.equal((await x.install.snapshot()).status.phase, 'completed');
});

test('reopening a completed deployment and starting again preserves all running services without credentials', async t => {
  const x = await fixture(t);
  await x.install.submit(x.body); await x.install.settled();
  const before = [...x.calls];
  await x.state.initialize();
  const reopened = new InstallController(x.state, x.preflight, x.runtime);
  assert.equal((await reopened.snapshot()).status.serviceReady, true);
  await reopened.submit({ expectedRevision: 1, requestId: 'installation-after-reopen' }); await reopened.settled();
  assert.deepEqual(x.calls, before);
  assert.equal((await reopened.snapshot()).status.phase, 'completed');
});

test('retry after network completion starts only the stopped service and reports readiness from actual runtime', async t => {
  const x = await fixture(t);
  await x.install.submit(x.body); await x.install.settled();
  x.model.ready = false;
  const before = x.calls.length;
  const reopened = new InstallController(x.state, x.preflight, x.runtime);
  const stale = await reopened.snapshot();
  assert.equal(stale.status.phase, 'completed'); assert.equal(stale.status.serviceReady, false);
  await reopened.submit({ expectedRevision: 1, requestId: 'installation-recover-service' }); await reopened.settled();
  assert.deepEqual(x.calls.slice(before), ['start']);
  assert.equal((await reopened.snapshot()).status.serviceReady, true);
});

test('a different saved configuration does not inherit the prior installation progress', async t => {
  const x = await fixture(t);
  await x.install.submit(x.body); await x.install.settled();
  await x.state.saveProfile({ ...profile, deploymentId: 'another-deployment' }, 1);
  const current = await x.install.snapshot();
  assert.equal(current.status.phase, 'idle'); assert.equal(current.status.profileMatches, false);
  assert.equal(current.status.taskId, null); assert.equal(current.status.serviceReady, false);
  assert.deepEqual(current.status.stages, []);
  assert.ok((await x.state.tasks()).some(task => task.kind === 'installation' && task.status === 'completed'));
});

async function saveDraft(state, draft) {
  const current = await state.setup();
  return state.saveSetup({ expectedRevision: current.revision, expectedProfileRevision: current.profileRevision,
    step: 1, view: 'setup', auth: current.auth, adminAccount: current.adminAccount, draft });
}

test('a persisted changed or incomplete draft hides completed steps and cannot submit the old saved installation after restart', async t => {
  const x = await fixture(t);
  const completed = await x.install.submit(x.body); await x.install.settled();
  const history = await x.state.task(completed.taskId), before = [...x.calls];
  for (const mutate of [value => { value.domestic.ssh.host = '203.0.113.28'; }, value => { value.internal.ports.dns = 15354; }, value => { value.domestic.ssh.host = ''; }]) {
    const draft = structuredClone(profile); mutate(draft); await saveDraft(x.state, draft);
    const reopenedState = new BootstrapState(x.directory); await reopenedState.initialize();
    const reopened = new InstallController(reopenedState, x.preflight, x.runtime);
    const current = await reopened.snapshot();
    assert.equal(current.status.phase, 'idle'); assert.equal(current.status.profileMatches, false);
    assert.equal(current.status.taskId, null); assert.equal(current.status.serviceReady, false); assert.deepEqual(current.status.stages, []);
    assert.equal(current.capabilities.start, false); assert.match(current.capabilities.reason, /重新查看配置/);
    await assert.rejects(reopened.submit(x.body), /当前向导配置尚未应用/);
    await assert.rejects(reopened.submit({ ...x.body, requestId: randomUUID() }), /当前向导配置尚未应用/);
    assert.deepEqual(x.calls, before); assert.deepEqual(await x.state.task(completed.taskId), history);
  }
  await saveDraft(x.state, null);
  assert.equal((await x.install.snapshot()).status.serviceReady, true);
  assert.equal((await x.install.submit(x.body)).taskId, completed.taskId);
  assert.deepEqual(x.calls, before);
});

test('equivalent normalized checkpoint profiles keep their valid installation evidence', async t => {
  const x = await fixture(t); await x.install.submit(x.body); await x.install.settled();
  const draft = structuredClone(profile); draft.internal.dataDir = draft.internal.dataDir.replaceAll('\\', '/');
  assert.equal(createPlan(draft).profileDigest, createPlan(profile).profileDigest);
  await saveDraft(x.state, draft);
  const current = await x.install.snapshot();
  assert.equal(current.status.phase, 'completed'); assert.equal(current.status.serviceReady, true);
  assert.equal(current.capabilities.start, true);
});

test('a matching historical task cannot claim a different prepared runtime is ready or allow installation', async t => {
  const x = await fixture(t); await x.install.submit(x.body); await x.install.settled();
  const snapshot = x.runtime.snapshot;
  x.runtime.snapshot = async () => { const runtime = await snapshot(); runtime.status.profileMatches = false; return runtime; };
  const current = await x.install.snapshot();
  assert.equal(current.status.serviceReady, false); assert.equal(current.capabilities.start, false);
  assert.match(current.capabilities.reason, /已保存配置与已准备服务不一致/);
  await assert.rejects(x.install.submit({ expectedRevision: 1, requestId: randomUUID() }), /不同配置/);
});
