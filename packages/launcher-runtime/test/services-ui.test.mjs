import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServicesController, createBrowserTransport, mountServices, newService, validateService, serviceState, serviceEndpoint, publicPortPlan } from '../ui/services/services.js';

const service = (changes = {}) => ({ ...newService('workspace'), name: '项目工作台', internalPort: 18080, domesticPort: 18080, ...changes });
const snapshot = (changes = {}) => ({ revision: 0, appliedRevision: 0, services: [], appliedServices: [], task: null,
  capabilities: { protocols: ['http', 'tcp', 'udp'] }, ports: { internalAddress: '10.203.0.2', publicHost: 'example.test' }, ...changes });
const clone = value => JSON.parse(JSON.stringify(value));

test('new service defaults to H2I, local upstream and a matching Domestic business port; conflicts follow actual listeners', () => {
  const fresh = newService(); assert.equal(fresh.access, 'h2i'); assert.equal(fresh.upstream.host, '127.0.0.1'); assert.equal(fresh.domesticPort, fresh.upstream.port);
  const item = service();
  assert.deepEqual(validateService(item), []);
  assert.ok(validateService({ ...item, upstream: { host: '192.168.1.8', port: 80, scheme: 'http' } }).some(text => text.includes('目标地址')));
  assert.ok(validateService({ ...item, internalPort: 0 }).length);
  const other = service({ id: 'other', internalPort: item.internalPort + 1 });
  assert.deepEqual(validateService(item, [other]), [], 'H2I does not publish a Domestic listener');
  assert.ok(validateService({ ...item, access: 'public' }, [{ ...other, access: 'public' }]).some(text => text.includes('Domestic')));
  assert.deepEqual(validateService(item, [{ ...item, id: 'udp', protocol: 'udp' }]), [], 'TCP and UDP numbers can coincide');
});

test('HTTP links use HTTPS, scope selects the actual listener, and untrusted host cannot create a URL', () => {
  const ports = snapshot().ports;
  assert.equal(serviceEndpoint(service(), ports), 'https://10.203.0.2:18080/');
  assert.equal(serviceEndpoint(service(), {...ports,internalHost:'launcher.lab.internal'}), 'https://launcher.lab.internal:18080/');
  assert.equal(serviceEndpoint(service({ access: 'public', domesticPort: 9443 }), ports), 'https://example.test:9443/');
  assert.equal(serviceEndpoint(service({ protocol: 'tcp' }), ports), '10.203.0.2:18080');
  assert.equal(serviceEndpoint(service({ access: 'public' }), { ...ports, publicHost: 'javascript:alert(1)' }), '');
});

test('public port suggestions respect transport, applied mappings and system reservations without changing input', () => {
  const rule = service({ access: 'public', domesticPort: 3001 }), original = clone(rule);
  const other = service({ id: 'other', access: 'public', domesticPort: 3001, name: '已有网站' });
  const plan = publicPortPlan(rule, [other], { appliedServices: [{ ...other, domesticPort: 3002 }], reserved: { domestic: { tcp: [3003], udp: [] } } });
  assert.match(plan.message, /TCP 3001.*已有网站/); assert.equal(plan.suggested, 3004);
  assert.deepEqual(rule, original);
  assert.equal(publicPortPlan(rule, [{ ...other, protocol: 'udp' }]).suggested, null);
  assert.equal(publicPortPlan(rule, [{ ...other, enabled: false }]).suggested, null);
  assert.equal(publicPortPlan(rule, [rule], { appliedServices: [rule] }).suggested, null);
  assert.equal(publicPortPlan({ ...rule, access: 'h2i' }, [other]).message, '');
  assert.equal(publicPortPlan({ ...rule, enabled: false }, [other]).message, '');
  assert.equal(publicPortPlan({ ...rule, domesticPort: 65535 }, [{ ...other, domesticPort: 65535 }]).suggested, 1024);
  assert.match(publicPortPlan({ ...rule, domesticPort: 443 }, [], { reserved: { domestic: { tcp: [443] } } }).message, /保留/);
  assert.ok(validateService({ ...rule, domesticPort: 443 }, [], { reserved: { domestic: { tcp: [443] } } }).some(message => /公网端口.*保留/.test(message)));
});

test('port conflicts are visible before submission and the suggested port is chosen explicitly', async t => {
  const dom = domFixture(), writes = [];
  const other = service({ id: 'other', name: '已有网站', access: 'public', domesticPort: 8080 });
  const current = snapshot({ services: [other], appliedServices: [other], capabilities: { protocols: ['http', 'tcp', 'udp'], autoInternalPort: true }, ports: { publicHost: 'example.test', reserved: { domestic: { tcp: [8081] } } } });
  const ui = mountServices(dom.root, { session: { authenticated: true, canManage: true }, pollInterval: 60000,
    request: async (_path, options) => { if (options.method === 'GET') return clone(current); writes.push(options.body); return { taskId: 'new-public', revision: 1 }; } });
  t.after(() => ui.destroy()); await ui.ready; await dom.root.emit('click', dom.action('add'));
  assert.equal(dom.role('domestic-port-field').hidden, true);
  dom.field('name').value = '新网站'; dom.field('access').value = 'public'; await dom.field('access').emit('change');
  assert.equal(dom.role('domestic-port-field').hidden, false); assert.equal(dom.role('port-conflict').hidden, false);
  assert.match(dom.role('port-conflict-message').textContent, /8080.*已有网站/);
  assert.equal(Number(dom.field('domesticPort').value), 8080); assert.equal(dom.action('suggest-public-port').textContent, '使用 8082');
  await dom.role('editor').emit('submit'); assert.equal(writes.length, 0); assert.match(dom.role('form-error').textContent, /Domestic.*使用/);
  await dom.root.emit('click', dom.action('suggest-public-port'));
  assert.equal(Number(dom.field('domesticPort').value), 8082); assert.equal(dom.role('port-conflict').hidden, true); assert.equal(writes.length, 0);
  dom.field('upstreamPort').value = '3001'; await dom.field('upstreamPort').emit('input');
  assert.equal(Number(dom.field('domesticPort').value), 8082);
  await dom.role('editor').emit('submit'); assert.equal(writes.length, 1);
  assert.equal(writes[0].services.find(item => item.name === '新网站').domesticPort, 8082);
});

test('add, edit, disable and delete use one revisioned config with distinct idempotency keys', async () => {
  let current = snapshot(), serial = 0; const writes = [];
  const request = async (path, options) => {
    if (options.method === 'GET') return clone(current);
    assert.equal(path, '/admin-api/native/services'); assert.equal(options.body.expectedRevision, current.revision);
    writes.push(clone(options.body)); current = snapshot({ revision: current.revision + 1, appliedRevision: current.revision + 1, services: clone(options.body.services), appliedServices: clone(options.body.services) });
    return { taskId: `task-${serial}`, revision: current.revision };
  };
  const model = createServicesController({ request, makeRequestId: () => `request-${++serial}` }); await model.load();
  for (const services of [[service()], [service({ name: '更新名称' })], [service({ enabled: false })], []]) {
    assert.equal(model.setServices(services), true); assert.equal(await model.save(), true);
    assert.equal(model.state.snapshot.task.status, 'pending', '202 is not applied'); await model.load();
  }
  assert.deepEqual(writes.map(item => item.expectedRevision), [0, 1, 2, 3]); assert.equal(new Set(writes.map(item => item.requestId)).size, 4);
  assert.equal(writes[0].services[0].id, writes[2].services[0].id); assert.equal(writes[2].services[0].enabled, false); assert.deepEqual(writes[3].services, []);
});

test('remembered services render after restart but cannot supply online evidence or authorize writes', async () => {
  const item = service(), requests = [];
  const remembered = snapshot({ revision: 5, appliedRevision: 5, services: [item], appliedServices: [item],
    gateway: { phase: 'ready' }, capabilities: { readOnly: true }, readState: { source: 'cache', readOnly: true, checkedAt: '2026-12-04T12:00:00Z' } });
  const model = createServicesController({ request: async (_path, options) => { requests.push(options.method); return clone(remembered); } });
  await model.load();
  assert.equal(model.state.draft[0].name, item.name);
  assert.deepEqual(serviceState(item, model.state.snapshot, model.state.draft), { kind: 'pending', label: '状态待核对' });
  assert.equal(model.setServices([]), false); assert.equal(await model.save(), false);
  await model.poll(); assert.deepEqual(requests, ['GET']);
});

test('losing access invalidates green memory state even when disk history is older, preserving newer drafts', async () => {
  const item = service();
  let current = snapshot({ revision: 5, appliedRevision: 5, services: [item], appliedServices: [item], gateway: { phase: 'ready' }, readState: { source: 'live', readOnly: false } });
  const model = createServicesController({ request: async () => clone(current) });
  await model.load(); model.setServices([service({ name: '尚未提交的编辑' })]);
  current = snapshot({ revision: 3, readState: { source: 'cache', readOnly: true } });
  await model.load();
  assert.equal(model.state.snapshot.revision, 5); assert.equal(model.state.draft[0].name, '尚未提交的编辑');
  assert.equal(serviceState(item, model.state.snapshot, model.state.draft).label, '状态待核对');
  assert.equal(await model.save(), false);
  current = snapshot({ revision: 5, appliedRevision: 5, services: [item], appliedServices: [item], readState: { source: 'live', readOnly: false } });
  await model.load(); assert.equal(model.state.dirty, true); assert.equal(model.setServices([item]), true);
});

test('conflicting save and refresh preserve the draft until explicit discard', async () => {
  let current = snapshot();
  const model = createServicesController({ request: async (_path, options) => {
    if (options.method === 'PUT') throw Object.assign(new Error('配置已更新'), { status: 409 });
    return clone(current);
  }, makeRequestId: () => 'request-1' });
  await model.load(); model.setServices([service()]); assert.equal(await model.save(), false);
  current = snapshot({ revision: 2, services: [service({ name: '其他窗口' })] }); await model.load();
  assert.equal(model.state.conflict, true); assert.equal(model.state.draft[0].name, '项目工作台'); assert.equal(await model.save(), false);
  await model.load({ discardDraft: true }); assert.equal(model.state.conflict, false); assert.equal(model.state.draft[0].name, '其他窗口');
});

test('lost submission response retains exact request and disables new edits, including after refresh', async () => {
  const writes = []; let fail = true;
  const model = createServicesController({ request: async (_path, options) => {
    if (options.method === 'GET') return snapshot();
    writes.push(clone(options.body)); if (fail) throw new TypeError('网络连接中断');
    return { taskId: 'accepted', revision: 1 };
  }, makeRequestId: () => 'stable-request' });
  await model.load(); model.setServices([service()]); await model.save(); assert.equal(model.state.uncertain, true);
  await model.load(); assert.equal(model.state.uncertain, true); assert.equal(model.setServices([]), false);
  fail = false; assert.equal(await model.save(), true); assert.deepEqual(writes[0], writes[1]); assert.equal(model.state.uncertain, false);
});

test('lost response for reapplying saved config is not silently cleared by an unchanged GET', async () => {
  const current = snapshot({ revision: 1, services: [service()], task: { taskId: 'old', status: 'failed' } });
  const model = createServicesController({ request: async (_path, options) => { if (options.method === 'GET') return clone(current); throw new Error('lost'); }, makeRequestId: () => 'retry' });
  await model.load(); assert.equal(model.state.dirty, false); await model.save(); await model.load(); assert.equal(model.state.uncertain, true);
  current.task = { id: 'retry', status: 'running' }; await model.load(); assert.equal(model.state.uncertain, false); assert.equal(model.active(), true);
});

test('reload resumes real task polling and only appliedServices establishes applied status', async () => {
  const item = service(); let current = snapshot({ revision: 1, services: [item], task: { taskId: 'persisted', status: 'running', events: [] } }); const calls = [];
  const model = createServicesController({ request: async path => {
    calls.push(path); if (path.endsWith('/tasks/persisted')) { current = snapshot({ revision: 1, appliedRevision: 1, services: [item], appliedServices: [item], task: { taskId: 'persisted', status: 'completed' } }); return current.task; }
    return clone(current);
  } });
  await model.load(); assert.equal(model.active(), true); assert.equal(serviceState(item, model.state.snapshot, model.state.draft).label, '待应用');
  assert.equal(model.setServices([]), false); await model.poll(); assert.ok(calls.includes('/admin-api/native/services/tasks/persisted'));
  assert.equal(serviceState(item, model.state.snapshot, model.state.draft).label, '已应用');
  assert.equal(serviceState(item, snapshot({ services: [item], task: { status: 'completed' } }), [item]).label, '待应用', 'task completion alone never implies applied');
});

test('idle service page completes a pending HTTP capability check using reads only', async () => {
  let reads = 0;
  const model = createServicesController({ request: async (_path, options) => {
    assert.equal(options.method, 'GET'); reads++;
    return snapshot({ capabilities: { protocols: ['http'], publicHttp: reads > 1, publicHttpStatus: reads > 1 ? 'confirmed' : 'checking' } });
  } });
  await model.load(); assert.equal(model.state.snapshot.capabilities.publicHttp, false);
  await model.poll(); assert.equal(model.state.snapshot.capabilities.publicHttp, true); assert.equal(reads, 2);
  await model.poll(); assert.equal(reads, 2); model.dispose();
});

test('a delayed capability read cannot erase a newly accepted service and its task', async () => {
  let reads = 0, completeRead;
  const model = createServicesController({ makeRequestId: () => 'request-new', request: async (_path, options) => {
    if (options.method === 'PUT') return { taskId: 'request-new', revision: 1 };
    if (++reads === 1) return snapshot();
    return new Promise(resolve => { completeRead = resolve; });
  } });
  await model.load();
  const staleRead = model.load({ quiet: true });
  model.setServices([service()]); assert.equal(await model.save(), true);
  completeRead(snapshot()); await staleRead;
  assert.equal(model.state.snapshot.revision, 1); assert.equal(model.state.snapshot.task.taskId, 'request-new');
  assert.equal(model.state.draft[0].id, 'workspace'); assert.equal(model.state.dirty, false);
});

test('a read during a pending write cannot consume the request before its PUT response', async () => {
  let reads = 0, completeRead, completeWrite;
  const model = createServicesController({ makeRequestId: () => 'request-new', request: async (_path, options) => {
    if (options.method === 'PUT') return new Promise(resolve => { completeWrite = resolve; });
    if (++reads === 1) return snapshot();
    return new Promise(resolve => { completeRead = resolve; });
  } });
  await model.load(); const read = model.load({ quiet: true });
  model.setServices([service()]); const write = model.save();
  completeRead(snapshot({ revision: 1, services: [service()], task: { id: 'request-new', status: 'running' } })); await read;
  completeWrite({ taskId: 'request-new', revision: 1 });
  assert.equal(await write, true); assert.equal(model.state.uncertain, false); assert.equal(model.state.error, '');
  assert.equal(model.state.draft[0].id, 'workspace');
});

test('losing the console connection keeps rows but invalidates live status and edits until a successful read', async () => {
  const rule = service(); let disconnected = false;
  const model = createServicesController({ request: async (_path, options) => {
    assert.equal(options.method, 'GET');
    if (disconnected) throw new Error('connection lost');
    return snapshot({ revision: 2, appliedRevision: 2, services: [rule], appliedServices: [rule], gateway: { phase: 'ready' } });
  } });
  await model.load(); assert.equal(serviceState(rule, model.state.snapshot, model.state.draft).label, '已应用');
  disconnected = true; await model.load();
  assert.deepEqual(model.state.draft, [rule]);
  assert.equal(serviceState(rule, model.state.snapshot, model.state.draft).label, '状态待核对');
  assert.equal(model.setServices([]), false); assert.equal(await model.save(), false);
  disconnected = false; await model.load();
  assert.equal(serviceState(rule, model.state.snapshot, model.state.draft).label, '已应用');
  assert.equal(model.setServices([]), true);
});

test('an old task response cannot replace a newer task loaded by refresh', async () => {
  let current = snapshot({ revision: 1, task: { taskId: 'old-task', status: 'running' } }), completePoll;
  const model = createServicesController({ request: async path => path.includes('/tasks/')
    ? new Promise(resolve => { completePoll = resolve; }) : clone(current) });
  await model.load(); const polling = model.poll();
  current = snapshot({ revision: 2, services: [service()], task: { taskId: 'new-task', status: 'running' } });
  await model.load(); completePoll({ taskId: 'old-task', status: 'running' }); await polling;
  assert.equal(model.state.snapshot.revision, 2); assert.equal(model.state.snapshot.task.taskId, 'new-task');
  assert.equal(model.state.snapshot.task.status, 'running');
});

test('failed and deleted mappings retain their actual applied configuration', () => {
  const item = service(), changed = service({ internalPort: 19000 });
  const current = snapshot({ revision: 2, appliedRevision: 1, services: [changed], appliedServices: [item], task: { status: 'failed' } });
  assert.equal(serviceState(changed, current, [changed]).label, '应用失败');
  assert.equal(serviceState(item, { ...current, services: [] }, []).label, '移除失败');
  assert.equal(serviceState(item, snapshot({ services: [item], appliedServices: [item] }), []).label, '待提交移除');
  assert.equal(serviceState(item, snapshot({ services: [item], appliedServices: [item], gateway: { phase: 'unavailable' } }), [item]).label, '网关未就绪');
});

test('public transport uses same-origin session and CSRF on reads and writes without storing credentials', async () => {
  const requests = []; const transport = createBrowserTransport({ fetch: async (path, options) => {
    requests.push({ path, options }); return { ok: true, status: 200, json: async () => path === '/auth/admin/session' ? { authenticated: true, canManage: true, csrf: 'memory-only' } : {} };
  } });
  await assert.rejects(transport.request('/admin-api/native/services'), { status: 401 });
  await transport.session(); await transport.request('/admin-api/native/services'); await transport.request('/admin-api/native/services', { method: 'PUT', body: { requestId: 'id' } });
  assert.equal(requests.length, 3);
  for (const { options } of requests) { assert.equal(options.credentials, 'same-origin'); assert.equal(options.redirect, 'error'); assert.equal(options.cache, 'no-store'); }
  for (const { options } of requests.slice(1)) { assert.equal(options.headers['x-mx-admin-csrf'], 'memory-only'); assert.equal(options.headers.Authorization, undefined); }
  assert.equal(requests[2].options.body, '{"requestId":"id"}');
});

// A minimal DOM fixture exercises the actual mount/event handlers without adding
// a browser runtime dependency. Server strings are only ever rendered as text.
function domFixture() {
  const selectors = new Map(), all = [];
  class Element {
    constructor(tag = 'div') { this.tagName = tag; this.children = []; this.dataset = {}; this.handlers = new Map(); this.value = ''; this.checked = false; this.hidden = false; this.disabled = false; this.options = []; this.ownerDocument = doc; all.push(this); }
    set textContent(value) { this.text = String(value); this.children = []; }
    get textContent() { return (this.text ?? '') + this.children.map(item => item.textContent).join(''); }
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.text = ''; this.children = items; }
    setAttribute(name, value) { this[name] = value; }
    addEventListener(name, callback) { const list = this.handlers.get(name) ?? []; list.push(callback); this.handlers.set(name, list); }
    removeEventListener(name, callback) { this.handlers.set(name, (this.handlers.get(name) ?? []).filter(item => item !== callback)); }
    async emit(name, target = this) { for (const callback of this.handlers.get(name) ?? []) await callback({ target, preventDefault() {} }); }
    closest() { return this.dataset.action ? this : null; }
    contains(target) { return all.includes(target); }
    focus() { this.focused = true; }
    showModal() { this.open = true; }
    close() { this.open = false; }
    querySelector(selector) { return selectors.get(selector); }
    querySelectorAll(selector) {
      if (selector === 'input,select') return all.filter(item => ['input', 'select'].includes(item.tagName));
      return all.filter(item => selector === '[data-action="discard"]' && item.dataset.action === 'discard');
    }
    set innerHTML(html) {
      for (const match of html.matchAll(/<(\w+)\b([^>]*)>/g)) {
        const [, tag, attrs] = match; const element = new Element(tag);
        for (const attribute of ['data-role', 'data-action', 'name']) {
          const value = attrs.match(new RegExp(`${attribute}="([^"]+)"`))?.[1]; if (!value) continue;
          selectors.set(`[${attribute}="${value}"]`, element);
          if (attribute === 'data-action') element.dataset.action = value;
          if (attribute === 'name' && value === 'protocol') element.options = ['http', 'tcp', 'udp'].map(value => ({ value, disabled: false }));
        }
      }
    }
  }
  const doc = { createElement: tag => new Element(tag) };
  const root = new Element('main');
  return { root, role: name => root.querySelector(`[data-role="${name}"]`), field: name => root.querySelector(`[name="${name}"]`), action: name => root.querySelector(`[data-action="${name}"]`) };
}

test('mounted form links Domestic to the business port until overridden and submits the exact schema', async t => {
  const dom = domFixture(), writes = [];
  const ui = mountServices(dom.root, { session: { authenticated: true, canManage: true }, makeRequestId: () => 'new-id', pollInterval: 60000,
    request: async (_path, options) => { if (options.method === 'GET') return snapshot(); writes.push(options.body); return { taskId: 'task-1', revision: 1 }; } });
  t.after(() => ui.destroy()); await ui.ready; await dom.root.emit('click', dom.action('add'));
  assert.equal(dom.field('access').value, 'h2i'); assert.equal(dom.role('public-note').hidden, true);
  dom.field('name').value = '工作台'; dom.field('upstreamPort').value = '18081'; await dom.field('upstreamPort').emit('input'); assert.equal(dom.field('domesticPort').value, '18081');
  dom.field('domesticPort').value = '18444'; await dom.field('domesticPort').emit('input'); dom.field('upstreamPort').value = '18082'; await dom.field('upstreamPort').emit('input'); assert.equal(dom.field('domesticPort').value, '18444');
  dom.field('internalPort').value = '18082'; await dom.field('internalPort').emit('input'); assert.equal(dom.field('domesticPort').value, '18444');
  dom.field('access').value = 'public'; await dom.field('access').emit('change'); assert.equal(dom.role('public-note').hidden, false);
  assert.match(dom.role('public-note').textContent, /云安全组和 Domestic 主机防火墙中放行 TCP 18444 入站/);
  assert.doesNotMatch(dom.role('public-note').textContent, /18082/);
  await dom.role('editor').emit('submit'); assert.equal(writes.length, 1); assert.equal(writes[0].services[0].internalPort, 18082); assert.equal(writes[0].services[0].domesticPort, 18444);
  assert.equal(writes[0].services[0].upstream.host, '127.0.0.1'); assert.equal(dom.role('editor').hidden, true); assert.match(dom.role('list').textContent, /待应用/); assert.doesNotMatch(dom.role('list').textContent, /已应用/);
});

test('refreshing a newer revision preserves an open editor but blocks overwriting other-window changes', async t => {
  const dom = domFixture(), writes = [];
  let current = snapshot({ revision: 1, appliedRevision: 1, services: [service()], appliedServices: [service()] });
  const ui = mountServices(dom.root, { session: { authenticated: true, canManage: true }, pollInterval: 60000,
    request: async (_path, options) => { if (options.method === 'GET') return clone(current); writes.push(options.body); return { taskId: 'unexpected', revision: 3 }; } });
  t.after(() => ui.destroy()); await ui.ready;
  assert.equal(ui.edit(service()), true); dom.field('name').value = '本页未提交名称';
  const external = service({ domesticPort: 24000, name: '其他窗口' });
  current = snapshot({ revision: 2, appliedRevision: 2, services: [external], appliedServices: [external] });
  await ui.refresh();
  assert.equal(dom.field('name').value, '本页未提交名称'); assert.equal(dom.role('editor').hidden, false);
  assert.equal(dom.role('form-save').disabled, true); assert.equal(dom.role('form-error').hidden, false);
  assert.match(dom.role('form-error').textContent, /配置.*更新.*输入.*保留/);
  await dom.role('editor').emit('submit'); assert.equal(writes.length, 0);
  await dom.root.emit('click', dom.action('cancel'));
  assert.equal(ui.edit(external), true); assert.equal(dom.role('form-save').disabled, false);
  assert.equal(Number(dom.field('domesticPort').value), 24000);
});

test('Demo edits and stop use the owned publication lifecycle without submitting an ordinary service list', async t => {
  const dom = domFixture(), saves = [], stops = [];
  const owned = service({ id: 'demo-owned', name: 'QP Tunnel Demo' });
  let current = snapshot({ revision: 4, appliedRevision: 4, services: [owned], appliedServices: [owned] });
  const ui = mountServices(dom.root, { session: { authenticated: true, canManage: true }, pollInterval: 60000,
    request: async (_path, options) => { assert.equal(options.method, 'GET'); return clone(current); },
    isManagedService: item => item.id === owned.id,
    saveService: async (item, value) => { saves.push([clone(item), value.revision]); current = snapshot({ revision: 5, appliedRevision: 5, services: [item], appliedServices: [item] }); },
    stopService: async item => { stops.push(item.id); current = snapshot({ revision: 6, appliedRevision: 6 }); } });
  t.after(() => ui.destroy()); await ui.ready;
  const actions = () => dom.role('list').children[0].children[2].children;
  assert.deepEqual(actions().map(item => item.textContent), ['端口设置', '停止 Demo']);
  await actions()[0].emit('click');
  assert.equal(dom.role('editor-dialog').open, true);
  for (const name of ['protocol', 'upstreamHost', 'scheme', 'enabled']) assert.equal(dom.field(name).disabled, true);
  assert.equal(dom.field('upstreamPort').disabled, false);
  dom.field('upstreamPort').value = '31234';
  await dom.role('editor').emit('submit');
  assert.equal(saves.length, 1); assert.equal(saves[0][0].upstream.port, 31234); assert.equal(saves[0][1], 4);
  assert.equal(dom.role('editor-dialog').open, false);
  await actions()[1].emit('click');
  assert.deepEqual(stops, ['demo-owned']); assert.equal(ui.controller.state.snapshot.services.length, 0);
});

test('failed Demo lifecycle edit preserves input and displays the failure without claiming application', async t => {
  const dom = domFixture(), owned = service({ id: 'demo-owned' });
  const ui = mountServices(dom.root, { session: { authenticated: true, canManage: true }, pollInterval: 60000,
    request: async () => snapshot({ services: [owned], appliedServices: [owned] }),
    isManagedService: item => item.id === owned.id,
    saveService: async () => { throw new Error('Demo 端口已被占用'); } });
  t.after(() => ui.destroy()); await ui.ready; ui.edit(owned);
  dom.field('upstreamPort').value = '31234'; await dom.role('editor').emit('submit');
  assert.equal(dom.role('editor-dialog').open, true); assert.equal(dom.field('upstreamPort').value, '31234');
  assert.match(dom.role('form-error').textContent, /端口已被占用/);
  assert.equal(ui.controller.state.snapshot.appliedServices[0].upstream.port, owned.upstream.port);
  assert.equal(ui.controller.state.saving, false);
});

test('a read-detected draft conflict displays its explanation even without an HTTP error', async t => {
  const dom = domFixture(); let current = snapshot();
  const ui = mountServices(dom.root, { session: { authenticated: true, canManage: true }, pollInterval: 60000, request: async () => clone(current) });
  t.after(() => ui.destroy()); await ui.ready; ui.controller.setServices([service({ name: '本页草稿' })]);
  current = snapshot({ revision: 1, services: [service({ name: '其他窗口' })] }); await ui.refresh();
  assert.equal(ui.controller.state.conflict, true); assert.equal(dom.role('error').hidden, false);
  assert.match(dom.role('error-message').textContent, /其他窗口更新.*草稿已保留/);
  assert.equal(dom.role('conflict-actions').hidden, false);
});

test('public firewall reminder follows the edited Domestic port and transport without using the upstream port', async t => {
  const dom = domFixture();
  const ui = mountServices(dom.root, { session: { authenticated: true, canManage: true }, pollInterval: 60000,
    request: async () => snapshot({ capabilities: { protocols: ['http', 'tcp', 'udp'], publicHttp: true, autoInternalPort: true } }) });
  t.after(() => ui.destroy()); await ui.ready; await dom.root.emit('click', dom.action('add'));
  dom.field('upstreamPort').value = '3001'; await dom.field('upstreamPort').emit('input');
  dom.field('access').value = 'public'; await dom.field('access').emit('change');
  assert.match(dom.role('public-note').textContent, /放行 TCP 3001 入站/);
  assert.match(dom.role('public-note').textContent, /同一端口支持 HTTP 和 HTTPS（含 WebSocket）/);
  assert.match(dom.role('public-note').textContent, /业务自身.*登录与权限控制；网关不会代替业务登录/);
  dom.field('domesticPort').value = '23001'; await dom.field('domesticPort').emit('input');
  dom.field('upstreamPort').value = '3002'; await dom.field('upstreamPort').emit('input');
  assert.match(dom.role('public-note').textContent, /云安全组和 Domestic 主机防火墙中放行 TCP 23001 入站/);
  assert.doesNotMatch(dom.role('public-note').textContent, /\b3002\b/);
  dom.field('protocol').value = 'udp'; await dom.field('protocol').emit('change');
  assert.match(dom.role('public-note').textContent, /放行 UDP 23001 入站/);
  assert.doesNotMatch(dom.role('public-note').textContent, /TCP|HTTPS/);
  dom.field('domesticPort').value = ''; await dom.field('domesticPort').emit('input');
  assert.match(dom.role('public-note').textContent, /请先填写有效的 Domestic 公网端口.*对应 UDP 入站端口/);
  assert.doesNotMatch(dom.role('public-note').textContent, /23001|3002|NaN|放行 UDP 0/);
  dom.field('domesticPort').value = '24001'; await dom.field('domesticPort').emit('input');
  dom.field('protocol').value = 'tcp'; await dom.field('protocol').emit('change');
  assert.match(dom.role('public-note').textContent, /放行 TCP 24001 入站/);
  dom.field('access').value = 'h2i'; await dom.field('access').emit('change');
  assert.equal(dom.role('public-note').hidden, true);
});

test('same-port advice is nonblocking, preserves the existing business and keeps Domestic override semantics', async t => {
  const dom = domFixture(), writes = [];
  const ui = mountServices(dom.root, { session: { authenticated: true, canManage: true }, pollInterval: 60000,
    request: async (_path, options) => {
      if (options.method === 'GET') return snapshot();
      writes.push(clone(options.body)); throw Object.assign(new Error('Internal 端口 3001 无法监听'), { status: 422 });
    } });
  t.after(() => ui.destroy()); await ui.ready; await dom.root.emit('click', dom.action('add'));
  dom.field('name').value = '已有业务'; dom.field('upstreamPort').value = '3001'; await dom.field('upstreamPort').emit('input');
  assert.equal(Number(dom.field('internalPort').value), 18080); assert.equal(Number(dom.field('domesticPort').value), 3001);
  dom.field('internalPort').value = '3001'; await dom.field('internalPort').emit('input');
  assert.equal(dom.role('port-note').hidden, false); assert.equal(dom.role('form-save').disabled, false);
  assert.equal(dom.field('upstreamHost').value, '127.0.0.1'); assert.equal(dom.field('domesticPort').value, '3001');
  await dom.role('editor').emit('submit');
  assert.equal(writes.length, 1, 'same-port advice must not reject a valid loopback-only binding');
  assert.equal(dom.role('editor').hidden, false); assert.equal(dom.field('upstreamPort').value, '3001');
  assert.equal(dom.field('internalPort').value, '3001'); assert.match(dom.role('error-message').textContent, /3001/);
  dom.field('internalPort').value = '13001'; await dom.field('internalPort').emit('input');
  assert.equal(dom.role('port-note').hidden, true); assert.equal(dom.field('domesticPort').value, '3001');
  dom.field('domesticPort').value = '3001'; await dom.field('domesticPort').emit('input');
  dom.field('internalPort').value = '13002'; await dom.field('internalPort').emit('input');
  assert.equal(dom.field('domesticPort').value, '3001'); assert.equal(dom.field('upstreamPort').value, '3001');
  dom.field('access').value = 'public'; await dom.field('access').emit('change');
  assert.match(dom.role('public-note').textContent, /HTTPS.*本机业务使用 HTTP/);
  assert.match(dom.role('public-note').textContent, /HTTP 支持需更新网关组件并核对公网状态/);
  dom.field('protocol').value = 'tcp'; await dom.field('protocol').emit('change');
  assert.doesNotMatch(dom.role('public-note').textContent, /HTTPS/);
});

test('asynchronous apply failure shows its safe reason immediately while retaining desired inputs and actual applied ports', async t => {
  const dom = domFixture(), applied = service(); let current = snapshot({ revision: 1, appliedRevision: 1, services: [applied], appliedServices: [applied] });
  const reason = 'Internal 端口 3001 无法监听 <img src=x onerror=alert(1)>';
  const ui = mountServices(dom.root, { session: { authenticated: true, canManage: true }, pollInterval: 60000,
    request: async (path, options) => {
      if (options.method === 'PUT') {
        current = snapshot({ revision: 2, appliedRevision: 1, services: clone(options.body.services), appliedServices: [applied], task: { taskId: 'new-task', status: 'running' } });
        return { taskId: 'new-task', revision: 2 };
      }
      if (path.endsWith('/tasks/new-task')) { current.task = { taskId: 'new-task', status: 'failed', error: { code: 'SERVICE_PORT_CONFLICT', message: reason } }; return clone(current.task); }
      return clone(current);
    } });
  t.after(() => ui.destroy()); await ui.ready;
  const edit = () => dom.role('list').children[0].children[2].children.find(item => item.textContent === '编辑');
  await edit().emit('click'); dom.field('upstreamPort').value = '3001'; dom.field('internalPort').value = '3001'; await dom.field('internalPort').emit('input');
  await dom.role('editor').emit('submit'); assert.equal(dom.role('task-failure').hidden, true);
  await ui.controller.poll();
  assert.equal(dom.role('task-failure').hidden, false); assert.equal(dom.role('task-failure-message').textContent, reason);
  assert.equal(dom.role('task-failure-message').children.length, 0, 'server error text must not create DOM elements');
  assert.equal(dom.role('activity').open, true); assert.match(dom.role('revision').textContent, /已保存版本 2 · 已应用版本 1/);
  assert.equal(ui.controller.state.draft[0].internalPort, 3001); assert.equal(ui.controller.state.snapshot.appliedServices[0].internalPort, 18080);
  assert.match(dom.role('list').textContent, /应用失败/); assert.match(dom.role('list').textContent, /当前生效.*18080/);
  await edit().emit('click'); assert.equal(Number(dom.field('internalPort').value), 3001); assert.equal(Number(dom.field('upstreamPort').value), 3001);
});

test('each failed task expands execution records once and respects later manual collapse', async t => {
  const dom = domFixture(); let current = snapshot({ task: { taskId: 'first-failure', status: 'failed', error: { message: '端口被占用' } } });
  const ui = mountServices(dom.root, { session: { authenticated: true, canManage: true }, pollInterval: 60000, request: async () => clone(current) });
  t.after(() => ui.destroy()); await ui.ready; assert.equal(dom.role('activity').open, true);
  dom.role('activity').open = false; await ui.controller.load(); assert.equal(dom.role('activity').open, false);
  current.task.error.message = '同一任务的补充诊断'; await ui.controller.load(); assert.equal(dom.role('activity').open, false);
  assert.equal(dom.role('task-failure-message').textContent, '同一任务的补充诊断');
  current.task = { taskId: 'second-failure', status: 'failed', error: '新的端口错误' }; await ui.controller.load();
  assert.equal(dom.role('activity').open, true); assert.equal(dom.role('task-failure-message').textContent, '新的端口错误');
  current.task = { taskId: 'success', status: 'completed' }; await ui.controller.load(); assert.equal(dom.role('task-failure').hidden, true);
});

test('new automatic service uses null only when advertised and never requires changing the existing business port', () => {
  const automatic = { ...newService('auto', { autoInternalPort: true }), name: '自动服务' };
  assert.equal(automatic.internalPort, null); assert.equal(automatic.domesticPort, automatic.upstream.port);
  assert.equal(automatic.protocol, 'http'); assert.equal(automatic.upstream.host, '127.0.0.1');
  assert.deepEqual(validateService(automatic, [], { autoInternalPort: true }), []);
  assert.ok(validateService(automatic).some(message => message.includes('Internal')));
  assert.equal(newService('manual').internalPort, 18080);
});

test('simple auto form resolves once, reopens assigned ports without saving, and reallocates only on explicit request', async t => {
  const dom = domFixture(), writes = [], auto = { protocols: ['http', 'tcp', 'udp'], autoInternalPort: true };
  let current = snapshot({ capabilities: auto });
  const ui = mountServices(dom.root, { session: { authenticated: true, canManage: true }, pollInterval: 60000, makeRequestId: () => `auto-${writes.length}`,
    request: async (_path, options) => {
      if (options.method === 'GET') return clone(current);
      writes.push(clone(options.body));
      const resolved = options.body.services.map(item => ({ ...item, internalPort: item.internalPort === null ? 32000 + writes.length : item.internalPort }));
      current = snapshot({ capabilities: auto, revision: writes.length, appliedRevision: writes.length, services: resolved, appliedServices: resolved, task: { taskId: `task-${writes.length}`, status: 'completed' } });
      return { taskId: `task-${writes.length}`, revision: writes.length };
    } });
  t.after(() => ui.destroy()); await ui.ready; await dom.root.emit('click', dom.action('add'));
  assert.equal(dom.role('advanced').open, false); assert.equal(dom.role('auto-port-upgrade').hidden, true);
  assert.equal(dom.field('internalPort').value, ''); assert.equal(dom.field('internalPort').required, false);
  dom.field('name').value = '已有业务'; dom.field('upstreamPort').value = '3001'; await dom.field('upstreamPort').emit('input');
  dom.field('access').value = 'public'; await dom.field('access').emit('change');
  assert.equal(dom.field('domesticPort').value, '3001'); assert.match(dom.role('route-preview').textContent, /公网 https:\/\/example\.test:3001\/ → 本机业务 127\.0\.0\.1:3001/);
  assert.doesNotMatch(dom.role('route-preview').textContent, /Internal|null|32001/);
  await dom.role('editor').emit('submit'); assert.equal(writes[0].services[0].internalPort, null); assert.equal(writes[0].services[0].upstream.port, 3001);
  await ui.controller.load(); assert.equal(ui.controller.state.draft[0].internalPort, 32001);
  const edit = () => dom.role('list').children[0].children[2].children.find(item => item.textContent === '编辑');
  await edit().emit('click'); assert.equal(Number(dom.field('internalPort').value), 32001); assert.match(dom.role('auto-port-status').textContent, /保留已分配/);
  await ui.controller.load(); await dom.root.emit('click', dom.action('cancel')); await edit().emit('click'); assert.equal(writes.length, 1);
  dom.field('upstreamPort').value = '3002'; await dom.field('upstreamPort').emit('input');
  assert.equal(Number(dom.field('internalPort').value), 32001); assert.equal(dom.field('domesticPort').value, '3002');
  dom.field('domesticPort').value = '3002'; await dom.field('domesticPort').emit('input');
  dom.field('upstreamPort').value = '3003'; await dom.field('upstreamPort').emit('input'); assert.equal(dom.field('domesticPort').value, '3002');
  await dom.root.emit('click', dom.action('auto-internal')); assert.equal(dom.field('internalPort').value, ''); assert.equal(writes.length, 1);
  await dom.role('editor').emit('submit'); assert.equal(writes.length, 2); assert.equal(writes[1].services[0].internalPort, null);
  assert.equal(writes[1].services[0].domesticPort, 3002); assert.equal(writes[1].services[0].upstream.port, 3003);
});

test('older runtime keeps manual maintenance available and refuses null before any PUT', async t => {
  const dom = domFixture(), writes = [];
  const ui = mountServices(dom.root, { session: { authenticated: true, canManage: true }, pollInterval: 60000,
    request: async (_path, options) => { if (options.method === 'GET') return snapshot(); writes.push(clone(options.body)); return { taskId: 'manual', revision: 1 }; } });
  t.after(() => ui.destroy()); await ui.ready; await dom.root.emit('click', dom.action('add'));
  assert.equal(dom.role('auto-port-upgrade').hidden, false); assert.equal(dom.role('advanced').open, true); assert.equal(dom.action('auto-internal').disabled, true);
  dom.field('name').value = '手动维护'; dom.field('internalPort').value = '13001'; await dom.field('internalPort').emit('input');
  dom.field('upstreamPort').value = '3001'; await dom.field('upstreamPort').emit('input');
  await dom.role('editor').emit('submit'); assert.equal(writes[0].services[0].internalPort, 13001); assert.equal(writes[0].services[0].domesticPort, 3001);
  const rejectedWrites = [], model = createServicesController({ request: async (_path, options) => { if (options.method === 'GET') return snapshot(); rejectedWrites.push(options.body); } });
  await model.load(); model.setServices([{ ...newService('unsupported-auto', { autoInternalPort: true }), name: '不支持的自动请求' }]);
  assert.equal(await model.save(), false); assert.equal(rejectedWrites.length, 0); assert.match(model.state.error, /高级设置.*更新网关组件/);
});

test('normal editor exposes business and public ports with protocol and access before advanced settings', async () => {
  const source = await readFile(new URL('../ui/services/services.js', import.meta.url), 'utf8');
  const form = source.slice(source.indexOf('<form class="sv-form"'), source.indexOf('<details class="sv-advanced"'));
  assert.deepEqual([...form.matchAll(/name="([^"]+)"/g)].map(match => match[1]), ['name', 'upstreamPort', 'protocol', 'access', 'domesticPort']);
});

test('mounted list renders server-controlled text safely and read-only accounts cannot edit', async t => {
  const dom = domFixture(); const item = service({ name: '<img src=x onerror=alert(1)>' });
  const ui = mountServices(dom.root, { session: { authenticated: true, canManage: true }, pollInterval: 60000, request: async () => snapshot({ services: [item], appliedServices: [item], task: { taskId: 'old', status: 'failed', events: [{ at: '2026-12-02T00:00:00Z', stage: 'gateway', level: 'error', message: '<script>secret()</script>' }] } }) });
  t.after(() => ui.destroy()); await ui.ready; assert.match(dom.role('list').textContent, /<img src=x onerror=alert\(1\)>/); assert.match(dom.role('log').textContent, /<script>secret\(\)<\/script>/);
  assert.match(dom.role('list').textContent, /未开放公网端口/);
  const readonly = domFixture(); let reads = 0;
  const view = mountServices(readonly.root, { session: { authenticated: true, canManage: false }, request: async () => { reads++; return snapshot(); }, pollInterval: 60000 });
  t.after(() => view.destroy()); await view.ready; assert.equal(reads, 0); assert.equal(readonly.action('add').disabled, true); assert.match(readonly.role('session-message').textContent, /没有管理权限/);
});

test('expired authorization preserves edits, offers reauthentication and pauses task polling', async t => {
  const dom = domFixture(); let deny = false, calls = 0;
  const ui = mountServices(dom.root, { session: { authenticated: true, canManage: true }, pollInterval: 60000, request: async () => {
    calls++; if (deny) throw Object.assign(new Error('请重新登录验证身份'), { status: 401, code: 'ADMIN_REAUTH_REQUIRED' });
    return snapshot({ services: [service()] });
  } });
  t.after(() => ui.destroy()); await ui.ready; ui.controller.setServices([service({ name: '保留的修改' })]); deny = true;
  await ui.controller.save(); assert.equal(ui.controller.state.draft[0].name, '保留的修改'); assert.equal(ui.controller.state.uncertain, false);
  assert.equal(dom.role('session').hidden, false); assert.equal(dom.action('save').disabled, true);
  assert.equal(dom.role('login').target, '_blank', 'reauthentication need not discard the open editor');
  ui.controller.state.snapshot.task = { taskId: 'pending', status: 'running' }; const before = calls; await ui.controller.poll(); assert.equal(calls, before);
});

test('failed public-to-private change clearly retains the public applied exposure', async t => {
  const dom = domFixture(); const desired = service(), applied = service({ access: 'public' });
  const ui = mountServices(dom.root, { session: { authenticated: true, canManage: true }, pollInterval: 60000, request: async () => snapshot({ revision: 2, appliedRevision: 1, services: [desired], appliedServices: [applied], task: { taskId: 'failure', status: 'failed' } }) });
  t.after(() => ui.destroy()); await ui.ready;
  assert.match(dom.role('list').textContent, /应用失败/); assert.match(dom.role('list').textContent, /当前生效：公网 · 启用/);
});

test('destroy during login does not render into a removed mount or leave delegated listeners', async () => {
  const dom = domFixture(); let resolveSession;
  const ui = mountServices(dom.root, { request: async () => snapshot(), session: () => new Promise(resolve => { resolveSession = resolve; }) });
  ui.destroy(); resolveSession({ authenticated: true, canManage: true }); await ui.ready;
  assert.equal(dom.root.children.length, 0); assert.equal(dom.root.handlers.get('click').length, 0);
});

test('standalone assets are local modules, with no old renderer or stored login material', async () => {
  const html = await readFile(new URL('../ui/services/index.html', import.meta.url), 'utf8');
  const js = await readFile(new URL('../ui/services/services.js', import.meta.url), 'utf8');
  assert.match(html, /type="module" src="\.\/services\.js"/); assert.match(html, /href="\.\/services\.css"/);
  assert.doesNotMatch(html + js, /localStorage|sessionStorage|renderer\.js|document\.write|eval\(/);
  assert.equal((js.match(/innerHTML\s*=/g) ?? []).length, 1, 'only the fixed mount template uses HTML');
});
