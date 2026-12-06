import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { validateProfile } from '../src/profile.mjs';
import { validateSetupRequest } from '../src/setup-state.mjs';
import { checkDomain, domainGuidance } from '../src/domain-guidance.mjs';
import { validateRuntimeRequest } from '../src/windows-elevation-worker.mjs';
import { startBootstrapServer } from '../src/server.mjs';

const example = JSON.parse(await readFile(new URL('../examples/windows-internal.example.json', import.meta.url), 'utf8'));
function domainProfile() {
  const profile = structuredClone(example);
  profile.access.publicBaseUrl = 'https://tunnel.example.com'; profile.access.issuer = profile.access.publicBaseUrl + '/identity';
  profile.access.tls = { mode: 'letsencrypt', email: 'operator@example.com', agreeToTerms: true };
  return profile;
}
test('automatic certificates require a public domain, email, explicit terms and a free HTTP challenge port', () => {
  assert.deepEqual(validateProfile(domainProfile()).profile, domainProfile());
  for (const change of [p => p.access.tls.agreeToTerms = false, p => p.access.tls.email = 'a\n@b.com',
    p => { p.access.publicBaseUrl = 'https://203.0.113.1'; p.access.issuer = p.access.publicBaseUrl + '/identity'; },
    p => p.domestic.ssh.port = 80, p => { p.access.publicBaseUrl = 'https://tunnel.example.com:80'; p.access.issuer = p.access.publicBaseUrl + '/identity'; },
    p => p.network.site = { driver: 'openvpn', port: 80, transport: 'tcp' }]) {
    const profile = domainProfile(); change(profile); assert.equal(validateProfile(profile).valid, false);
  }
  const old = structuredClone(example); assert.equal(validateProfile(old).valid, true);
});
test('unfinished certificate consent persists as a nonsecret draft without silently accepting terms', () => {
  const draft = domainProfile(); draft.access.tls.agreeToTerms = false; draft.access.tls.email = '';
  assert.doesNotThrow(() => validateSetupRequest({ expectedRevision: 0, expectedProfileRevision: 0, step: 0, view: 'setup', auth: 'password', adminAccount: 'admin', draft }));
  assert.equal(validateProfile(draft).valid, false);
});

test('a DNS root dot cannot bypass automatic-certificate private-name validation', () => {
  for (const host of ['localhost.', 'tunnel.local.', 'tunnel.internal.', 'tunnel.test.']) {
    const profile = domainProfile(); profile.access.publicBaseUrl = `https://${host}`; profile.access.issuer = `${profile.access.publicBaseUrl}/identity`;
    const result = validateProfile(profile);
    assert.equal(result.valid, false, host);
    assert.ok(result.errors.some(error => error.path === 'access.publicBaseUrl' && /可公开解析/.test(error.message)));
  }
});
test('DNS comparison reports stale IPv6 and missing answers instead of claiming public reachability', async () => {
  const profile = domainProfile(); profile.network.endpoint.host = '203.0.113.8';
  let ipv6 = [];
  const resolver = { resolve4: async () => ['203.0.113.8'], resolve6: async () => ipv6 };
  let result = await checkDomain(profile, { resolver }); assert.equal(result.status, 'matched'); assert.deepEqual(result.requiredPorts, [443, 80]);
  ipv6 = ['2001:db8::99']; result = await checkDomain(profile, { resolver }); assert.equal(result.status, 'mismatch');
  result = await checkDomain(profile, { resolver: { resolve4: async () => { throw new Error('dns'); }, resolve6: async () => [] } });
  assert.equal(result.status, 'unknown'); assert.doesNotMatch(result.message, /Error|dns/);
});

test('DNS checks distinguish absent AAAA records from unresolved queries and show actual required ports', async () => {
  const profile = domainProfile(); profile.network.endpoint.host = '203.0.113.8';
  for (const code of ['ETIMEOUT', 'ESERVFAIL', 'ECONNREFUSED']) {
    const result = await checkDomain(profile, { resolver: { resolve4: async () => ['203.0.113.8'], resolve6: async () => { throw Object.assign(new Error('fixture'), { code }); } } });
    assert.equal(result.status, 'unknown'); assert.deepEqual(result.addresses, ['203.0.113.8']);
    assert.match(result.message, /部分 A\/AAAA 查询未完成/);
  }
  const resolver = { resolve4: async () => ['203.0.113.8'], resolve6: async () => { throw Object.assign(new Error('no AAAA'), { code: 'ENODATA' }); } };
  assert.equal((await checkDomain(profile, { resolver })).status, 'matched');
  profile.access.publicBaseUrl = 'https://tunnel.example.com:8443'; profile.access.issuer = `${profile.access.publicBaseUrl}/identity`;
  profile.access.tls = { mode: 'private-ca' };
  const result = await checkDomain(profile, { resolver });
  assert.match(result.message, /TCP 8443/); assert.doesNotMatch(result.message, /TCP 80\b/); assert.deepEqual(result.requiredPorts, [8443]);
});

test('same-name tunnel endpoints use an independent configured SSH target and never recommend self-CNAME', async () => {
  const profile = domainProfile(); profile.network.endpoint.host = 'TUNNEL.EXAMPLE.COM.'; profile.domestic.ssh.host = '203.0.113.8';
  const calls = [], resolver = { resolve4: async host => { calls.push(host); return ['203.0.113.8']; }, resolve6: async () => [] };
  let guidance = domainGuidance(profile);
  assert.equal(guidance.target, '203.0.113.8'); assert.equal(guidance.recordType, 'A'); assert.equal(guidance.independentTarget, true);
  assert.equal((await checkDomain(profile, { resolver })).status, 'matched');
  profile.domestic.ssh.host = 'tunnel.example.com';
  guidance = domainGuidance(profile); assert.equal(guidance.recordType, null); assert.equal(guidance.independentTarget, false);
  const result = await checkDomain(profile, { resolver }); assert.equal(result.status, 'unknown'); assert.deepEqual(result.targetAddresses, []);
  assert.match(result.message, /不要设置指向域名自身的 CNAME/);
  assert.deepEqual(calls, ['tunnel.example.com', 'tunnel.example.com']);
  profile.domestic.ssh.host = '2001:db8::1'; assert.equal(domainGuidance(profile).recordType, 'AAAA');
});
test('elevated pairing accepts only a fixed action and saved revision, never destination or secret', () => {
  const message = args => ({ type: 'request', id: '1', method: 'pairing', args: [args] });
  for (const action of ['status', 'create', 'revoke','device-status','device-rotate','device-revoke']) assert.doesNotThrow(() => validateRuntimeRequest(message({ action, expectedRevision: 1 })));
  for (const input of [{ action: 'exchange', expectedRevision: 1 }, { action: 'create', expectedRevision: 0 }, { action: 'create', expectedRevision: 1, host: 'evil.test' }]) assert.throws(() => validateRuntimeRequest(message(input)));
});
test('Demo API is local authenticated, starts a real loopback service and closes it with the console', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'qp-product-'));
  const app = await startBootstrapServer({ stateDir: directory, port: 0, runtimeDependencies: {} });
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const call = (path, body = {}, headers = {}) => fetch(app.url + path, { method: 'POST', headers: { Authorization: 'Bearer ' + app.token, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  assert.equal((await fetch(app.url + '/api/demo')).status, 401);
  assert.equal((await call('/api/demo/start', {}, { Origin: 'https://untrusted.example' })).status, 403);
  assert.equal((await call('/api/demo/start', { host: '0.0.0.0' })).status, 400);
  const response = await call('/api/demo/start'); assert.equal(response.status, 200);
  const demo = await response.json(); assert.equal(demo.host, '127.0.0.1'); assert.equal(demo.running, true);
  assert.equal((await fetch(demo.healthUrl).then(r => r.json())).instanceId, demo.instanceId);
  const snapshot = await fetch(app.url + '/api/state', { headers: { Authorization: 'Bearer ' + app.token } }).then(r => r.json());
  assert.equal(snapshot.demo.instanceId, demo.instanceId); assert.equal(typeof snapshot.device.name, 'string');
  await app.close(); await assert.rejects(fetch(demo.healthUrl));
});

test('Demo port changes require local authorization and validated parameters, preserving the old service on failure', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'qp-demo-restart-'));
  const app = await startBootstrapServer({ stateDir: directory, port: 0, runtimeDependencies: {} });
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const occupied = createServer();
  await new Promise(resolve => occupied.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => occupied.close(resolve)));
  const call = (path, body = {}, headers = {}) => fetch(app.url + path, { method: 'POST', headers: { Authorization: 'Bearer ' + app.token, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const first = await call('/api/demo/start').then(response => response.json());
  const restart = '/api/demo/restart';
  assert.equal((await call(restart, { port: 0 }, { Authorization: '' })).status, 401);
  assert.equal((await call(restart, { port: 0 }, { Origin: 'https://untrusted.example' })).status, 403);
  assert.equal((await call(restart, { port: 0 }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await call(restart, { port: 0 }, { 'Content-Type': 'text/plain' })).status, 415);
  for (const [path, body] of [[restart, {}], [restart, { port: 0, host: '0.0.0.0' }], [restart + '?port=1234', { port: 0 }]]) {
    assert.equal((await call(path, body)).status, 400);
  }
  for (const port of [-1, 65536, 1.2, '8080', null, true]) assert.equal((await call(restart, { port })).status, 422);
  const conflict = await call(restart, { port: occupied.address().port }); assert.equal(conflict.status, 422);
  assert.equal((await conflict.json()).code, 'DEMO_PORT_IN_USE');
  const current = await fetch(app.url + '/api/demo', { headers: { Authorization: 'Bearer ' + app.token } }).then(response => response.json());
  const { publication: failedPublication, ...currentLocal } = current;
  const { publication: initialPublication, ...firstLocal } = first;
  assert.deepEqual(currentLocal, firstLocal);
  assert.equal(failedPublication.error.code, 'DEMO_PORT_IN_USE');
  assert.equal(failedPublication.serviceId, initialPublication.serviceId);
  assert.equal((await fetch(first.healthUrl).then(response => response.json())).instanceId, first.instanceId);
  const same = await call(restart, { port: first.port }).then(response => response.json());
  assert.equal(same.instanceId, first.instanceId); assert.equal(same.startedAt, first.startedAt); assert.equal(same.requests, 1);
  const response = await call(restart, { port: 0 }); assert.equal(response.status, 200);
  const replacement = await response.json();
  assert.notEqual(replacement.port, first.port); assert.notEqual(replacement.instanceId, first.instanceId);
  assert.equal((await fetch(replacement.healthUrl).then(result => result.json())).instanceId, replacement.instanceId);
  await assert.rejects(fetch(first.healthUrl));
  const selected = await call(restart, { port: first.port }).then(result => result.json());
  assert.equal(selected.port, first.port);
  assert.equal((await fetch(selected.healthUrl).then(result => result.json())).instanceId, selected.instanceId);
  await assert.rejects(fetch(replacement.healthUrl));
  await app.close(); await assert.rejects(fetch(selected.healthUrl));
});
