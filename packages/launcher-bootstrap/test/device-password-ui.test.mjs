import test from 'node:test';
import assert from 'node:assert/strict';
import { mountProductFeatures } from '../ui/product-features.js';

function fixture(t) {
  const elements = new Map(), listeners = new Map(), calls = [];
  const element = id => {
    if (!elements.has(id)) elements.set(id, { value: '', textContent: '', hidden: false, disabled: false,
      validity: { valid: true }, reportValidity: () => true, events: new Map(),
      removeAttribute(name) { delete this[name]; },
      addEventListener(name, handler) { this.events.set(name, handler); }, click() { return this.events.get('click')?.(); } });
    return elements.get(id);
  };
  const previous = { document: globalThis.document, window: globalThis.window };
  globalThis.document = { getElementById: element };
  globalThis.window = { addEventListener: (name, fn) => listeners.set(name, fn), qpWorkspace: { onDeactivate: fn => listeners.set('deactivate', fn) } };
  t.after(() => { globalThis.document = previous.document; globalThis.window = previous.window; });
  const state = { revision: 1, profile: { access: { tls: { mode: 'private-ca' } } }, runtime: { status: { profileRevision: 1 } } };
  let respond = async () => ({ deviceCode: '123456789', active: true, ready: true, origin: 'https://example.test', password: '123456789012', peerRevocation: { status: 'passed' } });
  const features = mountProductFeatures({ api: async (...args) => { calls.push(args); return respond(); }, getState: () => state,
    readProfile: () => state.profile, ensureElevation: async () => {}, openServices: async () => {}, showError: error => { throw error; } });
  features.update(state, 'overview');
  return { element, state, calls, features, listeners, respond: value => { respond = value; } };
}

test('device password changes only on the explicit action, and hiding it preserves the public device code', async t => {
  const f = fixture(t);
  assert.equal(f.element('create-pairing').disabled, false, 'a trusted imported private-CA profile remains supported');
  await f.element('create-pairing').click();
  assert.equal(f.calls[0][2].action, 'device-rotate'); assert.equal(f.calls[0][3].timeoutMs, 45_000);
  assert.equal(f.element('pairing-password').textContent, '123456789012');
  f.listeners.get('deactivate')();
  assert.equal(f.element('pairing-password').textContent, '');
  assert.equal(f.element('pairing-code').textContent, '123 456 789');
  f.features.update(f.state, 'services'); f.features.update(f.state, 'overview');
  assert.equal(f.calls.length, 1, 'navigation cannot rotate or reload the secret');
  assert.match(f.element('pairing-password-state').textContent, /不会自动更换/);
});

test('a rotation response arriving after view deactivation never redisplays its password', async t => {
  const f = fixture(t); let finish;
  f.respond(() => new Promise(resolve => { finish = resolve; }));
  const request = f.element('create-pairing').click();
  await new Promise(resolve => setImmediate(resolve));
  f.listeners.get('deactivate')();
  const response = { deviceCode: '123456789', active: true, password: '123456789012' };
  finish(response); await request;
  assert.equal(f.element('pairing-password').textContent, ''); assert.equal(response.password, '');
  assert.match(f.element('pairing-status').textContent, /密码不会自动更换/);
});

test('pending peer cleanup keeps the committed new password visible and offers status retry', async t => {
  const f = fixture(t);
  f.respond(async () => ({ deviceCode: '123456789', active: true, password: '123456789012', peerRevocation: { status: 'pending' } }));
  await f.element('create-pairing').click();
  assert.equal(f.element('pairing-password').textContent, '123456789012'); assert.match(f.element('pairing-status').textContent, /尚待确认/);
  f.respond(async () => ({ deviceCode: '123456789', active: true, ready: true, peerRevocation: { status: 'passed' } }));
  await f.element('refresh-pairing').click();
  assert.equal(f.calls.at(-1)[2].action, 'device-status'); assert.equal(f.element('pairing-password').textContent, '');
  assert.match(f.element('pairing-status').textContent, /已开启/);
});
