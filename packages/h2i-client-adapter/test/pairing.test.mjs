import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createServer } from 'node:https';
import { pairClientProfile } from '../src/pairing.mjs';
import { importClientProfile } from '../src/profile.mjs';
import { createPinnedFetch } from '../src/transport.mjs';
import { fixture, setOrigin } from './helpers.mjs';

test('pairing sends secrets once in HTTPS POST, validates the profile and uses public trust only after verification', async t => {
  const f = await fixture(t), origin = 'https://pair.example.com'; setOrigin(f.profile, origin);
  let submitted, optionsSeen, urlSeen;
  const request = (url, options, callback) => {
    optionsSeen = options; urlSeen = url;
    const req = new EventEmitter(); req.destroy = () => {};
    req.end = text => { submitted = JSON.parse(text); const response = new PassThrough(); response.statusCode = 200; callback(response); response.end(JSON.stringify(f.profile)); };
    return req;
  };
  const paired = await pairClientProfile({ origin, deviceCode: '123 456 789', password: '12345678' }, { request });
  assert.equal(optionsSeen.rejectUnauthorized, true); assert.equal(optionsSeen.ca, undefined); assert.equal(optionsSeen.method, 'POST');
  assert.equal(urlSeen.href, origin + '/native-pairing/exchange'); assert.deepEqual(submitted, { deviceCode: '123456789', password: '12345678' });
  assert.equal(paired.profile.trust.publicTls, 'system'); assert.equal(paired.caPem.trim(), f.ca.trim());
  await assert.rejects(pairClientProfile({ origin: 'http://pair.example.com', deviceCode: '123456789', password: '12345678' }, { request }), /HTTPS/);
  setOrigin(f.profile, 'https://other.invalid');
  await assert.rejects(pairClientProfile({ origin, deviceCode: '123456789', password: '12345678' }, { request }), /不属于/);
});

test('pairing and public-TLS profile reject a self-signed server; the existing private-CA import still works', async t => {
  const f = await fixture(t), server = createServer({ key: f.key, cert: f.cert }, (_req, res) => res.end('{}'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = `https://127.0.0.1:${server.address().port}`; setOrigin(f.profile, origin);
  await assert.rejects(pairClientProfile({ origin, deviceCode: '123456789', password: '12345678' }), /可信 HTTPS/);
  const privateFetch = createPinnedFetch(importClientProfile(f.profile)); t.after(() => privateFetch.close());
  assert.equal((await privateFetch('/')).status, 200);
  const publicFetch = createPinnedFetch(importClientProfile({ ...f.profile, trust: { ...f.profile.trust, publicTls: 'system' } })); t.after(() => publicFetch.close());
  await assert.rejects(publicFetch('/'), /certificate|issuer|verify|signature/i);
});

test('pairing refuses redirects without following them', async () => {
  let calls = 0;
  const request = (_url, _options, callback) => {
    calls++; const req = new EventEmitter(); req.destroy = () => {};
    req.end = () => { const response = new PassThrough(); response.statusCode = 302; callback(response); response.end('{}'); }; return req;
  };
  await assert.rejects(pairClientProfile({ origin: 'https://pair.example.com', deviceCode: '123456789', password: '12345678' }, { request }), /不可用/);
  assert.equal(calls, 1);
});
