import 'reflect-metadata';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig } from '../config.js';
import { MemoryStore } from './memory.js';
import * as domain from './domain.js';
import { SdkGatewayController } from '../modules/sdk-gateway/sdk-gateway.controller.js';
import { LauncherNetworkController } from '../modules/launcher-network/launcher-network.controller.js';
import { MinCaveService } from '../modules/mincave/mincave.service.js';
import { passwordSessionActive } from '../lib/web-session-security.js';
import { mincaveApplications } from '../lib/mincave-workspace.js';
import { mincaveSessionDevice } from '../lib/mincave-devices.js';

const source = (path: string) => import(new URL('../../../../../packages/' + path, import.meta.url).href);
const [{ installNativeDevicePolicy }, { installNativeH2iIdentityPolicy }, { createPairingManager }, { createNativeH2iClient }, { importClientProfile }, { fixture: clientFixture }] = await Promise.all([
  source('launcher-runtime/src/native-device-policy.mjs'), source('launcher-runtime/src/h2i-identity.mjs'),
  source('launcher-runtime/src/pairing.mjs'), source('h2i-client-adapter/src/client.mjs'),
  source('h2i-client-adapter/src/profile.mjs'), source('h2i-client-adapter/test/helpers.mjs')
]);

async function fixture(t: TestContext) {
  const f = await clientFixture(t), profile = JSON.parse(await readFile(new URL('../../../../../packages/launcher-bootstrap/examples/windows-internal.example.json', import.meta.url), 'utf8'));
  profile.deploymentId = 'client-test'; profile.internal.dataDir = f.dir;
  await writeFile(join(f.dir, 'runtime-owner.json'), JSON.stringify({ schemaVersion: 1, deploymentId: profile.deploymentId }));
  const runtime = { profile, secrets: { opsToken: 'fixture-device-ops-secret' } }, config = { ...loadConfig(), environment: 'native-client-test' };
  const store = new MemoryStore(config), members = new Map<string, unknown>();
  // MemoryStore has typed IAM/lease stores but no generic record facade used by the native MinCave adapter.
  Object.assign(store, {
    getRecord: async (kind: string, id: string) => members.get(`${kind}:${id}`),
    upsertRecord: async (kind: string, id: string, value: unknown) => { members.set(`${kind}:${id}`, value); return value; }
  });
  class NativeSdk extends SdkGatewayController {}
  class NativeMinCave extends MinCaveService {}
  let accessChecks = 0, reconciliations = 0, capabilityReady = true;
  const evidence = () => ({ ready: capabilityReady, serviceAccess: capabilityReady ? 'published-services' : null });
  installNativeH2iIdentityPolicy({ SdkGatewayController: NativeSdk, MinCaveService: NativeMinCave, runtime,
    helpers: { passwordSessionActive, mincaveApplications, mincaveSessionDevice } });
  installNativeDevicePolicy({ SdkGatewayController: NativeSdk, runtime, domain,
    checkAccess: async () => evidence(), assertAccess: async () => { accessChecks++; if (!capabilityReady) throw Object.assign(new Error('fixture policy unavailable'), { statusCode: 503 }); return evidence(); },
    reconcile: async () => { reconciliations++; return {}; }, readApplied: async () => ({ ready: true, checkedAt: new Date().toISOString() }) });
  const sdk = new NativeSdk(store, {} as never), mincave = new NativeMinCave(config, store), network = new LauncherNetworkController(store, config);
  const manager = await createPairingManager(runtime, { exportProfile: async () => f.profile,
    deviceRequest: async (_runtime: unknown, path: string, { body, headers }: any) => {
      assert.equal(path, '/internal/v1/native-device/access');
      try { return { status: 200, value: await sdk.nativeDeviceAccess(body, headers['x-mx-ops-token']) }; }
      catch (error: any) { return { status: error.statusCode ?? error.getStatus?.() ?? 503, value: {} }; }
    } });
  const client = createNativeH2iClient({ imported: importClientProfile(f.profile), wireguard: {},
    core: { createLauncherClient: () => ({}), createLauncherNetworkSession: () => { throw new Error('No real network in authentication test'); }, routePlanFromSnapshot: () => ({}) },
    fetchImpl: async (url: string, options: any) => {
      assert.equal(new URL(url).pathname, '/internal/v1/mincave/session');
      try { const value = await mincave.session(options.headers.authorization, JSON.parse(options.body)); return { ok: true, status: 200, json: async () => value }; }
      catch (error: any) { return { ok: false, status: error.statusCode ?? error.getStatus?.() ?? 503, json: async () => ({}) }; }
    } });
  return { f, runtime, sdk, store, network, manager, client, accessChecks: () => accessChecks, reconciliations: () => reconciliations,
    disableCapability: () => { capabilityReady = false; } };
}

test('real Core device credentials reach the client as restricted sessions and rotation revokes tokens plus capability-owned leases', async t => {
  const f = await fixture(t), rotated = await f.manager.rotateDevice();
  const input = { schemaVersion: 2, kind: 'native-device', deviceCode: rotated.deviceCode, password: rotated.password };
  const session = await f.manager.exchangeDevice(input), token = session.token;
  assert.equal(token.auth_provider, 'native-device'); assert.deepEqual(token.principal.roles, ['qp-native-device']); assert.deepEqual(token.principal.scopes, ['auth.read']);
  const view = await f.client.authenticateDeviceSession(token);
  assert.equal(view.authKind, 'device'); assert.equal(view.authenticated, true); assert.equal(view.network, null); assert.equal(view.access.canManage, false);
  assert.equal(JSON.stringify(view).includes(token.access_token), false);
  const userId = token.principal.userId, capability = 'mxlc1.' + 'c'.repeat(43);
  assert.equal(f.store.getUserCenterUser(userId)?.credential.hasPassword, false);
  const body = { appId: 'mx-h2i', productId: 'mx-h2i', mode: 'standalone', identityKind: 'user', leaseProfile: 'employee',
    installId: 'device-contract-install', deviceId: 'device-contract-device', userId, publicKey: 'A'.repeat(43) + '=' };
  const enrolled = await f.network.enrollLease(`Bearer ${token.access_token}`, body, undefined, capability, '198.51.100.1');
  assert.equal(enrolled.lease.status, 'active');
  await assert.rejects(f.network.enrollLease(`Bearer ${token.access_token}`, { ...body, appId: 'luopan', productId: 'luopan', publicKey: 'B'.repeat(43) + '=' }, undefined, 'mxlc1.' + 'd'.repeat(43), '198.51.100.1'));
  const before = f.reconciliations(); await f.manager.rotateDevice(); assert.ok(f.reconciliations() > before);
  assert.equal(f.store.introspectToken({ token: token.access_token, audience: 'mx-sdk' }).active, false);
  assert.equal(f.store.getLauncherNetworkLease(enrolled.lease.leaseId)?.status, 'released');
  await assert.rejects(f.network.syncDomesticPeer(enrolled.lease.leaseId, undefined, capability));
  await assert.rejects(f.client.refreshAccess()); assert.equal(f.client.state().authenticated, false);
  await assert.rejects(f.manager.exchangeDevice(input), { code: 'DEVICE_ACCESS_REJECTED' });
});

test('device session expiry defeats capability-only access and failed passwords stop before further SSH checks', async t => {
  const f = await fixture(t), credential = await f.manager.rotateDevice();
  const input = { schemaVersion: 2, kind: 'native-device', deviceCode: credential.deviceCode, password: credential.password };
  const { token } = await f.manager.exchangeDevice(input), user = f.store.getUserCenterUser(token.principal.userId)!;
  const capability='mxlc1.'+'e'.repeat(43);
  const enrolled=await f.network.enrollLease(`Bearer ${token.access_token}`,{appId:'mx-h2i',productId:'mx-h2i',mode:'standalone',identityKind:'user',leaseProfile:'employee',
    installId:'expired-device-install',deviceId:'expired-device',userId:user.userId,publicKey:'C'.repeat(43)+'='},undefined,capability,'198.51.100.2');
  t.mock.timers.enable({apis:['Date'],now:Date.parse(user.nativeDevice!.accessExpiresAt)+1});
  assert.equal(f.store.introspectToken({ token: token.access_token, audience: 'mx-sdk' }).active, false);
  assert.equal(f.store.getLauncherNetworkLease(enrolled.lease.leaseId)?.status,'active','long lease alone cannot authorize an expired device session');
  await assert.rejects(f.network.syncDomesticPeer(enrolled.lease.leaseId,undefined,capability));
  await assert.rejects(f.client.authenticateDeviceSession(token));
  for (let attempt = 0; attempt < 21; attempt++) await assert.rejects(f.manager.exchangeDevice({ ...input, password: 'wrong-password' }));
  const checks = f.accessChecks(); await assert.rejects(f.manager.exchangeDevice({ ...input, password: 'another-wrong-password' }), { code: 'DEVICE_ACCESS_RATE_LIMITED' });
  assert.equal(f.accessChecks(), checks, 'exhausted deployment budget must not start another SSH capability request');
});

test('missing service isolation capability prevents device credential activation', async t => {
  const f = await fixture(t); f.disableCapability();
  await assert.rejects(f.manager.rotateDevice(), { code: 'DEVICE_ACCESS_UNAVAILABLE' });
  assert.equal((await f.manager.get()).deviceAccess.active, false); assert.equal(f.store.listUserCenterUsers().some(user => user.nativeDevice), false);
});
