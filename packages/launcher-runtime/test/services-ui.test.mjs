import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServicesController, createBrowserTransport, mountServices, newService, validateService, serviceState, serviceEndpoint } from '../ui/services/services.js';

const service = (changes = {}) => ({ ...newService('workspace'), name: '项目工作台', ...changes });
const snapshot = (changes = {}) => ({ revision: 0, appliedRevision: 0, services: [], appliedServices: [], task: null,
  capabilities: { protocols: ['http', 'tcp', 'udp'] }, ports: { internalAddress: '10.203.0.2', publicHost: 'example.test' }, ...changes });
const clone = value => JSON.parse(JSON.stringify(value));

test('new service defaults to H2I and local upstream; public and protocol conflicts follow actual listeners', () => {
  const item = service(); assert.equal(item.access, 'h2i'); assert.equal(item.upstream.host, '127.0.0.1'); assert.equal(item.internalPort, item.domesticPort);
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

test('mounted form links Domestic port until overridden and submits the exact schema', async t => {
  const dom = domFixture(), writes = [];
  const ui = mountServices(dom.root, { session: { authenticated: true, canManage: true }, makeRequestId: () => 'new-id', pollInterval: 60000,
    request: async (_path, options) => { if (options.method === 'GET') return snapshot(); writes.push(options.body); return { taskId: 'task-1', revision: 1 }; } });
  t.after(() => ui.destroy()); await ui.ready; await dom.root.emit('click', dom.action('add'));
  assert.equal(dom.field('access').value, 'h2i'); assert.equal(dom.role('public-note').hidden, true);
  dom.field('name').value = '工作台'; dom.field('internalPort').value = '18081'; await dom.field('internalPort').emit('input'); assert.equal(dom.field('domesticPort').value, '18081');
  dom.field('domesticPort').value = '18444'; await dom.field('domesticPort').emit('input'); dom.field('internalPort').value = '18082'; await dom.field('internalPort').emit('input'); assert.equal(dom.field('domesticPort').value, '18444');
  dom.field('access').value = 'public'; await dom.field('access').emit('change'); assert.equal(dom.role('public-note').hidden, false);
  await dom.role('editor').emit('submit'); assert.equal(writes.length, 1); assert.equal(writes[0].services[0].internalPort, 18082); assert.equal(writes[0].services[0].domesticPort, 18444);
  assert.equal(writes[0].services[0].upstream.host, '127.0.0.1'); assert.equal(dom.role('editor').hidden, true); assert.match(dom.role('list').textContent, /待应用/); assert.doesNotMatch(dom.role('list').textContent, /已应用/);
});

test('mounted list renders server-controlled text safely and read-only accounts cannot edit', async t => {
  const dom = domFixture(); const item = service({ name: '<img src=x onerror=alert(1)>' });
  const ui = mountServices(dom.root, { session: { authenticated: true, canManage: true }, pollInterval: 60000, request: async () => snapshot({ services: [item], appliedServices: [item], task: { taskId: 'old', status: 'failed', events: [{ at: '2026-12-02T00:00:00Z', stage: 'gateway', level: 'error', message: '<script>secret()</script>' }] } }) });
  t.after(() => ui.destroy()); await ui.ready; assert.match(dom.role('list').textContent, /<img src=x onerror=alert\(1\)>/); assert.match(dom.role('log').textContent, /<script>secret\(\)<\/script>/);
  assert.match(dom.role('list').textContent, /预留，未公网监听/);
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
