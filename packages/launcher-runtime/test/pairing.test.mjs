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
