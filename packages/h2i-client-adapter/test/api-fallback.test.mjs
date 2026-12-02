import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:https';
import { createServer as createTcpServer } from 'node:net';
import { fixture, setOrigin } from './helpers.mjs';
import { importClientProfile } from '../src/profile.mjs';
import { createPinnedFetch } from '../src/transport.mjs';
import { createApiAddressSelector } from '../src/api-addresses.mjs';

const lookupTo = address => (_name, options, callback) => callback(null, options.all ? [{ address, family: 4 }] : address, 4);
async function server(t, material, listener) {
  const server = createServer({ cert: material.cert, key: material.key }, listener);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return server;
}
const importedFor = (material, port, addresses = ['127.0.0.1']) => {
  const profile = setOrigin(material.profile, `https://api.test.invalid:${port}`);
  profile.config.apiAddresses = addresses; return importClientProfile(profile);
};

test('typed API addresses preserve the origin, relay and immutable profile; reject malformed targets', async t => {
  const f = await fixture(t), original = structuredClone(f.profile), value = structuredClone(f.profile);
  value.config.apiAddresses = ['192.0.2.1', '192.0.2.2'];
  const result = importClientProfile(value);
  assert.deepEqual(result.profile.config.apiAddresses, value.config.apiAddresses);
  assert.equal(result.profile.config.bootstrapApiBaseUrl, original.config.bootstrapApiBaseUrl);
  assert.equal(result.profile.config.domesticRelayHost, original.config.domesticRelayHost);
  assert.ok(Object.isFrozen(result.profile.config.apiAddresses));
  assert.notEqual(result.profileId, importClientProfile(original).profileId);
  for (const targets of [[], ['127.0.0.1', '127.0.0.1'], ['other.invalid'], ['127.0.0.1:443'], ['-oProxyCommand=x'], ['0.1.2.3'], ['224.0.0.1'], Array(9).fill('127.0.0.1')]) {
    const bad = structuredClone(original); bad.config.apiAddresses = targets; assert.throws(() => importClientProfile(bad), /fallback/);
  }
});
test('adapted selector starts with DNS, remembers a successful typed address and resets after failure', () => {
  const selector = createApiAddressSelector(['192.0.2.1', '192.0.2.2']);
  assert.deepEqual(selector.targets(), [null, '192.0.2.1', '192.0.2.2']);
  selector.remember('192.0.2.2'); assert.deepEqual(selector.targets(), ['192.0.2.2', null, '192.0.2.1']);
  selector.forget(); assert.equal(selector.targets()[0], null); assert.throws(() => selector.remember('192.0.2.3'), /Unapproved/);
});
test('real HTTPS fallback retains logical Host/SNI and pinned CA; remembered address avoids DNS retry', async t => {
  const f = await fixture(t, { hostnames: ['api.test.invalid'] }); let requests = 0, lookups = 0;
  const service = await server(t, f, (req, res) => {
    requests++; assert.equal(req.headers.host, `api.test.invalid:${service.address().port}`); assert.equal(req.socket.servername, 'api.test.invalid');
    res.end('{"ok":true}');
  });
  const imported = importedFor(f, service.address().port), fetch = createPinnedFetch(imported, { timeoutMs: 2000, lookup: (...args) => { lookups++; lookupTo('127.0.0.2')(...args); } });
  t.after(() => fetch.close());
  assert.deepEqual(await (await fetch('/')).json(), { ok: true });
  const firstLookups = lookups; assert.ok(firstLookups > 0);
  assert.equal((await fetch('/')).status, 200); assert.equal(lookups, firstLookups); assert.equal(requests, 2);
});
test('fallback never accepts a different CA or a certificate for a different hostname', async t => {
  for (const mismatch of ['ca', 'host']) {
    const f = await fixture(t, { hostnames: ['api.test.invalid'] }), other = await fixture(t, { hostnames: ['other.test.invalid'] }); let requests = 0;
    const service = await server(t, other, (_req, res) => { requests++; res.end('must not reach HTTP'); });
    const material = mismatch === 'host' ? other : f, imported = importedFor(material, service.address().port);
    const fetch = createPinnedFetch(imported, { timeoutMs: 2000, lookup: lookupTo('127.0.0.2') }); t.after(() => fetch.close());
    await assert.rejects(fetch('/'), /certificate|issuer|verify|signature|Hostname|altname/i); assert.equal(requests, 0);
  }
});
test('password writes use credential-free TLS selection and are submitted only once after a lost response', async t => {
  const f = await fixture(t, { hostnames: ['api.test.invalid'] }); let writes = 0;
  const service = await server(t, f, (req, _res) => { writes++; req.resume(); req.on('end', () => req.socket.destroy()); });
  const fetch = createPinnedFetch(importedFor(f, service.address().port, ['127.0.0.1', '127.0.0.2']), { timeoutMs: 2000, lookup: lookupTo('127.0.0.2') }); t.after(() => fetch.close());
  await assert.rejects(fetch('/login', { method: 'POST', body: '{"password":"fixture-only"}' }), /hang up|reset|socket/i);
  assert.equal(writes, 1, 'lost HTTP response must not replay the password/write');
});
test('HTTP denial does not trigger alternate API retries', async t => {
  const f = await fixture(t, { hostnames: ['api.test.invalid'] }); let requests = 0;
  const service = await server(t, f, (_req, res) => { requests++; res.writeHead(401); res.end(); });
  const fetch = createPinnedFetch(importedFor(f, service.address().port), { timeoutMs: 2000, lookup: lookupTo('127.0.0.1') }); t.after(() => fetch.close());
  assert.equal((await fetch('/')).status, 401); assert.equal(requests, 1);
});
test('closing transport cancels a pending credential-free TLS selection without further attempts', async t => {
  const f = await fixture(t, { hostnames: ['api.test.invalid'] }), sockets = new Set();
  const tcp = createTcpServer(socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => tcp.listen(0, '127.0.0.1', resolve)); t.after(() => new Promise(resolve => { for (const socket of sockets) socket.destroy(); tcp.close(resolve); }));
  const fetch = createPinnedFetch(importedFor(f, tcp.address().port), { timeoutMs: 5000, lookup: lookupTo('127.0.0.1') });
  const pending = fetch('/login', { method: 'POST', body: '{}' });
  setTimeout(() => fetch.close(), 25);
  await assert.rejects(pending, /closed/); await assert.rejects(fetch('/'), /closed/);
});
test('a stalled DNS-selected endpoint leaves time for a verified fallback GET', async t => {
  const f = await fixture(t, { hostnames: ['api.test.invalid'] });
  const service = await server(t, f, (_req, res) => res.end('{"ok":true}')), sockets = new Set();
  const stalled = createTcpServer(socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise((resolve, reject) => { stalled.once('error', reject); stalled.listen(service.address().port, '127.0.0.2', resolve); });
  t.after(() => new Promise(resolve => { for (const socket of sockets) socket.destroy(); stalled.close(resolve); }));
  const fetch = createPinnedFetch(importedFor(f, service.address().port), { timeoutMs: 1800, lookup: lookupTo('127.0.0.2') }); t.after(() => fetch.close());
  assert.deepEqual(await (await fetch('/')).json(), { ok: true });
});
test('TLS DELETE retains its complete JSON body and cannot override framing or replay a lost response', async t => {
  const f = await fixture(t, { hostnames: ['api.test.invalid'] }), received = [], expected = '{"name":"fixture-only"}';
  const service = await server(t, f, (req, res) => {
    let body = ''; req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      received.push({ method: req.method, body, length: req.headers['content-length'] });
      if (req.url === '/lost') req.socket.destroy(); else res.end('{"ok":true}');
    });
  });
  const fetch = createPinnedFetch(importedFor(f, service.address().port), { timeoutMs: 2000, lookup: lookupTo('127.0.0.2') }); t.after(() => fetch.close());
  assert.equal((await fetch('/delete', { method: 'DELETE', body: expected })).status, 200);
  assert.deepEqual(received, [{ method: 'DELETE', body: expected, length: String(Buffer.byteLength(expected)) }]);
  await assert.rejects(fetch('/lost', { method: 'DELETE', body: expected }), /hang up|reset|socket/i);
  assert.equal(received.length, 2); assert.equal(received[1].body, expected);
  for (const headers of [{ 'Content-Length': '0' }, { 'Transfer-Encoding': 'chunked' }]) await assert.rejects(fetch('/delete', { method: 'DELETE', body: expected, headers }), /framing/);
  assert.equal(received.length, 2);
});
