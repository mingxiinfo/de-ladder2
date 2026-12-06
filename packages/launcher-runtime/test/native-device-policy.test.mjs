import test from 'node:test';
import assert from 'node:assert/strict';
import { installNativeDevicePolicy } from '../src/native-device-policy.mjs';

function fixture({ ready = true, applied = true, hungReconcile = false } = {}) {
  let time = 0, checks = 0, attempts = 0, reconciles = 0;
  const calls = [], metadata = { schemaVersion: 2, kind: 'native-device-access', deviceCode: '123456789', active: true,
    accessScope: 'published-services', password: '123456789012', credentialVersion: 1 };
  class Sdk {
    store = { nativeDeviceAccess: async body => { calls.push(body); return metadata; },
      consumeAuthenticationRateLimits: async () => [{ allowed: ++attempts <= 20 }] };
    nativeDeviceAccess() { throw new Error('Generic Core cannot serve native access'); }
  }
  installNativeDevicePolicy({ SdkGatewayController: Sdk, runtime: { secrets: { opsToken: 'fixture-ops-only' }, profile: { deploymentId: 'fixture' } },
    checkAccess: async () => ({ ready, serviceAccess: ready ? 'published-services' : null }),
    assertAccess: async () => { checks++; if (!ready) throw Object.assign(new Error('upgrade required'), { statusCode: 503 }); return { ready, serviceAccess: 'published-services' }; },
    reconcile: async () => hungReconcile ? new Promise(() => {}) : ({ generation: String(++reconciles) }), readApplied: async () => ({ ready: applied }),
    revocationTimeoutMs: hungReconcile ? 10 : 12_000,
    now: () => time, pause: async ms => { time += ms; } });
  return { sdk: new Sdk(), metadata, calls, checks: () => checks, reconciles: () => reconciles,
    input: { action: 'rotate', deploymentId: 'fixture', deviceCode: '123456789' } };
}

test('native device management rejects foreign deployments and missing ops proof before any mutation', async () => {
  const f = fixture();
  for (const [body, token] of [[f.input, undefined], [{ ...f.input, deploymentId: 'foreign' }, 'fixture-ops-only'],
    [{ ...f.input, password: 'unexpected' }, 'fixture-ops-only'], [{ ...f.input, endpoint: 'foreign' }, 'fixture-ops-only']])
    await assert.rejects(f.sdk.nativeDeviceAccess(body, token));
  assert.equal(f.calls.length, 0); assert.equal(f.checks(), 0);
});

test('old or unconfirmed firewall cannot enable device passwords or issue authentication', async () => {
  const f = fixture({ ready: false });
  await assert.rejects(f.sdk.nativeDeviceAccess(f.input, 'fixture-ops-only'), /upgrade required/);
  await assert.rejects(f.sdk.nativeDeviceAccess({ ...f.input, action: 'authenticate', password: '123456789012' }, 'fixture-ops-only'), /upgrade required/);
  assert.equal(f.calls.length, 0);
  const revoked = await f.sdk.nativeDeviceAccess({ ...f.input, action: 'revoke' }, 'fixture-ops-only');
  assert.equal(revoked.ready, false, 'revocation remains usable during firewall failure');
});

test('rotation retains its new password when peer removal is pending and status can retry reconciliation', async () => {
  const f = fixture({ applied: false });
  const result = await f.sdk.nativeDeviceAccess(f.input, 'fixture-ops-only');
  assert.equal(result.password, '123456789012'); assert.equal(result.peerRevocation.status, 'pending');
  assert.equal(f.calls.length, 1, 'pending network cleanup never repeats credential rotation');
  assert.ok(f.reconciles() >= 2, 'a prior reconciliation cannot be mistaken for the post-transaction generation');
});

test('persistent preflight budget rejects attempts before expensive remote firewall checks', async () => {
  const f = fixture({ ready: false });
  const input = { ...f.input, action: 'authenticate', password: '000000000000' };
  for (let i = 0; i < 20; i++) await assert.rejects(f.sdk.nativeDeviceAccess(input, 'fixture-ops-only'), /upgrade required/);
  await assert.rejects(f.sdk.nativeDeviceAccess(input, 'fixture-ops-only'), { statusCode: 429 });
  assert.equal(f.checks(), 20); assert.equal(f.calls.length, 0);
});

test('a hung post-commit reconciliation returns pending without discarding or repeating the new password', async () => {
  const f = fixture({ hungReconcile: true });
  const result = await f.sdk.nativeDeviceAccess(f.input, 'fixture-ops-only');
  assert.equal(result.password, '123456789012'); assert.equal(result.peerRevocation.status, 'pending');
  assert.equal(f.calls.length, 1);
});
