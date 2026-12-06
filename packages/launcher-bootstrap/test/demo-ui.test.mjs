import test from 'node:test';
import assert from 'node:assert/strict';
import { mountProductFeatures } from '../ui/product-features.js';

const localDemo = (port = 19063, publication = {}) => ({ running: true, port, savedPort: port,
  url: `http://127.0.0.1:${port}/`, instanceId: 'demo-ui-test',
  publication: { state: 'unpublished', serviceId: 'qp-demo', ...publication } });
const publishedDemo = (port = 19063) => localDemo(port, { state: 'published',
  publicUrl: `http://gateway.example.test:${port}/`, service: { domesticPort: port } });
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, { demo = { running: false }, elevate, respond, publish, connected = true } = {}) {
  const elements = new Map(), calls = [], errors = [];
  const element = id => {
    if (!elements.has(id)) elements.set(id, { value: '', textContent: '', hidden: false, disabled: false,
      validity: { valid: true }, events: new Map(), reportValidity() { return this.validity.valid; },
      removeAttribute(name) { delete this[name]; }, addEventListener(name, handler) { this.events.set(name, handler); },
      click() { if (!this.disabled) return this.events.get('click')?.(); } });
    return elements.get(id);
  };
  const previous = { document: globalThis.document, window: globalThis.window };
  globalThis.document = { getElementById: element };
  globalThis.window = { addEventListener() {} };
  t.after(() => { globalThis.document = previous.document; globalThis.window = previous.window; });
  const state = { revision: 1, profile: { access: { tls: { mode: 'private-ca' } } },
    runtime: { status: { profileRevision: 1 } }, demo };
  const features = mountProductFeatures({ getState: () => state, readProfile: () => state.profile,
    isConnected: () => connected, showError: error => { errors.push(error); },
    ensureElevation: async options => { calls.push({ kind: 'elevation', options }); return elevate?.(); },
    api: async (path, method, body, options) => { calls.push({ kind: 'api', path, method, body, options });
      return respond ? respond(path, body) : localDemo(body.port || 19063); },
    publishDemo: async value => { calls.push({ kind: 'publish', demo: value }); return publish ? publish(value) : publishedDemo(value.port); },
    openServices: async value => { calls.push({ kind: 'settings', demo: value }); }
  });
  features.update(state, 'overview');
  return { element, calls, errors, state, features, connected(value) { connected = value; features.update(state, 'overview'); },
    input(value) { element('demo-port-input').value = value; element('demo-port-input').events.get('input')(); } };
}

test('one click waits for system permission, starts Demo, then publishes without opening settings', async t => {
  const permission = deferred(), publication = deferred();
  const f = fixture(t, { elevate: () => permission.promise, publish: () => publication.promise });
  const request = f.element('demo-start').click();
  assert.deepEqual(f.calls.map(call => call.kind), ['elevation']);
  assert.deepEqual(f.calls[0].options, { purpose: 'administration' });
  assert.equal(f.element('demo-start').disabled, true);
  await f.element('demo-start').click();
  permission.resolve(); await tick();
  assert.deepEqual(f.calls.map(call => call.kind), ['elevation', 'api', 'publish']);
  assert.deepEqual(f.calls[1], { kind: 'api', path: '/api/demo/start', method: 'POST', body: {}, options: { timeoutMs: 120_000 } });
  assert.equal(f.element('demo-public-details').hidden, true, 'a local listener is not evidence of public publication');
  publication.resolve(publishedDemo()); await request;
  assert.equal(f.element('demo-public-details').hidden, false);
  assert.equal(f.element('demo-public-url').href, 'http://gateway.example.test:19063/');
  assert.equal(f.element('demo-port-input').value, '19063');
  assert.equal(f.calls.some(call => call.kind === 'settings'), false);
});

test('declining permission never starts or publishes Demo', async t => {
  const error = Object.assign(new Error('已取消系统授权。'), { code: 'ELEVATION_CANCELLED' });
  const f = fixture(t, { elevate: async () => { throw error; } });
  await f.element('demo-start').click();
  assert.deepEqual(f.calls.map(call => call.kind), ['elevation']);
  assert.deepEqual(f.errors, [error]);
  assert.equal(f.element('demo-public-details').hidden, true);
  assert.equal(f.element('demo-public-url').href, undefined);
  assert.equal(f.element('demo-start').disabled, false);
  assert.match(f.element('demo-status').textContent, /取消/);
});

test('an occupied local port opens settings with the requested port and does not publish', async t => {
  const error = Object.assign(new Error('本机端口已被占用。'), { code: 'DEMO_PORT_IN_USE' });
  const f = fixture(t, { demo: { running: false, savedPort: 19063, publication: { serviceId: 'qp-demo' } },
    respond: async () => { throw error; } });
  f.input('19100'); await f.element('demo-start').click();
  assert.deepEqual(f.calls.map(call => call.kind), ['elevation', 'api', 'settings']);
  assert.equal(f.calls[1].body.port, 19100);
  assert.equal(f.calls[2].demo.port, 19100);
  assert.equal(f.calls[2].demo.publication.serviceId, 'qp-demo');
  assert.equal(f.element('demo-public-details').hidden, true);
});

test('a publication failure leaves the local Demo retryable without showing an unconfirmed public address', async t => {
  let attempts = 0;
  const error = new Error('公网映射应用失败，请重试。');
  const f = fixture(t, { publish: async demo => { if (++attempts === 1) throw error; return publishedDemo(demo.port); } });
  await f.element('demo-start').click();
  assert.equal(f.state.demo.running, true);
  assert.equal(f.element('demo-public-details').hidden, true);
  assert.equal(f.element('demo-public-url').href, undefined);
  assert.equal(f.element('demo-start').disabled, false);
  assert.equal(f.element('demo-start').textContent, '重新发布 Demo');
  assert.match(f.element('demo-status').textContent, /公网映射应用失败/);
  assert.equal(f.calls.some(call => call.kind === 'settings'), false);
  await f.element('demo-start').click();
  assert.equal(attempts, 2);
  assert.equal(f.element('demo-public-details').hidden, false);
});

test('applying a changed port calls restart and uses its already-published result without publishing twice', async t => {
  const f = fixture(t, { demo: publishedDemo(), respond: async (_path, body) => publishedDemo(body.port) });
  f.input('19101');
  f.features.update(f.state, 'overview');
  assert.equal(f.element('demo-port-input').value, '19101', 'status polling preserves the edit draft');
  assert.equal(f.element('demo-map').disabled, true);
  await f.element('demo-apply-port').click();
  assert.deepEqual(f.calls.map(call => call.kind), ['elevation', 'api']);
  assert.equal(f.calls[1].path, '/api/demo/restart'); assert.deepEqual(f.calls[1].body, { port: 19101 });
  assert.equal(f.element('demo-public-url').href, 'http://gateway.example.test:19101/');
  assert.equal(f.element('demo-apply-port').disabled, true);
});

test('restart automatically publishes a previously unpublished Demo', async t => {
  const f = fixture(t, { demo: localDemo() });
  f.input('19102'); await f.element('demo-apply-port').click();
  assert.deepEqual(f.calls.map(call => call.kind), ['elevation', 'api', 'publish']);
  assert.equal(f.calls[1].path, '/api/demo/restart');
  assert.equal(f.calls[2].demo.port, 19102);
  assert.equal(f.element('demo-public-url').href, 'http://gateway.example.test:19102/');
});

test('invalid input, a disconnected console, and an active publication each prevent starting from the UI', async t => {
  const f = fixture(t);
  f.element('demo-port-input').validity.valid = false;
  await f.element('demo-start').click(); assert.equal(f.calls.length, 0);
  f.element('demo-port-input').validity.valid = true;
  f.connected(false); await f.element('demo-start').click(); assert.equal(f.calls.length, 0);
  f.connected(true); f.state.demo.publication = { busy: true }; f.features.update(f.state, 'overview');
  assert.equal(f.element('demo-start').disabled, true);
  assert.equal(f.element('demo-port-input').disabled, true);
  await f.element('demo-start').click(); assert.equal(f.calls.length, 0);
});

test('failed and stopped publications cannot display a public address; stop never republishes', async t => {
  const f = fixture(t, { demo: localDemo(19063, { state: 'failed', publicUrl: 'http://gateway.example.test:19063/' }),
    respond: async () => ({ running: false, savedPort: 19063, publication: { state: 'stopped' } }) });
  assert.equal(f.element('demo-public-details').hidden, true);
  await f.element('demo-stop').click();
  assert.deepEqual(f.calls.map(call => call.kind), ['elevation', 'api']);
  assert.equal(f.calls[1].path, '/api/demo/stop'); assert.deepEqual(f.calls[1].body, {});
  assert.equal(f.element('demo-public-details').hidden, true);
  assert.equal(f.element('demo-public-url').href, undefined);
  assert.equal(f.element('demo-start').disabled, false);
});

test('a device-only Demo does not claim public success or request Domestic firewall exposure', t => {
  const f = fixture(t, { demo: localDemo(19063, { state: 'published', publicUrl: null,
    applied: { access: 'h2i' }, service: { access: 'h2i', domesticPort: 19063 } }) });
  assert.match(f.element('demo-status').textContent, /仅允许已连接设备访问/);
  assert.doesNotMatch(f.element('demo-status').textContent, /公网映射已应用/);
  assert.match(f.element('demo-domestic-guidance').textContent, /未开放公网入口/);
  assert.doesNotMatch(f.element('demo-domestic-guidance').textContent, /放行|安全组/);
  assert.equal(f.element('demo-public-details').hidden, true);
  assert.equal(f.element('demo-public-url').href, undefined);
});
