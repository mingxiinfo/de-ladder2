import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../ui/app.js', import.meta.url), 'utf8');
const html = await readFile(new URL('../ui/index.html', import.meta.url), 'utf8');
const fixtureToken = 'fixture_maintenance_token_for_ui_tests_only';
function fixture() {
  const elements = new Map(), requests = [], authorizations = [], downloads = [], copied = [], timers = new Map(), events = {};
  let clock = 1000, nextTimer = 0, authorized = false;
  const context = {
    Date: { now: () => clock }, JSON, Number, Boolean,
    view: 'advanced', revision: 1, connected: true, clientExporting: false, adminTokenLoading: false,
    adminTokenValue: '', adminTokenGeneration: 0, adminTokenExpiresAt: 0, adminTokenRevision: null, adminTokenTimer: undefined,
    state: { revision: 1, profile: { deploymentId: 'fixture', internal: { ports: { api: 18090 } } } },
    document: { hidden: false, addEventListener(name, callback) { events[name] = callback; } },
    window: { addEventListener(name, callback) { events[name] = callback; } }, localServices: null,
    $(id) {
      if (!elements.has(id)) elements.set(id, { value: '', textContent: '', hidden: true, disabled: true, open: false,
        addEventListener(name, callback) { this[name] = callback; } });
      return elements.get(id);
    },
    setTimeout(callback, milliseconds) { const id = ++nextTimer; timers.set(id, { callback, milliseconds }); return id; },
    clearTimeout(id) { timers.delete(id); },
    busy: () => context.adminTokenLoading || context.clientExporting,
    hasRuntimeReference: () => true, savedRuntimePrepared: () => authorized, runtimeInspectionRequired: () => !authorized,
    update() {}, notice(message) { context.message = message; }, showError(error) { context.error = error.message; },
    download(name, value) { downloads.push({ name, value }); },
    navigator: { clipboard: { async writeText(value) { copied.push(value); } } },
    async ensureElevation(options) { authorizations.push(options.purpose); authorized = true; },
    async api(path, method, body) {
      requests.push({ path, method, body });
      if (path === '/api/runtime/admin-token') return { token: fixtureToken, apiBaseUrl: 'http://127.0.0.1:18090' };
      return { deploymentId: 'fixture', kind: 'launcher-native-h2i-client-profile', trust: { caPem: 'public-ca-fixture' }, status: { networkConfigured: false } };
    }
  };
  const start = source.indexOf('function canExportClientProfile()'), end = source.indexOf('async function resetAdminPassword(', start);
  assert.ok(start >= 0 && end > start); runInNewContext(source.slice(start, end), context);
  runInNewContext(source.slice(source.indexOf("$('#reveal-admin-token').addEventListener"), source.indexOf("$('#gateway-upgrade').addEventListener")), context);
  runInNewContext(source.split('\n').find(line => line.startsWith("window.addEventListener('pagehide'")), context);
  return { context, elements, requests, authorizations, downloads, copied, timers, events, advance(ms) { clock += ms; } };
}

test('advanced connection instructions describe JSON and account login without exposing a token by default', () => {
  const f = fixture();
  assert.deepEqual(f.requests, []); assert.deepEqual(f.authorizations, []);
  assert.match(html, /id="advanced-client-profile"/); assert.match(html, /\.h2i\.json/);
  assert.match(html, /初始管理员已获 H2I 权限/); assert.match(html, /客户端不填写运维 Token/);
  const panel = html.match(/<details id="admin-token-panel"[^>]*>/)[0]; assert.doesNotMatch(panel, /\bopen\b/);
  assert.match(html, /id="admin-token-result" hidden/);
  assert.doesNotMatch(html.match(/<input id="admin-token-value"[^>]*>/)[0], /\bname=|\bvalue=/);
});

test('both export entries use the saved deployment and authorize before exporting after restart', async () => {
  const f = fixture();
  f.context.readProfile = () => { throw new Error('must not export an unsaved draft'); };
  assert.equal(f.context.canExportClientProfile(), true);
  await f.context.exportClientProfile();
  assert.deepEqual(f.authorizations, ['client-export']);
  assert.deepEqual(f.requests.map(item => item.path), ['/api/runtime/client-profile']);
  assert.equal(f.downloads[0].name, 'fixture.h2i.json');
  assert.match(f.context.message, /站点网络尚未配置/);
  assert.doesNotMatch(JSON.stringify(f.downloads), /maintenance_token|opsToken/);
  assert.match(source, /for \(const id of \['#client-profile', '#advanced-client-profile'\]\) \$\(id\)\.addEventListener\('click', \(\) => \{ void exportClientProfile\(\); \}\)/);
});

test('export refuses a changed saved revision or cancellation without downloading', async () => {
  const f = fixture();
  f.context.ensureElevation = async () => { f.context.state.revision = 2; };
  await f.context.exportClientProfile(); assert.equal(f.requests.length, 0); assert.equal(f.downloads.length, 0);
  const cancelled = fixture(); cancelled.context.ensureElevation = async () => { throw new Error('cancelled'); };
  await cancelled.context.exportClientProfile(); assert.equal(cancelled.requests.length, 0); assert.equal(cancelled.downloads.length, 0);
});

test('token retrieval is explicit, uses only current revision and copies only on a separate user action', async () => {
  const f = fixture();
  await f.context.revealAdminToken(); assert.equal(f.requests.length, 0);
  f.context.$('#admin-token-panel').open = true;
  await f.context.revealAdminToken();
  assert.deepEqual(f.authorizations, ['admin-token']);
  assert.equal(f.requests[0].path, '/api/runtime/admin-token'); assert.equal(f.requests[0].method, 'POST');
  assert.deepEqual(JSON.parse(JSON.stringify(f.requests[0].body)), { expectedRevision: 1 });
  assert.equal(f.context.$('#admin-token-value').value, fixtureToken); assert.equal(f.context.$('#admin-token-result').hidden, false);
  assert.deepEqual(f.copied, []); assert.deepEqual(f.downloads, []);
  await f.context.copyAdminToken(); assert.deepEqual(f.copied, [fixtureToken]);
  assert.doesNotMatch(JSON.stringify(f.context.state), /maintenance_token/);
  assert.equal([...f.timers.values()][0].milliseconds, 60000);
});

test('timeout clears the token and expired values cannot be copied while timers are suspended', async () => {
  const f = fixture(); f.context.$('#admin-token-panel').open = true;
  await f.context.revealAdminToken(); [...f.timers.values()][0].callback();
  assert.equal(f.context.adminTokenValue, ''); assert.equal(f.context.$('#admin-token-value').value, '');
  assert.equal(f.context.$('#admin-token-api').textContent, ''); assert.equal(f.context.$('#admin-token-result').hidden, true);
  await f.context.revealAdminToken(); f.advance(60001); await f.context.copyAdminToken();
  assert.equal(f.context.adminTokenValue, ''); assert.deepEqual(f.copied, []);
});

test('existing printable ASCII tokens retain their exact characters and are never interpreted as markup', async () => {
  const f = fixture(); f.context.$('#admin-token-panel').open = true;
  const legacy = 'legacy.ops:token+2026/=<fixture>&"';
  f.context.api = async () => ({ token: legacy, apiBaseUrl: 'http://127.0.0.1:18090' });
  await f.context.revealAdminToken();
  assert.equal(f.context.$('#admin-token-value').value, legacy);
  assert.equal(f.context.$('#admin-token-value').innerHTML, undefined);
  await f.context.copyAdminToken(); assert.deepEqual(f.copied, [legacy]);
});

test('collapse, page hiding, pagehide and leaving advanced all invalidate visible tokens', async () => {
  for (const action of ['collapse', 'hidden', 'pagehide', 'leave']) {
    const f = fixture(); f.context.$('#admin-token-panel').open = true; await f.context.revealAdminToken();
    if (action === 'collapse') { f.context.$('#admin-token-panel').open = false; f.context.$('#admin-token-panel').toggle(); }
    else if (action === 'hidden') { f.context.document.hidden = true; f.events.visibilitychange(); }
    else if (action === 'pagehide') f.events.pagehide();
    else { f.context.view = 'services'; runInNewContext(source.split('\n').find(line => line.includes("if (view !== 'advanced' && (adminTokenValue || adminTokenLoading))")), f.context); }
    assert.equal(f.context.adminTokenValue, '', action); assert.equal(f.context.$('#admin-token-value').value, '', action);
    assert.equal(f.context.$('#admin-token-result').hidden, true, action);
  }
});

test('late token responses cannot reappear after clearing, navigation or revision changes', async () => {
  for (const action of ['clear', 'leave', 'revision', 'hidden']) {
    const f = fixture(); f.context.$('#admin-token-panel').open = true;
    let release, requested; const pending = new Promise(resolve => { requested = resolve; });
    const response = { token: fixtureToken, apiBaseUrl: 'http://127.0.0.1:18090' };
    f.context.api = async () => { requested(); await new Promise(resolve => { release = resolve; }); return response; };
    const operation = f.context.revealAdminToken(); await pending;
    if (action === 'clear') f.context.clearAdminToken();
    else if (action === 'leave') f.context.view = 'overview';
    else if (action === 'revision') f.context.state.revision = 2;
    else f.context.document.hidden = true;
    release(); await operation;
    assert.equal(f.context.adminTokenValue, '', action); assert.equal(f.context.$('#admin-token-result').hidden, true, action);
    assert.equal(response.token, '', action);
  }
});

test('cancelled authorization and unexpected API destinations never reveal token material or echo errors', async () => {
  const f = fixture(); f.context.$('#admin-token-panel').open = true;
  f.context.ensureElevation = async () => { throw new Error(fixtureToken); };
  await f.context.revealAdminToken(); assert.equal(f.requests.length, 0);
  assert.doesNotMatch(f.context.$('#admin-token-status').textContent, /maintenance_token/);
  const bad = fixture(); bad.context.$('#admin-token-panel').open = true;
  bad.context.api = async () => ({ token: fixtureToken, apiBaseUrl: 'https://outside.example' });
  await bad.context.revealAdminToken(); assert.equal(bad.context.adminTokenValue, '');
  assert.equal(bad.context.$('#admin-token-result').hidden, true);
});
