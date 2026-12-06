import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { createDemoService } from '../../launcher-runtime/src/demo-service.mjs';
import { validateServiceRules } from '../../launcher-runtime/src/service-rules.mjs';
import { writeServiceJson } from '../../launcher-runtime/src/service-state.mjs';
import { createDemoPublication } from '../src/demo-publication.mjs';

const example = JSON.parse(await readFile(new URL('../examples/windows-internal.example.json', import.meta.url), 'utf8'));
const clone = value => structuredClone(value);
const business = { id: 'business', name: 'QP Tunnel Demo', protocol: 'http', upstream: { host: '127.0.0.1', port: 3001, scheme: 'http' }, internalPort: 13001, domesticPort: 3001, access: 'public', enabled: true };
const receipt = url => fetch(url, { headers: { Connection: 'close' } }).then(response => response.json());
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'qp-demo-publication-')), profile = clone(example), demo = createDemoService();
  t.after(async () => { await demo.stop(); await rm(directory, { recursive: true, force: true }); });
  const model = { revision: 1, appliedRevision: 1, services: [clone(business)], appliedServices: [clone(business)], task: null,
    readState: { source: 'live' }, capabilities: { autoInternalPort: true }, ports: { publicHost: 'demo.example.test' } };
  const tasks = new Map(), outcomes = [], writes = [];
  const runtime = {
    async services() { return clone(model); },
    async saveServices(input) {
      if (runtime.beforeSave) await runtime.beforeSave(input);
      const previous = tasks.get(input.requestId);
      if (previous) {
        if (previous.error?.code === 'SERVICE_REMOTE_UNCONFIRMED') { previous.status = 'queued'; previous.outcome = outcomes.shift() ?? 'success'; }
        return { taskId: previous.id, revision: previous.revision };
      }
      if (input.expectedRevision !== model.revision) throw Object.assign(new Error('Concurrent service change'), { code: 'SERVICE_REVISION_CONFLICT' });
      const services = validateServiceRules(profile, input.services.map((rule, index) => ({ ...rule, internalPort: rule.internalPort ?? 46000 + index })));
      const task = { id: input.requestId, revision: ++model.revision, services, status: 'queued', outcome: outcomes.shift() ?? 'success' };
      tasks.set(task.id, task); writes.push(clone(input)); model.services = clone(services); model.task = task;
      return { taskId: task.id, revision: task.revision };
    },
    async serviceTask(id) {
      const task = tasks.get(id);
      if (!task) throw Object.assign(new Error('Task not found'), { code: 'SERVICE_TASK_NOT_FOUND', status: 404 });
      if (runtime.beforeTask) await runtime.beforeTask(task);
      if (task.status === 'queued') {
        if (task.outcome === 'success') { task.status = 'completed'; task.error = null; model.appliedServices = clone(task.services); model.appliedRevision = task.revision; }
        else { task.status = 'failed'; task.error = { code: task.outcome === 'unknown' ? 'SERVICE_REMOTE_UNCONFIRMED' : 'SERVICE_REMOTE_REJECTED', message: '公网配置失败' }; }
      }
      return clone(task);
    }
  };
  const create = (dependencies = {}) => createDemoPublication({ demo, runtime, directory, getProfile: async () => ({ profile }), dependencies: { delay: async () => {}, ...dependencies } });
  const publication = await create();
  const publish = async (changes = {}) => {
    const state = publication.status();
    return publication.publish({ expectedRevision: model.revision, service: { ...state.publication.service, ...changes } });
  };
  return { directory, demo, publication, create, publish, model, runtime, outcomes, writes, profile };
}

test('local start remembers its port and rule ID without adopting a same-name business mapping', async t => {
  const f = await fixture(t), first = await f.publication.startLocal();
  assert.equal(first.publication.state, 'local'); assert.equal(first.publication.busy, false); assert.equal(f.writes.length, 0);
  assert.notEqual(first.publication.serviceId, business.id); assert.equal(first.publication.expectedRevision, 1);
  await f.publication.stop();
  const restored = await f.create(), next = await restored.startLocal();
  assert.equal(next.port, first.port); assert.equal(next.publication.serviceId, first.publication.serviceId);
  assert.deepEqual(f.model.services, [business]);
});

test('explicit publication uses live revision, applies only its owned rule and returns confirmed mapping evidence', async t => {
  const f = await fixture(t); await f.publication.startLocal();
  const result = await f.publish();
  assert.equal(result.publication.state, 'published'); assert.equal(result.publication.busy, false);
  assert.equal(result.publication.publicUrl, `https://demo.example.test:${result.port}/`);
  assert.equal(result.publication.applied.upstreamPort, result.port); assert.equal(result.publication.applied.revision, 2);
  assert.deepEqual(f.model.services.find(rule => rule.id === business.id), business);
  await f.publish(); assert.equal(f.model.services.length, 2); assert.equal(f.model.services.filter(rule => rule.id === result.publication.serviceId).length, 1);
});

test('publish can change the business port, keeping the old listener alive until the mapping confirms', async t => {
  const f = await fixture(t), first = await f.publication.startLocal();
  const available = createDemoService(), availableState = await available.start(); await available.stop();
  f.runtime.beforeTask = async task => {
    const next = task.services.find(rule => rule.id !== business.id);
    assert.equal((await receipt(first.healthUrl)).instanceId, first.instanceId);
    const candidate = await receipt(`http://127.0.0.1:${next.upstream.port}/healthz`);
    assert.equal(candidate.listening.port, availableState.port); assert.notEqual(candidate.instanceId, first.instanceId);
    assert.equal(f.publication.status().port, first.port); assert.equal(f.publication.status().publication.busy, true);
  };
  const result = await f.publish({ upstream: { host: '127.0.0.1', port: availableState.port, scheme: 'http' } });
  assert.equal(result.port, availableState.port); await assert.rejects(fetch(first.url));
  assert.equal((await receipt(result.healthUrl)).instanceId, result.instanceId);
});

test('bound restart retains its public/internal ports and keeps unrelated rules intact', async t => {
  const f = await fixture(t); await f.publication.startLocal(); const first = await f.publish();
  const before = clone(f.model.services.find(rule => rule.id === first.publication.serviceId));
  const result = await f.publication.restart({ port: 0 }), after = f.model.services.find(rule => rule.id === first.publication.serviceId);
  assert.notEqual(result.port, first.port); assert.equal(after.domesticPort, before.domesticPort); assert.equal(after.internalPort, before.internalPort);
  assert.equal(after.upstream.port, result.port); assert.deepEqual(f.model.services.find(rule => rule.id === business.id), business);
  await assert.rejects(fetch(first.url));
});

test('confirmed apply failure restores its desired rule and closes only the candidate listener', async t => {
  const f = await fixture(t); await f.publication.startLocal(); const first = await f.publish(), before = clone(f.model.services);
  f.outcomes.push('fail', 'success');
  let candidatePort;
  f.runtime.beforeTask = async task => { candidatePort ??= task.services.find(rule => rule.id !== business.id).upstream.port; };
  await assert.rejects(f.publication.restart({ port: 0 }), { code: 'DEMO_APPLY_FAILED' });
  assert.equal(f.publication.status().instanceId, first.instanceId); assert.equal((await receipt(first.healthUrl)).instanceId, first.instanceId);
  await assert.rejects(fetch(`http://127.0.0.1:${candidatePort}/`));
  assert.deepEqual(f.model.services, before); assert.deepEqual(f.model.appliedServices, before);
  assert.equal(f.publication.status().publication.pending, false); assert.equal(f.writes.length, 3);
});

test('unconfirmed apply keeps both listeners and resumes the same request before a later operation', async t => {
  const f = await fixture(t); await f.publication.startLocal(); const first = await f.publish();
  f.outcomes.push('unknown');
  await assert.rejects(f.publication.restart({ port: 0 }), { code: 'DEMO_RESULT_UNCONFIRMED' });
  const pending = f.publication.status(), nextUrl = `http://127.0.0.1:${pending.publication.pendingPort}/healthz`;
  assert.equal(pending.publication.state, 'unknown'); assert.equal(pending.publication.publicUrl, null);
  assert.equal((await receipt(first.healthUrl)).instanceId, first.instanceId); assert.equal((await receipt(nextUrl)).ok, true);
  const count = f.writes.length;
  const result = await f.publication.startLocal();
  assert.equal(result.port, pending.publication.pendingPort); assert.equal(f.writes.length, count);
  assert.equal(result.publication.pending, false); await assert.rejects(fetch(first.url));
});

test('stopping removes only its mapping before closing the Demo, and failure keeps the Demo running', async t => {
  const f = await fixture(t); await f.publication.startLocal(); const first = await f.publish();
  f.outcomes.push('fail', 'success');
  await assert.rejects(f.publication.stop(), { code: 'DEMO_APPLY_FAILED' });
  assert.equal((await receipt(first.healthUrl)).instanceId, first.instanceId); assert.equal(f.model.services.length, 2);
  const result = await f.publication.stop(); assert.equal(result.running, false); assert.deepEqual(f.model.services, [business]);
  await assert.rejects(fetch(first.url));
  const restarted = await f.publication.startLocal(); assert.equal(restarted.port, first.port); assert.equal(restarted.publication.serviceId, first.publication.serviceId);
});

test('stale editor revisions, read-only snapshots and unrelated unapplied changes never publish', async t => {
  const f = await fixture(t); const first = await f.publication.startLocal();
  await assert.rejects(f.publication.publish({ expectedRevision: 0, service: first.publication.service }), { code: 'DEMO_REVISION_CONFLICT' });
  for (const source of ['cache', 'local-record', 'unavailable', undefined]) {
    f.model.readState = { source };
    await assert.rejects(f.publish(), { code: 'DEMO_AUTHORIZATION_REQUIRED' });
  }
  f.model.readState = { source: 'live' }; f.model.capabilities.readOnly = true;
  await assert.rejects(f.publish(), { code: 'DEMO_AUTHORIZATION_REQUIRED' });
  f.model.capabilities.readOnly = false; f.model.services[0].name = 'Unapplied business draft';
  await assert.rejects(f.publish(), { code: 'DEMO_SERVICES_UNAPPLIED' });
  assert.equal(f.writes.length, 0); assert.equal(f.demo.status().instanceId, first.instanceId);
});

test('CAS races do not overwrite business edits or leave a replacement Demo listener alive', async t => {
  const f = await fixture(t); await f.publication.startLocal(); const first = await f.publish();
  let candidatePort;
  f.runtime.beforeSave = async input => {
    candidatePort = input.services.find(rule => rule.id !== business.id).upstream.port;
    f.model.revision++; f.model.services[0].name = 'Concurrent business edit';
  };
  await assert.rejects(f.publication.restart({ port: 0 }), { code: 'SERVICE_REVISION_CONFLICT' });
  assert.equal(f.publication.status().publication.pending, false); assert.equal(f.demo.status().instanceId, first.instanceId);
  await assert.rejects(fetch(`http://127.0.0.1:${candidatePort}/`));
  assert.equal(f.model.services[0].name, 'Concurrent business edit'); assert.equal(f.writes.length, 1);
});

test('externally changed Demo rules and foreign IDs are never silently adopted', async t => {
  const f = await fixture(t); await f.publication.startLocal();
  await assert.rejects(f.publish({ id: business.id }), { code: 'DEMO_RULE_INVALID' });
  const first = await f.publish(), id = first.publication.serviceId;
  for (const rules of [f.model.services, f.model.appliedServices]) rules.find(rule => rule.id === id).upstream.port = 9090;
  await assert.rejects(f.publication.restart({ port: 0 }), { code: 'DEMO_RULE_CHANGED' });
  assert.equal(f.writes.length, 1); assert.equal(f.demo.status().instanceId, first.instanceId);
});

test('occupied candidate ports and corrupt local records cannot overwrite running services', async t => {
  const f = await fixture(t); await f.publication.startLocal(); const first = await f.publish();
  const occupied = createServer(); await new Promise(resolve => occupied.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => occupied.close(resolve)));
  await assert.rejects(f.publication.restart({ port: occupied.address().port }), { code: 'DEMO_PORT_IN_USE' });
  assert.equal(f.writes.length, 1); assert.equal(f.demo.status().instanceId, first.instanceId);
  const file = join(f.directory, 'demo-publication.json'); await writeFile(file, '{invalid');
  const broken = await f.create(); assert.equal(broken.status().publication.error.code, 'DEMO_RECORD_INVALID');
  await assert.rejects(broken.startLocal(), { code: 'DEMO_RECORD_INVALID' }); assert.equal(await readFile(file, 'utf8'), '{invalid');
});

test('an unconfirmed old request cannot replay its full list after another service writer progresses', async t => {
  const f = await fixture(t); await f.publication.startLocal(); const first = await f.publish();
  f.outcomes.push('unknown'); await assert.rejects(f.publication.restart({ port: 0 }));
  const pending = f.publication.status(), writes = f.writes.length;
  f.model.revision++; f.model.task = { id: 'another-service-request', revision: f.model.revision, status: 'completed' };
  for (const rules of [f.model.services, f.model.appliedServices]) rules.find(rule => rule.id === business.id).name = 'New business setting';
  await assert.rejects(f.publication.startLocal(), { code: 'DEMO_RESULT_UNCONFIRMED' });
  assert.equal(f.writes.length, writes); assert.equal(f.model.services[0].name, 'New business setting');
  assert.equal((await receipt(first.healthUrl)).instanceId, first.instanceId);
  assert.equal((await receipt(`http://127.0.0.1:${pending.publication.pendingPort}/healthz`)).ok, true);
});

test('an atomic replay rejection retains both listeners because the original request was already admitted', async t => {
  const f = await fixture(t); await f.publication.startLocal(); const first = await f.publish();
  f.outcomes.push('unknown'); await assert.rejects(f.publication.restart({ port: 0 }));
  const pending = f.publication.status();
  f.runtime.beforeSave = async () => { throw Object.assign(new Error('Stale request'), { code: 'SERVICE_REVISION_CONFLICT' }); };
  await assert.rejects(f.publication.startLocal(), { code: 'SERVICE_REVISION_CONFLICT' });
  assert.equal(f.publication.status().publication.pending, true);
  assert.equal((await receipt(first.healthUrl)).instanceId, first.instanceId);
  assert.equal((await receipt(`http://127.0.0.1:${pending.publication.pendingPort}/healthz`)).ok, true);
});

test('restart restores persisted pending ownership and never reuses the discarded process instance', async t => {
  const f = await fixture(t); await f.publication.startLocal(); const first = await f.publish();
  f.outcomes.push('unknown'); await assert.rejects(f.publication.restart({ port: 0 }));
  const pending = f.publication.status(), id = pending.publication.serviceId, writes = f.writes.length;
  await f.demo.stop(); // Simulate process loss without a successful remote cleanup.
  const restored = await f.create(); assert.equal(restored.status().running, false); assert.equal(restored.status().publication.pending, true);
  const result = await restored.startLocal();
  assert.equal(result.port, pending.publication.pendingPort); assert.equal(result.publication.serviceId, id);
  assert.notEqual(result.instanceId, first.instanceId); assert.equal(f.writes.length, writes);
  assert.equal(result.publication.state, 'published'); await assert.rejects(fetch(first.url));
});

test('an absent request after transport loss is rejected if the recorded baseline has changed', async t => {
  const f = await fixture(t), first = await f.publication.startLocal();
  f.runtime.beforeSave = async () => { throw new Error('Connection lost'); };
  await assert.rejects(f.publish()); assert.equal(f.publication.status().publication.pending, true);
  f.runtime.beforeSave = null; f.model.revision++;
  for (const rules of [f.model.services, f.model.appliedServices]) rules[0].name = 'New business setting';
  await assert.rejects(f.publication.startLocal(), { code: 'DEMO_REVISION_CONFLICT' });
  assert.equal(f.writes.length, 0); assert.equal(f.publication.status().publication.pending, false);
  assert.equal((await receipt(first.healthUrl)).instanceId, first.instanceId);
});

test('journal write failure rolls back an unsubmitted candidate and leaves the active rule untouched', async t => {
  const f = await fixture(t); await f.publication.startLocal(); const first = await f.publish();
  let candidatePort;
  const restored = await f.create({ write: async (_file, value) => { candidatePort = value.pending.candidatePort; throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' }); } });
  await assert.rejects(restored.restart({ port: 0 }), { code: 'ENOSPC' });
  assert.equal(f.writes.length, 1); assert.equal((await receipt(first.healthUrl)).instanceId, first.instanceId);
  await assert.rejects(fetch(`http://127.0.0.1:${candidatePort}/`));
});

test('closing an untouched restored controller does not require new permission or remote writes', async t => {
  const f = await fixture(t); await f.publication.startLocal(); await f.publish(); await f.demo.stop();
  const restored = await f.create();
  f.runtime.services = async () => { throw new Error('Must not request authorization just to exit'); };
  await restored.close(); assert.equal(f.writes.length, 1);
  await assert.rejects(restored.startLocal(), { code: 'DEMO_CLOSED' });
});

test('a failed final journal write keeps both listeners and later confirms the applied task without republishing', async t => {
  const f = await fixture(t); await f.publication.startLocal(); const first = await f.publish();
  let failFinal = true;
  const restored = await f.create({ write: async (file, value) => {
    if (failFinal && value.pending === null) { failFinal = false; throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' }); }
    await writeServiceJson(file, value);
  } });
  await assert.rejects(restored.restart({ port: 0 }), { code: 'ENOSPC' });
  const state = restored.status(), writes = f.writes.length;
  assert.equal(state.publication.pending, true); assert.equal(state.publication.state, 'unknown');
  assert.equal((await receipt(first.healthUrl)).instanceId, first.instanceId);
  assert.equal((await receipt(`http://127.0.0.1:${state.publication.pendingPort}/healthz`)).ok, true);
  const result = await restored.startLocal();
  assert.equal(result.port, state.publication.pendingPort); assert.equal(result.publication.state, 'published');
  assert.equal(f.writes.length, writes); await assert.rejects(fetch(first.url));
});

test('a staged port rejected by service policy is closed before any journal or mapping change', async t => {
  const f = await fixture(t); await f.publication.startLocal(); const first = await f.publish();
  const available = createDemoService(), reserved = await available.start(); await available.stop();
  f.profile.internal.ports.api = reserved.port;
  await assert.rejects(f.publication.restart({ port: reserved.port }), { code: 'SERVICE_RULE_INVALID' });
  assert.equal(f.writes.length, 1); assert.equal(f.publication.status().publication.pending, false);
  assert.equal((await receipt(first.healthUrl)).instanceId, first.instanceId); await assert.rejects(fetch(reserved.url));
});

for (const succeeds of [true, false]) test(`an occupied remembered port can be explicitly replaced without touching its new owner (${succeeds ? 'applied' : 'rolled back'})`, async t => {
  const f = await fixture(t); await f.publication.startLocal(); const first = await f.publish(); await f.demo.stop();
  const occupied = createServer(); await new Promise(resolve => occupied.listen(first.port, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => occupied.close(resolve)));
  const restored = await f.create(); await assert.rejects(restored.startLocal(), { code: 'DEMO_PORT_IN_USE' });
  const available = createDemoService(), next = await available.start(); await available.stop();
  const service = { ...restored.status().publication.service, upstream: { host: '127.0.0.1', port: next.port, scheme: 'http' } };
  if (!succeeds) f.outcomes.push('fail', 'success');
  const operation = restored.publish({ expectedRevision: f.model.revision, service });
  if (succeeds) {
    const result = await operation; assert.equal(result.port, next.port); assert.equal(result.publication.state, 'published');
    assert.equal((await receipt(result.healthUrl)).instanceId, result.instanceId);
  } else {
    await assert.rejects(operation, error => error.code === 'DEMO_APPLY_FAILED' && error.message.includes('本机 Demo 尚未启动'));
    assert.equal(f.demo.status().running, false); await assert.rejects(fetch(next.url));
  }
  assert.equal(occupied.listening, true); assert.equal(occupied.address().port, first.port);
});
