import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createPairingManager } from '../src/pairing.mjs';
import { createNativePairingHandler } from '../src/native-pairing-api.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'qp-pairing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'runtime-owner.json'), JSON.stringify({ schemaVersion: 1, deploymentId: 'pair-test' }));
  const runtime = { profile: { deploymentId: 'pair-test', internal: { dataDir: root }, access: { publicBaseUrl: 'https://pair.example.com' } }, secrets: { opsToken: 'k'.repeat(32) } };
  let time = 1000000;
  const options = { now: () => time, exportProfile: async () => ({ publicProfile: true }) };
  return { root, runtime, options, manager: await createPairingManager(runtime, options), advance: value => { time += value; } };
}

test('pairing persists a stable device ID, stores no plaintext password and atomically consumes one invitation', async t => {
  const f = await fixture(t), initial = await f.manager.get(), invite = await f.manager.create();
  assert.equal(initial.active, false); assert.match(invite.deviceCode, /^\d{9}$/); assert.match(invite.password, /^\d{8}$/);
  assert.equal(invite.deviceCode, initial.deviceCode);
  const saved = await readFile(join(f.root, 'services', 'pairing.json'), 'utf8');
  assert.ok(!saved.includes(invite.password)); assert.equal((await f.manager.get()).password, undefined);
  const results = await Promise.allSettled([f.manager.exchange(invite), f.manager.exchange({ deviceCode: invite.deviceCode, password: invite.password })]);
  // Unknown fields are rejected and consume an attempt; the exact request succeeds.
  assert.equal(results[0].status, 'rejected'); assert.equal(results[1].status, 'fulfilled');
  const restarted = await createPairingManager(f.runtime, f.options);
  assert.equal((await restarted.get()).deviceCode, initial.deviceCode); assert.equal((await restarted.get()).active, false);
  await assert.rejects(restarted.exchange({ deviceCode: invite.deviceCode, password: invite.password }), { code: 'PAIRING_REJECTED' });
});

test('persistent attempt budget cannot be reset by restart, wrong device ID or source address', async t => {
  const f = await fixture(t), invite = await f.manager.create();
  for (let attempt = 0; attempt < 5; attempt++) {
    const manager = await createPairingManager(f.runtime, f.options);
    await assert.rejects(manager.exchange({ deviceCode: '000000000', password: invite.password }), { code: 'PAIRING_REJECTED' });
  }
  assert.equal((await f.manager.get()).remainingAttempts, 0);
  await assert.rejects(f.manager.exchange({ deviceCode: invite.deviceCode, password: invite.password }), { code: 'PAIRING_REJECTED' });
  const fresh = await f.manager.create();
  assert.equal(fresh.remainingAttempts, 5); await f.manager.revoke();
  await assert.rejects(f.manager.exchange({ deviceCode: fresh.deviceCode, password: fresh.password }), { code: 'PAIRING_REJECTED' });
});

test('expires after ten minutes and only one of two simultaneous correct exchanges succeeds', async t => {
  const f = await fixture(t), expired = await f.manager.create(); f.advance(600000);
  await assert.rejects(f.manager.exchange({ deviceCode: expired.deviceCode, password: expired.password }), { code: 'PAIRING_REJECTED' });
  const fresh = await f.manager.create(), request = { deviceCode: fresh.deviceCode, password: fresh.password };
  const results = await Promise.allSettled([f.manager.exchange(request), f.manager.exchange(request)]);
  assert.equal(results.filter(value => value.status === 'fulfilled').length, 1);
  assert.deepEqual(results.find(value => value.status === 'fulfilled').value, { publicProfile: true });
});

test('management requires authorization and browser origins cannot submit public pairing secrets', async t => {
  const f = await fixture(t); let authorized = 0;
  const handler = await createNativePairingHandler(f.runtime, { manager: async () => f.manager, authorize: async () => { authorized++; throw Object.assign(new Error('需要登录'), { status: 401, code: 'ADMIN_LOGIN_REQUIRED' }); } });
  async function call(url, method, headers = {}, value) {
    const req = new PassThrough(); Object.assign(req, { url, method, headers, socket: { remoteAddress: '127.0.0.1' } });
    let status, body, responseHeaders;
    const res = { writeHead(code, fields) { status = code; responseHeaders = fields; }, end(text) { body = JSON.parse(text); } };
    req.end(value === undefined ? '' : JSON.stringify(value)); await handler(req, res); return { status, body, headers: responseHeaders };
  }
  assert.equal((await call('/admin-api/native/pairing', 'POST', { 'content-type': 'application/json' }, {})).status, 401);
  assert.equal(authorized, 1);
  const local = { 'content-type': 'application/json', host: 'pair.example.com', 'x-qp-native-console-key': f.runtime.secrets.opsToken };
  const created = await call('/admin-api/native/pairing', 'POST', local, {});
  assert.equal(created.status, 201); assert.equal(created.headers['Cache-Control'], 'no-store');
  const input = { deviceCode: created.body.deviceCode, password: created.body.password };
  assert.equal((await call('/native-pairing/exchange', 'POST', { 'content-type': 'application/json', origin: 'https://evil.invalid' }, input)).status, 403);
  assert.equal((await call('/native-pairing/exchange', 'POST', { 'content-type': 'application/json' }, input)).status, 200);
});

test('persistent device access delegates only to fixed Core, preserves a rotated password while peer cleanup is pending and never stores it',async t=>{
  const f=await fixture(t),calls=[];let current={schemaVersion:2,kind:'native-device-access',active:false,credentialVersion:0,updatedAt:null,accessScope:'published-services'};
  const request=async(runtime,path,options)=>{calls.push({runtime,path,options});const {action,deviceCode}=options.body;
    if(action==='rotate')current={...current,deviceCode,active:true,credentialVersion:current.credentialVersion+1,updatedAt:new Date().toISOString(),peerRevocation:{status:'pending'}};
    if(action==='revoke')current={...current,active:false,peerRevocation:{status:'passed'}};
    if(action==='authenticate')return {status:200,value:{accessScope:'published-services',token:{auth_provider:'native-device',access_token:'fixture-session-secret'}}};
    return {status:200,value:{...current,deviceCode,...(action==='rotate'?{password:'123456789012'}:{}),internalSecret:'must-not-render'}};
  };
  const manager=await createPairingManager(f.runtime,{...f.options,deviceRequest:request}),legacy=await manager.create(),rotated=await manager.rotateDevice();
  assert.equal(rotated.password,'123456789012');assert.equal(rotated.peerRevocation.status,'pending');assert.equal(rotated.requiresAccountLogin,false);assert.equal(rotated.internalSecret,undefined);
  const disk=await readFile(join(f.root,'services','pairing.json'),'utf8');assert.equal(disk.includes(rotated.password),false);assert.equal(JSON.parse(disk).invitation,null);
  await assert.rejects(manager.exchange({deviceCode:legacy.deviceCode,password:legacy.password}),{code:'PAIRING_REJECTED'});
  const restarted=await createPairingManager(f.runtime,{...f.options,deviceRequest:request}),status=await restarted.get();assert.equal(status.deviceAccess.deviceCode,legacy.deviceCode);assert.equal(status.deviceAccess.active,true);assert.equal(status.deviceAccess.password,undefined);
  const session=await restarted.exchangeDevice({schemaVersion:2,kind:'native-device',deviceCode:legacy.deviceCode,password:rotated.password});assert.equal(session.kind,'native-device-session');assert.equal(session.token.access_token,'fixture-session-secret');assert.deepEqual(session.profile,{publicProfile:true});
  assert.equal((await restarted.revokeDevice()).active,false);
  for(const call of calls){assert.equal(call.path,'/internal/v1/native-device/access');assert.equal(call.options.headers['x-mx-ops-token'],f.runtime.secrets.opsToken);assert.equal(call.options.body.deploymentId,f.runtime.profile.deploymentId);}
});

test('wrong device identifiers reach the same Core budget and backend errors cannot leak secrets or grant access',async t=>{
  const f=await fixture(t),seen=[];let status=429;
  const manager=await createPairingManager(f.runtime,{...f.options,deviceRequest:async(_runtime,_path,{body})=>{seen.push(body);return {status,value:{message:'private backend material',token:{auth_provider:'native-device'}}};}});
  await assert.rejects(manager.exchangeDevice({schemaVersion:2,kind:'native-device',deviceCode:'wrong-code',password:'wrong'}),error=>error.code==='DEVICE_ACCESS_RATE_LIMITED'&&!error.message.includes('private'));
  assert.equal(seen[0].deviceCode,'wrong-code');status=503;
  const unavailable=await manager.get();assert.equal(unavailable.deviceAccess.available,false);assert.equal(JSON.stringify(unavailable).includes('private'),false);
  await assert.rejects(manager.rotateDevice(),{code:'DEVICE_ACCESS_UNAVAILABLE'});
});

test('versioned API separates device credential actions from legacy invitations and still rejects browser and unauthorized callers',async t=>{
  const f=await fixture(t),calls=[];
  const methods={get:async()=>({}),create:async()=>{calls.push('legacy-create');return {};},revoke:async()=>{calls.push('legacy-revoke');return {};},
    rotateDevice:async()=>{calls.push('device-rotate');return {password:'123456789012',peerRevocation:{status:'pending'}};},revokeDevice:async()=>{calls.push('device-revoke');return {};},
    exchangeDevice:async input=>{calls.push(input);return {token:{access_token:'fixture'}};}};
  const handler=await createNativePairingHandler(f.runtime,{manager:async()=>methods,authorize:async()=>{throw Object.assign(new Error('需要登录'),{status:401,code:'ADMIN_LOGIN_REQUIRED'});}});
  async function request(path,method,headers={},value){const req=new PassThrough();Object.assign(req,{url:path,method,headers,socket:{remoteAddress:'127.0.0.1'}});let status,result;const res={writeHead(value){status=value;},end(value){result=JSON.parse(value);}};req.end(value===undefined?'':JSON.stringify(value));await handler(req,res);return {status,result};}
  const management='/admin-api/native/pairing',mode={schemaVersion:2,kind:'native-device'},local={'content-type':'application/json',host:'pair.example.com','x-qp-native-console-key':f.runtime.secrets.opsToken};
  assert.equal((await request(management,'POST',{'content-type':'application/json'},mode)).status,401);assert.deepEqual(calls,[]);
  const rotated=await request(management,'POST',local,mode);assert.equal(rotated.status,201);assert.equal(rotated.result.password,'123456789012');assert.equal(rotated.result.peerRevocation.status,'pending');
  assert.equal((await request(management,'DELETE',local,mode)).status,200);assert.equal((await request(management,'DELETE',local)).status,200);
  assert.deepEqual(calls,['device-rotate','device-revoke','legacy-revoke']);
  const input={...mode,deviceCode:'123456789',password:'123456789012'};assert.equal((await request('/native-pairing/exchange','POST',{'content-type':'application/json',cookie:'x=y'},input)).status,403);
  assert.equal((await request('/native-pairing/exchange','POST',{'content-type':'application/json'},input)).status,200);assert.deepEqual(calls.at(-1),input);
});
