import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { validateService } from '../../launcher-runtime/ui/services/services.js';

const source = await readFile(new URL('../ui/app.js', import.meta.url), 'utf8');
function fixture() {
  const elements = new Map(), calls = [], edits = [];
  let mounts = 0;
  const rule = { id: 'demo-owned', name: 'QP Tunnel Demo', protocol: 'http', upstream: { host: '127.0.0.1', port: 31001, scheme: 'http' }, internalPort: null, domesticPort: 31001, access: 'public', enabled: true };
  const snapshot = { revision: 3, appliedRevision: 3, services: [], appliedServices: [], readState: { source: 'cache', readOnly: true, message: '已保存的服务' }, capabilities: { readOnly: true, autoInternalPort: true } };
  const model = { state: { snapshot, dirty: false, uncertain: false }, active: () => false };
  const context = { JSON, Promise, Boolean, Number, Error, validateService,
    state: { profile: { deploymentId: 'fixture' }, demo: { running: true, port: 31001, publication: { serviceId: rule.id, service: rule } } },
    localServices: null, localServicesLoading: false, localServicesOpening: null, localServicesProfile: null,
    view: 'overview', features: { update() {} }, update() {}, setView(value) { context.view = value; }, localServicesRequest() {},
    $(id) { if (!elements.has(id)) elements.set(id, { hidden: false, textContent: '' }); return elements.get(id); },
    async ensureElevation() { calls.push('authorize'); snapshot.readState = { source: 'live', readOnly: false }; snapshot.capabilities.readOnly = false; },
    async api(path, method, body) { calls.push({ path, method, body: structuredClone(body) }); return { ...context.state.demo, publication: { ...context.state.demo.publication, state: 'published' } }; },
    mountServices(_root, options) {
      mounts++;
      const ready = Promise.resolve().then(() => options.onChange(model.state));
      return { ready, controller: model, async refresh() { calls.push('refresh'); options.onChange(model.state); }, edit(service) { edits.push(structuredClone(service)); return true; } };
    } };
  for (const [from, to] of [['async function configureDemoService(', 'function field('], ['function openLocalServices(', 'async function loadAdminAccount(']]) {
    const start = source.indexOf(from), end = source.indexOf(to, start); assert.ok(start >= 0 && end > start);
    runInNewContext(source.slice(start, end), context);
  }
  return { context, calls, edits, snapshot, model, elements, mounts: () => mounts };
}

test('automatic service entry coalesces reads and renders saved rows without requesting authorization', async () => {
  const x = fixture();
  await Promise.all([x.context.openLocalServices(), x.context.openLocalServices()]);
  assert.equal(x.mounts(), 1); assert.deepEqual(x.calls, []);
  assert.equal(x.elements.get('#local-services-access').hidden, false);
  assert.equal(x.elements.get('#local-services-status').textContent, '已保存的服务');
  await x.context.openLocalServices({ authorize: true });
  assert.equal(x.mounts(), 1); assert.deepEqual(x.calls, ['authorize', 'refresh']);
  assert.equal(x.elements.get('#local-services-access').hidden, true);
});

test('cancelled authorization keeps the saved service view and stops Demo publication', async () => {
  const x = fixture(); await x.context.openLocalServices(); const view = x.context.localServices;
  x.context.ensureElevation = async () => { throw new Error('用户取消了权限窗口'); };
  await assert.rejects(x.context.publishDemoService(x.context.state.demo), /取消/);
  assert.equal(x.context.localServices, view); assert.deepEqual(x.calls, []); assert.deepEqual(x.edits, []);
  assert.equal(x.context.localServicesLoading, false); assert.equal(x.context.localServicesOpening, null);
});

test('one-click Demo publication uses the owned ID and never replaces a similarly named service', async () => {
  const x = fixture(); const business = { ...x.context.state.demo.publication.service, id: 'business', internalPort: 18089, domesticPort: 31002 };
  x.snapshot.services = [business]; x.snapshot.appliedServices = [business];
  await x.context.publishDemoService(x.context.state.demo);
  const writes = x.calls.filter(item => typeof item === 'object');
  assert.equal(writes.length, 1); assert.equal(writes[0].path, '/api/demo/publish');
  assert.equal(writes[0].body.service.id, 'demo-owned'); assert.equal(writes[0].body.expectedRevision, 3);
  assert.equal(x.snapshot.services[0], business); assert.deepEqual(x.edits, []);
});

test('port conflicts open settings, but revision conflicts never ask the user to change ports', async () => {
  const x = fixture();
  x.context.api = async () => { throw Object.assign(new Error('服务配置版本已变化'), { code: 'DEMO_REVISION_CONFLICT' }); };
  await assert.rejects(x.context.publishDemoService(x.context.state.demo), /版本/); assert.deepEqual(x.edits, []);
  x.context.api = async () => { throw Object.assign(new Error('公网端口已被占用'), { code: 'SERVICE_PORT_CONFLICT' }); };
  await assert.rejects(x.context.publishDemoService(x.context.state.demo), /占用/);
  assert.equal(x.edits.length, 1); assert.equal(x.edits[0].id, 'demo-owned'); assert.equal(x.context.view, 'services');
});
