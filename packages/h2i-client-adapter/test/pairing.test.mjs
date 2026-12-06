import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createServer } from 'node:https';
import { pairClientProfile, pairDeviceSession } from '../src/pairing.mjs';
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

test('device pairing uses a distinct versioned exchange and keeps its session separate from the normalized public profile',async t=>{
  const f=await fixture(t),origin='https://pair.example.com';setOrigin(f.profile,origin);let submitted,options;
  const token={auth_provider:'native-device',access_token:'not-a-profile-field'};let returned={schemaVersion:2,kind:'native-device-session',accessScope:'published-services',profile:f.profile,token};
  const request=(_url,settings,callback)=>{options=settings;const req=new EventEmitter();req.destroy=()=>{};req.end=text=>{submitted=JSON.parse(text);const response=new PassThrough();response.statusCode=200;callback(response);response.end(JSON.stringify(returned));};return req;};
  const input={origin,deviceCode:'123 456 789',password:'123456789012'},paired=await pairDeviceSession(input,{request});
  assert.deepEqual(submitted,{schemaVersion:2,kind:'native-device',deviceCode:'123456789',password:input.password});assert.equal(options.rejectUnauthorized,true);assert.equal(options.ca,undefined);
  assert.equal(paired.token.access_token,token.access_token);assert.equal(JSON.stringify(paired.imported).includes(token.access_token),false);assert.equal(paired.imported.profile.trust.publicTls,'system');
  returned=f.profile;await assert.rejects(pairDeviceSession(input,{request}),/受限设备密码访问/);
});

test('device pairing permits only a previously imported CA for a private HTTPS entry and rejects changed identity',async t=>{
  const f=await fixture(t),server=createServer({key:f.key,cert:f.cert},(_req,res)=>res.end(JSON.stringify({schemaVersion:2,kind:'native-device-session',accessScope:'published-services',profile:f.profile,token:{auth_provider:'native-device'}})));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);}));
  const origin=`https://127.0.0.1:${server.address().port}`;setOrigin(f.profile,origin);const imported=importClientProfile(f.profile),input={origin,deviceCode:'123456789',password:'123456789012'};
  await assert.rejects(pairDeviceSession(input),/可信 HTTPS/);const paired=await pairDeviceSession(input,{imported});assert.equal(paired.imported.profile.trust.publicTls,'deployment-ca');
  f.profile.deploymentId='another';await assert.rejects(pairDeviceSession(input,{imported}),/部署或证书/);
});
