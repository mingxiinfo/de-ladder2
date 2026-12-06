import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:https';
import { createServer as createTcpServer } from 'node:net';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { webcrypto, createPrivateKey, X509Certificate } from 'node:crypto';
import { setImmediate as tick } from 'node:timers/promises';
import { probeSiteAccess, SiteAccessHealth } from '../src/site-access-health.mjs';

const require = createRequire(new URL('../../launcher-runtime/package.json', import.meta.url));
require('reflect-metadata');
const x509 = require('@peculiar/x509');
const algorithm = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
async function certificates() {
  const caKeys = await webcrypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
  const keys = await webcrypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
  const dates = { notBefore: new Date(Date.now() - 60_000), notAfter: new Date(Date.now() + 86400_000) };
  const ca = await x509.X509CertificateGenerator.createSelfSigned({ name: 'CN=Health fixture CA', serialNumber: '01',
    keys: caKeys, signingAlgorithm: algorithm, ...dates,
    extensions: [new x509.BasicConstraintsExtension(true, 0, true), new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign, true)] }, webcrypto);
  const cert = await x509.X509CertificateGenerator.create({ subject: 'CN=Health fixture', issuer: ca.subject, serialNumber: '02',
    publicKey: keys.publicKey, signingKey: caKeys.privateKey, signingAlgorithm: algorithm, ...dates,
    extensions: [new x509.BasicConstraintsExtension(false), new x509.SubjectAlternativeNameExtension([{ type: 'dns', value: 'launcher.lab.internal' }]),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth])] }, webcrypto);
  return { ca: ca.toString('pem'), cert: cert.toString('pem'),
    key: createPrivateKey({ key: Buffer.from(await webcrypto.subtle.exportKey('pkcs8', keys.privateKey)), format: 'der', type: 'pkcs8' }).export({ format: 'pem', type: 'pkcs8' }) };
}
const material = await certificates();

async function fixture(t, handler, { raw = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'site-access-health-'));
  const caFile = join(directory, 'secrets', 'pki', 'ca.crt');
  await mkdir(join(directory, 'secrets', 'pki'), { recursive: true }); await writeFile(caFile, material.ca);
  const server = raw ? createTcpServer() : createServer(material, handler);
  const sockets = new Set();
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  server.on('tlsClientError', () => {});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); await rm(directory, { recursive: true, force: true }); });
  const config = { profile: { deploymentId: 'health-test', internal: { dataDir: directory }, network: { domesticAddress: '127.0.0.1' },
    access: { publicBaseUrl: `https://public.example:${server.address().port}`, dns: { zone: 'lab.internal' } } },
    pki: { caFile, fingerprint: new X509Certificate(material.ca).fingerprint256 } };
  return { config, server, caFile };
}

test('real TLS round trip uses deployment CA, fixed tunnel target, SNI, Host and health path', async t => {
  let request;
  const { config } = await fixture(t, (req, res) => { request = { path: req.url, host: req.headers.host, sni: req.socket.servername, method: req.method }; res.end('ok'); });
  const result = await probeSiteAccess(config);
  assert.equal(result.status, 'healthy'); assert.equal(result.code, 'SITE_ACCESS_OK');
  assert.deepEqual(request, { path: '/bootstrap-healthz', host: new URL(config.profile.access.publicBaseUrl).host, sni: 'launcher.lab.internal', method: 'GET' });
  assert.ok(Number.isFinite(Date.parse(result.checkedAt)));
});

test('public certificate probes use the public SNI and system trust, never silently trust the deployment CA', async t => {
  let requests = 0;
  const { config, server } = await fixture(t, (_req, res) => { requests++; res.end('ok'); });
  config.profile.access.publicBaseUrl = `https://launcher.lab.internal:${server.address().port}`;
  config.profile.access.tls = { mode: 'letsencrypt' };
  const result = await probeSiteAccess(config);
  assert.equal(result.code, 'SITE_ACCESS_TLS'); assert.equal(requests, 0);
  config.profile.access.tls.mode = 'private-ca';
  assert.equal((await probeSiteAccess(config)).status, 'healthy'); assert.equal(requests, 1);
});

test('HTTP error, redirect, wrong or oversized body never passes and never leaks response text', async t => {
  let mode = 'error', requests = 0;
  const { config } = await fixture(t, (_req, res) => {
    requests++;
    if (mode === 'error') { res.statusCode = 502; res.end('private-upstream-details'); }
    else if (mode === 'redirect') { res.writeHead(302, { Location: 'https://127.0.0.1/private-path' }); res.end('ok'); }
    else if (mode === 'oversized') res.end('ok' + 'private-raw-detail'.repeat(20));
    else res.end('ok\n');
  });
  for (mode of ['error', 'redirect', 'oversized', 'wrong']) {
    const result = await probeSiteAccess(config);
    assert.equal(result.status, 'failed'); assert.equal(result.code, ['error', 'redirect'].includes(mode) ? 'SITE_ACCESS_HTTP_STATUS' : 'SITE_ACCESS_RESPONSE');
    assert.doesNotMatch(JSON.stringify(result), /private-|502|127\.0\.0\.1/);
  }
  assert.equal(requests, 4, 'redirect is never followed');
});

test('wrong CA and wrong TLS hostname fail strict certificate verification', async t => {
  const { config, caFile } = await fixture(t, (_req, res) => res.end('ok'));
  const other = await certificates();
  await writeFile(caFile, other.ca); config.pki.fingerprint = new X509Certificate(other.ca).fingerprint256;
  assert.equal((await probeSiteAccess(config)).code, 'SITE_ACCESS_TLS');
  await writeFile(caFile, material.ca); config.pki.fingerprint = new X509Certificate(material.ca).fingerprint256;
  config.profile.access.dns.zone = 'wrong.internal';
  assert.equal((await probeSiteAccess(config)).code, 'SITE_ACCESS_TLS');
});

test('timeout bounds a stalled TLS handshake and an HTTP response; Abort cancels promptly', async t => {
  const raw = await fixture(t, null, { raw: true });
  let started = Date.now();
  assert.equal((await probeSiteAccess(raw.config, { timeoutMs: 100 })).code, 'SITE_ACCESS_TIMEOUT');
  assert.ok(Date.now() - started < 2000);
  const stalled = await fixture(t, () => {});
  assert.equal((await probeSiteAccess(stalled.config, { timeoutMs: 100 })).code, 'SITE_ACCESS_TIMEOUT');
  const controller = new AbortController();
  started = Date.now(); const pending = probeSiteAccess(stalled.config, { signal: controller.signal });
  setTimeout(() => controller.abort(new Error('secret-abort-reason')), 50);
  const result = await pending;
  assert.equal(result.code, 'SITE_ACCESS_ABORTED'); assert.ok(Date.now() - started < 2000); assert.doesNotMatch(JSON.stringify(result), /secret/);
  assert.equal((await probeSiteAccess(stalled.config, { signal: controller.signal })).code, 'SITE_ACCESS_ABORTED');
});

test('probe rejects arbitrary target paths and unavailable or replaced deployment CA', async t => {
  const { config, caFile } = await fixture(t, (_req, res) => res.end('ok'));
  config.profile.access.publicBaseUrl += '/other';
  assert.equal((await probeSiteAccess(config)).code, 'SITE_ACCESS_CONFIG');
  config.profile.access.publicBaseUrl = config.profile.access.publicBaseUrl.replace('/other', '');
  config.pki.caFile = join(config.profile.internal.dataDir, 'arbitrary.crt');
  assert.equal((await probeSiteAccess(config)).code, 'SITE_ACCESS_CONFIG');
  config.pki.caFile = caFile; await writeFile(caFile, 'secret-not-a-certificate');
  const result = await probeSiteAccess(config);
  assert.equal(result.code, 'SITE_ACCESS_CA_UNAVAILABLE'); assert.doesNotMatch(JSON.stringify(result), /secret/);
});

test('snapshot retains the last check while refreshing, marks stale evidence and isolates deployments', async t => {
  const { config } = await fixture(t, (_req, res) => res.end('ok'));
  let now = 100, calls = 0; const pending = [];
  const cache = new SiteAccessHealth({ now: () => now, ttlMs: 100,
    probe: (_config, { signal }) => { calls++; return new Promise(resolve => pending.push({ resolve, signal })); } });
  for (let i = 0; i < 10; i++) assert.equal(cache.snapshot(config).status, 'unknown');
  await tick(); assert.equal(calls, 1);
  pending[0].resolve({ status: 'healthy', code: 'SITE_ACCESS_OK' }); await tick();
  const checked = cache.snapshot(config);
  assert.equal(checked.status, 'healthy'); assert.equal(checked.stale, false); assert.equal(checked.checking, false); assert.equal(calls, 1);
  now += 101;
  assert.deepEqual(cache.snapshot(config), { ...checked, checking: true, stale: true }); await tick(); assert.equal(calls, 2);
  assert.deepEqual(cache.snapshot(config), { ...checked, checking: true, stale: true }, 'polling does not reset the last result or its time');
  const changed = structuredClone(config); changed.profile.deploymentId = 'another-owned-deployment';
  assert.equal(cache.snapshot(changed).status, 'unknown'); assert.equal(pending[1].signal.aborted, true); await tick();
  pending[1].resolve({ status: 'healthy', code: 'SITE_ACCESS_OK' }); await tick();
  assert.equal(cache.snapshot(changed).status, 'unknown', 'old request cannot publish into the new deployment');
  assert.equal(cache.snapshot(changed).checkedAt, null);
  pending[2].resolve({ status: 'failed', code: 'SITE_ACCESS_TIMEOUT', message: 'private-raw-error' }); await tick();
  assert.equal(cache.snapshot(changed).status, 'failed'); assert.doesNotMatch(JSON.stringify(cache.snapshot(changed)), /private/);
  const failed = cache.snapshot(changed);
  now += 101; assert.deepEqual(cache.snapshot(changed), { ...failed, checking: true, stale: true }); await tick(); cache.close();
  assert.equal(pending[3].signal.aborted, true); assert.equal(cache.snapshot(changed).status, 'unknown');
  assert.equal(cache.snapshot(changed).checking, false);
  pending[3].resolve({ status: 'healthy', code: 'SITE_ACCESS_OK' }); await tick();
});

test('default refresh interval preserves completed results across slow status polling', async t => {
  const { config } = await fixture(t, (_req, res) => res.end('ok'));
  let now = 100, calls = 0;
  const cache = new SiteAccessHealth({ now: () => now, probe: async () => { calls++; return { status: 'healthy', code: 'SITE_ACCESS_OK' }; } });
  t.after(() => cache.close());
  assert.equal(cache.snapshot(config).checking, true); await tick();
  const first = cache.snapshot(config);
  for (let i = 0; i < 4; i++) { now += 6000; assert.deepEqual(cache.snapshot(config), first); }
  assert.equal(calls, 1);
  now += 6000;
  assert.deepEqual(cache.snapshot(config), { ...first, checking: true, stale: true }); await tick();
  assert.equal(calls, 2); assert.equal(cache.snapshot(config).stale, false);
  assert.notEqual(cache.snapshot(config).checkedAt, first.checkedAt);
});

test('outer deadline completes an unresponsive probe and ignores its late success', async t => {
  const { config } = await fixture(t, (_req, res) => res.end('ok'));
  let resolveProbe, signal;
  const cache = new SiteAccessHealth({ timeoutMs: 30, probe: (_config, options) => {
    signal = options.signal; return new Promise(resolve => { resolveProbe = resolve; });
  } });
  t.after(() => cache.close());
  assert.equal(cache.snapshot(config).checking, true); await tick();
  await new Promise(resolve => setTimeout(resolve, 60));
  const timedOut = cache.snapshot(config);
  assert.equal(timedOut.status, 'failed'); assert.equal(timedOut.code, 'SITE_ACCESS_TIMEOUT');
  assert.equal(timedOut.checking, false); assert.equal(timedOut.stale, false); assert.equal(signal.aborted, true);
  resolveProbe({ status: 'healthy', code: 'SITE_ACCESS_OK' }); await tick();
  assert.deepEqual(cache.snapshot(config), timedOut);
});
