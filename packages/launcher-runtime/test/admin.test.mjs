import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { nativeAdminRequest } from '../src/admin-request.mjs';
import { authorizeNativeAdmin } from '../src/admin-access.mjs';
import { nativeAdminAccount, nativeAdminToken, resetNativeAdminPassword } from '../src/admin-account.mjs';
import { brandIdentityHtml, brandIdentityResponse, createNativeAdminHandler } from '../src/admin-pages.mjs';

const runtime = () => ({ profile: { access: { publicBaseUrl: 'https://entry.example' }, internal: { ports: { api: 18090 } } },
  secrets: { adminUserId: 'usr_local_owner', adminAccount: 'admin', opsToken: 'fixture-protected-ops-token-123456789' } });
const request = (method = 'GET') => ({ method, headers: { host: 'entry.example', origin: 'https://entry.example', cookie: 'session=fixture', 'x-mx-admin-csrf': 'fixture-csrf' } });
const session = () => ({ enabled: true, authenticated: true, canManage: true, needsReauthentication: false, csrf: 'fixture-csrf',
  user: { userId: 'usr_local_owner', account: 'admin', displayName: 'Administrator' } });

test('explicit local ops-token result contains only its token and fixed loopback API URL', () => {
  const r = runtime(); assert.deepEqual(nativeAdminToken(r), { token: r.secrets.opsToken, apiBaseUrl: 'http://127.0.0.1:18090' });
  r.secrets.opsToken = 'legacy.ops:token+2026/='; assert.equal(nativeAdminToken(r).token, r.secrets.opsToken);
  for (const token of ['', undefined, 123, 'private\nsecret', 'private secret', 'x'.repeat(4097)]) {
    r.secrets.opsToken = token;
    assert.throws(() => nativeAdminToken(r), error => error.code === 'ADMIN_TOKEN_INVALID' && !error.message.includes('private'));
  }
  r.secrets.opsToken = 'fixture-protected-ops-token-123456789';
  for (const port of [0, 65536, '18090', undefined]) {
    r.profile.internal.ports.api = port; assert.throws(() => nativeAdminToken(r), { code: 'ADMIN_TOKEN_INVALID' });
  }
  assert.throws(() => nativeAdminToken(null), { code: 'ADMIN_TOKEN_INVALID' });
});
async function server(t, handler) {
  const app = createServer(handler); const sockets = new Set();
  app.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => app.close(resolve)); });
  return app.address().port;
}

test('native authorization reuses the live BFF session with only the browser cookie', async () => {
  const r = runtime(), req = request('POST'); let calls = 0;
  const principal = await authorizeNativeAdmin(req, r, { request: async (config, path, options) => {
    calls++; assert.equal(config, r); assert.equal(path, '/auth/admin/session'); assert.deepEqual(options.headers, { Cookie: 'session=fixture' });
    assert.equal(options.headers['X-MX-Ops-Token'], undefined); return { status: 200, value: session() };
  } });
  assert.equal(calls, 1); assert.deepEqual(principal, session().user); assert.doesNotMatch(JSON.stringify(principal), /csrf|token|password/);
});

test('origin, CSRF, role, recent authentication and revoked/ops sessions fail closed', async () => {
  const cases = [
    { req: { ...request(), headers: { ...request().headers, host: 'foreign.example' } }, code: 'ADMIN_ORIGIN_REJECTED', noRequest: true },
    { req: { ...request('POST'), headers: { ...request().headers, origin: undefined } }, code: 'ADMIN_ORIGIN_REJECTED', noRequest: true },
    { req: { ...request(), headers: { ...request().headers, 'sec-fetch-site': 'cross-site' } }, code: 'ADMIN_ORIGIN_REJECTED', noRequest: true },
    { req: { ...request(), headers: { ...request().headers, 'x-mx-ops-token': 'forged-ops-token' } }, code: 'ADMIN_ORIGIN_REJECTED', noRequest: true },
    { req: request('TRACE'), code: 'ADMIN_METHOD_REJECTED', noRequest: true },
    { req: { ...request(), headers: { ...request().headers, 'x-mx-admin-csrf': 'wrong' } }, code: 'ADMIN_CSRF_REJECTED' },
    { value: { authenticated: false }, code: 'ADMIN_SESSION_REQUIRED' },
    { value: { authMethod: 'ops-token' }, code: 'ADMIN_SESSION_REQUIRED' },
    { value: { bindingRequired: true }, code: 'ADMIN_SESSION_REQUIRED' },
    { value: { canManage: false }, code: 'ADMIN_FORBIDDEN' },
    { req: request('POST'), value: { needsReauthentication: true }, code: 'ADMIN_REAUTH_REQUIRED' },
    { req: request('POST'), value: { needsReauthentication: undefined }, code: 'ADMIN_REAUTH_REQUIRED' },
    { value: { enabled: false }, code: 'ADMIN_UNAVAILABLE' },
  ];
  for (const item of cases) {
    let calls = 0;
    await assert.rejects(authorizeNativeAdmin(item.req || request(), runtime(), { request: async () => { calls++; return { status: 200, value: { ...session(), ...item.value } }; } }), { code: item.code });
    assert.equal(calls, item.noRequest ? 0 : 1);
  }
});

test('local password reset targets only the configured administrator and returns no credentials', async () => {
  const r = runtime(); const input = { password: 'fixture-new-password', requestId: 'reset-fixture-one' }; let submitted;
  assert.deepEqual(nativeAdminAccount(r), { userId: r.secrets.adminUserId, account: 'admin' });
  const result = await resetNativeAdminPassword(r, input, { request: async (_config, path, options) => {
    assert.equal(path, '/internal/v1/user-center/users/usr_local_owner/password'); assert.equal(options.method, 'POST');
    assert.equal(options.headers['X-MX-Ops-Token'], r.secrets.opsToken); assert.equal(options.body.password, input.password);
    assert.equal(options.body.requestedBy, 'qp-tunnel-local-recovery'); submitted = options.body;
    const now = new Date().toISOString();
    return { status: 201, value: { password: { user: { userId: r.secrets.adminUserId, account: 'admin', webSessionsInvalidBefore: now }, updatedAt: now, tokensRevoked: 2 } } };
  } });
  assert.equal(submitted.password, ''); assert.equal(result.status, 'completed'); assert.equal(result.sessionsRevoked, true); assert.equal(result.tokensRevoked, 2);
  assert.doesNotMatch(JSON.stringify(result), /fixture-new-password|fixture-protected|passwordHash/);
});

test('reset validates input before transport and cannot silently change another account or claim session revocation', async () => {
  let calls = 0; const mock = async () => { calls++; throw new Error('secret-database-error'); };
  for (const input of [{ password: 'short', requestId: 'reset-fixture' }, { password: ' fixture-eight ', requestId: 'reset-fixture' },
    { password: 'fixture-eight', requestId: 'reset-fixture', userId: 'another-user' }]) {
    await assert.rejects(resetNativeAdminPassword(runtime(), input, { request: mock }), { code: 'ADMIN_PASSWORD_INVALID' });
  }
  assert.equal(calls, 0);
  await assert.rejects(resetNativeAdminPassword(runtime(), { password: 'fixture-eight', requestId: 'reset-fixture' }, { request: mock }), error => error.code === 'ADMIN_PASSWORD_RESET_UNCONFIRMED' && !error.message.includes('secret'));
  await assert.rejects(resetNativeAdminPassword(runtime(), { password: 'fixture-eight', requestId: 'reset-fixture' }, { request: async () => ({ status: 201, value: { password: { user: { userId: 'usr_local_owner', account: 'admin' }, updatedAt: new Date().toISOString(), tokensRevoked: 0 } } }) }), { code: 'ADMIN_PASSWORD_RESET_UNCONFIRMED' });
});

test('loopback transport never follows redirects, bounds responses and supports timeout/Abort', async t => {
  let mode = 'ok'; const received = [];
  const port = await server(t, (req, res) => {
    received.push(req.url);
    if (mode === 'redirect') { res.writeHead(302, { Location: 'https://foreign.example/' }); res.end('{}'); }
    else if (mode === 'big') res.end('private'.repeat(12000));
    else if (mode === 'stall') { /* No response. */ }
    else res.end(JSON.stringify({ enabled: true }));
  });
  const r = runtime(); r.profile.internal.ports.api = port;
  assert.equal((await nativeAdminRequest(r, '/auth/admin/session')).value.enabled, true);
  mode = 'redirect'; assert.equal((await nativeAdminRequest(r, '/auth/admin/session')).status, 302); assert.equal(received.length, 2);
  mode = 'big'; await assert.rejects(nativeAdminRequest(r, '/auth/admin/session'), { code: 'ADMIN_UNAVAILABLE' });
  mode = 'stall'; await assert.rejects(nativeAdminRequest(r, '/auth/admin/session', { timeoutMs: 50 }), { code: 'ADMIN_REQUEST_TIMEOUT' });
  const controller = new AbortController(); controller.abort('private-reason');
  await assert.rejects(nativeAdminRequest(r, '/auth/admin/session', { signal: controller.signal }), error => error.code === 'ADMIN_REQUEST_ABORTED' && !error.message.includes('private'));
});

test('native login shell has a working login link before JavaScript and does not load legacy renderer or token UI', async t => {
  const handler = createNativeAdminHandler(runtime(), { read: async file => 'service fixture: ' + file.pathname.split('/').at(-1) });
  const port = await server(t, (req, res) => { void handler(req, res).then(handled => { if (!handled) res.writeHead(404).end(); }); });
  const get = path => new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, path, headers: { Host: 'entry.example' } }, res => {
      let body='';res.on('data',chunk=>body+=chunk);res.once('end',()=>resolve({status:res.statusCode,text:async()=>body,headers:{get:name=>res.headers[name]}}));
    });req.once('error',reject);req.end();
  });
  const page = await get('/admin/'), body = await page.text();
  assert.equal(page.status, 200); assert.match(body, /QP Tunnel/); assert.match(body, /href="\/auth\/admin\/login"/);
  assert.doesNotMatch(body, /正在验证登录状态|Ops Token|renderer\.js|three|MX /);
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal((await get('/admin/services/')).status, 200); assert.equal((await get('/admin/services/services.js')).status, 200);
  assert.equal((await get('/admin/renderer.js')).status, 404); assert.equal((await get('/auth/admin/ops-login')).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${port}/admin/`)).status, 421);
});

test('identity branding preserves protocol values, actions, cookies and CSP while replacing visible labels', async t => {
  const source = '<html><title>登录 · MX</title><style>.MX{color:red}</style><body><span class="mark">MX</span><h1>登录 MX 账号</h1><form action="/identity/MX"><input name="csrf" value="MX-opaque"></form><script>const appId="mx-launcher", label="MX";</script></body></html>';
  const branded = brandIdentityHtml(source);
  assert.match(branded, /登录 · QP Tunnel/); assert.match(branded, /登录 QP Tunnel 账号/); assert.match(branded, /class="mark">QP/);
  for (const unchanged of ['action="/identity/MX"', 'value="MX-opaque"', '<style>.MX{color:red}</style>', '<script>const appId="mx-launcher", label="MX";</script>']) assert.ok(branded.includes(unchanged));
  const port = await server(t, (_req, res) => { brandIdentityResponse(res); res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': Buffer.byteLength(source), 'Set-Cookie': 'fixture=opaque; Secure; HttpOnly', 'Content-Security-Policy': "default-src 'none'" }); res.write(source.slice(0,60)); res.end(source.slice(60)); });
  const response = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(await response.text(), branded); assert.equal(response.headers.get('set-cookie'), 'fixture=opaque; Secure; HttpOnly');
  assert.equal(response.headers.get('content-security-policy'), "default-src 'none'");
});
