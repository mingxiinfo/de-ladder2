import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../ui/app.js', import.meta.url), 'utf8');
function load(context, from, to) {
  const start = source.indexOf(from), end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start);
  runInNewContext(source.slice(start, end), context);
}
function fixture() {
  const elements = new Map(), timers = [], requests = [];
  const profile = { deploymentId: 'fixture', domestic: { ssh: { identityFile: '' } } };
  const context = {
    JSON, Promise, Boolean, Number, clearTimeout() {}, setTimeout(callback) { timers.push(callback); return timers.length; },
    $(id) {
      if (!elements.has(id)) elements.set(id, { value: id === '#ssh-auth' ? 'password' : 'admin', hidden: true, textContent: '',
        addEventListener(name, callback) { this[name] = callback; } });
      return elements.get(id);
    },
    state: { profile, revision: 1, setup: null, runtime: { status: {}, service: { status: {} } } },
    profileBase: profile, revision: 1, savedSignature: JSON.stringify(profile), setupStep: 1, step: 1, view: 'services',
    setupRevision: 43, setupSignature: '', setupQueue: Promise.resolve(), setupTimer: null, setupAttempt: null,
    setupSaving: false, setupConflict: false, setupFailed: false, restoring: false, initialized: true,
    submitting: false, connected: true, refreshing: null, elevating: false, credentialChoice: true,
    readProfile: () => profile, configurationLock: () => true, taskBusy: () => false, busy: () => false,
    update() {}, renderTasks() {}, updateDiagnosticActions() {}, showInstance() {}, setConnected() {},
    workflow: () => ({ phase: 'completed' }), readPending: () => null, setView() {}, fillProfile() {},
    hasRuntimeReference: () => true, elevationStatus: () => ({ available: true, elevated: false }),
    storage: { remove() {} }, notice() {}, showError(error) { throw error; },
    async api(path, method, body) { requests.push({ path, method, body }); return { ...body, revision: context.setupRevision + 1, profileRevision: 1 }; }
  };
  load(context, 'function isSaved()', 'function configurationLock()');
  load(context, 'function setupValues()', 'function renderView(');
  context.setupSignature = JSON.stringify({ ...context.setupValues(), view: 'setup' });
  const snapshot = (revision, values = context.setupValues()) => ({ revision, ...values });
  return { context, elements, timers, requests, snapshot };
}

test('saved runtime readiness stays independent of an unsaved settings draft', () => {
  const { context } = fixture();
  context.state.runtime = { status: { prepared: true, profileMatches: true }, service: { status: { ready: true } } };
  context.readProfile = () => ({ deploymentId: 'changed-draft' });
  assert.equal(context.isSaved(), false);
  assert.equal(context.prepared(), false);
  assert.equal(context.serviceReady(), true);
  context.state.runtime.status.profileMatches = false;
  assert.equal(context.serviceReady(), false);
});

test('editing the server IP cannot borrow completed installation stages from the saved deployment', () => {
  const { context } = fixture();
  context.state.profile.domestic.ssh.host = '203.0.113.10';
  context.savedSignature = JSON.stringify(context.state.profile);
  const completed = { profileMatches: true, phase: 'completed', stages: [{ status: 'completed' }] };
  context.state.installation = { status: completed };
  context.state.runtime = { status: { prepared: true, profileMatches: true }, service: { status: { ready: true } } };
  load(context, 'function workflow()', 'function taskBusy()');
  assert.equal(context.workflow(), completed);
  context.readProfile = () => ({ ...context.state.profile, domestic: { ssh: { host: '203.0.113.20' } } });
  assert.equal(context.workflow(), null);
  assert.equal(context.prepared(), false);
  assert.equal(context.serviceReady(), true, 'The saved deployment remains visible in overview');
  assert.equal(context.isSaved() && context.serviceReady(), false, 'The new draft has no connection completion shortcut');
  context.readProfile = () => context.state.profile;
  assert.equal(context.workflow(), completed, 'Reverting the draft recovers its exact deployment history');
  context.state.installation.status = { ...completed, profileMatches: false };
  assert.equal(context.workflow(), null, 'A saved new IP must also wait for matching backend evidence');
});

test('a packaged restart with a protected runtime reference cannot offer editing an existing deployment', () => {
  const { context } = fixture();
  context.state.instance = { kind: 'package' };
  context.state.runtime.status = { phase: 'unknown', inspectionCode: 'authorization-required', profileRevision: 1, deploymentId: 'fixture' };
  load(context, 'function configurationLock()', 'function hostUrl(');
  assert.match(context.configurationLock(), /部署身份.*迁移/);
  context.hasRuntimeReference = () => false;
  context.state.runtime.status = {};
  assert.equal(context.configurationLock(), '', 'A new installation package starts editable');
});

test('prepared configuration stays locked while a failed installation can accept a replacement SSH password', () => {
  const { context } = fixture();
  context.state.runtime.status = { phase: 'prepared', prepared: true, profileMatches: true };
  context.state.installation = { status: { phase: 'failed' } };
  load(context, 'function configurationLock()', 'function hostUrl(');
  assert.ok(context.configurationLock());
  assert.equal(context.canEditSshCredential(), true);
  context.state.installation.status.phase = 'running';
  assert.equal(context.canEditSshCredential(), false);
  context.state.installation.status.phase = 'failed';
  context.state.runtime.service.status.installed = true;
  assert.equal(context.canEditSshCredential(), false, 'An already installed service does not need installation credentials');
});

test('polling acknowledges a committed checkpoint after a lost response without replaying it', async () => {
  const { context, snapshot } = fixture(); let saved, writes = 0;
  context.api = async () => { writes++; saved = snapshot(44); throw Object.assign(new Error('response lost'), { name: 'TimeoutError' }); };
  await assert.rejects(context.flushSetup(), /response lost/);
  assert.equal(context.setupFailed, true);
  assert.match(context.$('#setup-save-detail').textContent, /页面位置/);
  assert.match(context.$('#setup-save-detail').textContent, /服务规则不受影响/);
  context.state.setup = saved; context.reconcileSetup(saved);
  assert.equal(context.setupRevision, 44); assert.equal(context.setupFailed, false);
  assert.equal(context.$('#setup-save-error').hidden, true);
  await context.flushSetup(); assert.equal(writes, 1);
});

test('a committed earlier checkpoint preserves newer edits and saves them with the reconciled revision', async () => {
  const { context, snapshot } = fixture(); let saved, calls = 0;
  context.api = async (_path, _method, body) => {
    calls++;
    if (calls === 1) { saved = snapshot(44); throw new Error('response lost'); }
    assert.equal(body.expectedRevision, 44); assert.equal(body.view, 'advanced');
    return snapshot(45, context.setupValues());
  };
  await assert.rejects(context.flushSetup(), /response lost/);
  context.view = 'advanced'; context.reconcileSetup(saved);
  assert.equal(context.view, 'advanced'); assert.equal(context.setupRevision, 44);
  await context.flushSetup(); assert.equal(calls, 2); assert.equal(context.setupRevision, 45);
});

test('real concurrent checkpoint changes keep local drafts and block overwrite', async () => {
  const { context, snapshot } = fixture();
  context.configurationLock = () => false;
  const draft = { deploymentId: 'local-edit' }; context.readProfile = () => draft;
  const remote = snapshot(44, { ...context.setupValues(), adminAccount: 'other-editor' });
  context.reconcileSetup(remote);
  assert.equal(context.setupConflict, true); assert.equal(context.readProfile(), draft);
  assert.equal(context.$('#retry-setup-save').hidden, true);
  await assert.rejects(context.flushSetup(), /其他窗口/);
  context.reconcileSetup(snapshot(45, { ...context.setupValues(), profileRevision: 2 }));
  assert.equal(context.setupRevision, 43);
});

test('a busy 409 does not become a permanent competing-editor conflict', async () => {
  const { context, snapshot } = fixture();
  const original = JSON.parse(context.setupSignature);
  context.api = async () => { throw Object.assign(new Error('task busy'), { status: 409 }); };
  await assert.rejects(context.flushSetup(), /task busy/);
  assert.equal(context.setupConflict, true);
  context.reconcileSetup(snapshot(43, original));
  assert.equal(context.setupConflict, false); assert.equal(context.setupFailed, true);
  assert.equal(context.$('#retry-setup-save').hidden, false);
});

test('an acknowledgement read before the pending request fails is not replaced by a false save error', async () => {
  const { context, snapshot } = fixture();
  context.api = async () => { context.reconcileSetup(snapshot(44)); throw new Error('late transport failure'); };
  await context.flushSetup();
  assert.equal(context.setupRevision, 44); assert.equal(context.setupFailed, false);
});

test('authorization drains the checkpoint first and suppresses autosave while waiting for UAC', async () => {
  const { context, timers, snapshot } = fixture(); const order = []; let elevated = false;
  context.elevationStatus = () => ({ available: true, elevated });
  context.elevationPrompt = () => 'authorization fixture';
  context.refresh = async () => { order.push('refresh'); };
  context.api = async path => {
    order.push(path);
    if (path === '/api/setup') return snapshot(44);
    const before = timers.length; context.view = 'advanced'; context.scheduleSetup();
    assert.equal(timers.length, before); assert.equal(context.elevating, true); elevated = true;
  };
  load(context, 'async function ensureElevation(', 'async function saveSshCredential()');
  await context.ensureElevation({ purpose: 'inspection' });
  assert.deepEqual(order, ['/api/setup', '/api/elevation', 'refresh']);
  assert.equal(context.elevating, false); assert.equal(timers.length, 1);
});

test('configuration draft failure wording remains distinct from navigation persistence', async () => {
  const { context } = fixture();
  context.configurationLock = () => false; context.readProfile = () => ({ deploymentId: 'unsaved' });
  context.api = async () => { throw new Error('offline'); };
  await assert.rejects(context.flushSetup(), /offline/);
  assert.match(context.$('#setup-save-detail').textContent, /配置草稿尚未保存/);
});

test('completed installation authorizes only inspection, never asks for install credentials or submits installation', async () => {
  const { context, requests } = fixture(); let authorized = 0;
  context.state.runtime.status.inspectionCode = 'authorization-required';
  context.ensureElevation = async options => { assert.equal(options.purpose, 'inspection'); authorized++; };
  context.validate = () => { throw new Error('must not ask for installation credentials'); };
  context.readProfile = () => ({ deploymentId: 'unsaved-edit' });
  load(context, "$('#install-button').addEventListener('click'", "$('#edit-button').addEventListener");
  await context.$('#install-button').click();
  assert.equal(authorized, 1); assert.deepEqual(requests, []);
  context.state.runtime.status.inspectionCode = 'ownership-mismatch'; let refreshed = 0;
  context.refresh = async () => { refreshed++; };
  await context.$('#install-button').click();
  assert.equal(authorized, 1); assert.equal(refreshed, 1); assert.deepEqual(requests, []);
});

test('confirmed stopped installation starts the existing runtime without rerunning installation', async () => {
  const { context, requests } = fixture(); let starts = 0;
  context.state.runtime.service.status = { installed: true, state: 'Stopped', ready: false };
  context.$('#runtime-start').click = () => { starts++; };
  load(context, "$('#install-button').addEventListener('click'", "$('#edit-button').addEventListener");
  await context.$('#install-button').click(); assert.equal(starts, 1); assert.deepEqual(requests, []);
});

test('ownership inspection errors stay visible as text and never offer authorization as a repair', () => {
  const { context } = fixture();
  context.state.runtime.status = { phase: 'unknown', inspectionCode: 'ownership-mismatch', error: '已有配置归属不匹配 <fixture>' };
  Object.assign(context, { runtime: context.state.runtime, ready: false, phase: 'completed', current: null, install: {},
    locked: false, inspectionRequired: context.runtimeInspectionRequired(), serviceStopped: false, phaseNames: {} });
  const statements = source.split('\n').filter(line => ["$('#install-status').textContent =", "$('#install-button').textContent =", 'const error = install?.error', "$('#install-error').textContent ="].some(prefix => line.trim().startsWith(prefix))).join('\n');
  runInNewContext(statements, context);
  assert.equal(context.$('#install-status').textContent, '安装已完成，状态待核对');
  assert.equal(context.$('#install-button').textContent, '刷新状态');
  assert.equal(context.$('#install-error').textContent, '已有配置归属不匹配 <fixture>');
  assert.equal(context.$('#install-error').hidden, false);
});
