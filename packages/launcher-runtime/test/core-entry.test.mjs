import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { assertReviewedSource, installNativePolicy, reviewedSourceHashes, canonicalReviewedSourceHashes, skippedSeedMethods } from '../src/native-policy.mjs';
import { sourceAuditAlgorithm, sourceTextHash } from '../src/source-audit.mjs';
import { verifyNativeCore } from '../src/core-entry.mjs';

async function fixture(t, users = []) {
  const directory = await mkdtemp(join(tmpdir(), 'launcher-native-policy-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const writes = [], calls = [];
  class PostgresStore {
    config = { siteId: 'fresh-internal' };
    async bootstrapUserCenter() { throw new Error('Legacy bootstrap must never run'); }
    async upsertRecord(...args) { writes.push(args); return args[2]; }
    async listUserCenterUsers() { return users; }
    async listUserCenterRoles() { return [{ roleId: 'mx-admin' }]; }
    async createUserCenterUser(input) {
      calls.push({ ...input });
      const user = { ...input, status: 'active', credential: { hasPassword: true } };
      delete user.password;
      users.push(user);
      return user;
    }
  }
  for (const name of skippedSeedMethods) PostgresStore.prototype[name] = async () => { throw new Error(`Legacy seed ran: ${name}`); };
  class LauncherNetworkController { onModuleInit() { throw new Error('Old network timers must never run'); } }
  const domain = {
    builtinUserCenterTenant: () => ({ tenantId: 'tenant_default' }),
    builtinUserCenterOrg: () => ({ orgId: 'org_default' }),
    builtinUserCenterRoles: () => [{ roleId: 'mx-admin' }, { roleId: 'mx-user' }],
    createBootstrapResult: (roles, users, serviceAccounts) => ({ roles, users, serviceAccounts })
  };
  const runtime = { secrets: { adminUserId: 'usr_fresh_admin', adminAccount: 'local-owner' }, bootstrapAdminFile: join(directory, 'initial-admin.json') };
  return { directory, writes, calls, users, PostgresStore, LauncherNetworkController, domain, runtime };
}

test('native startup seeds only generic IAM and the chosen administrator, then consumes its initial password file', async t => {
  const setup = await fixture(t);
  await writeFile(setup.runtime.bootstrapAdminFile, JSON.stringify({ password: 'test-only-long-password' }));
  installNativePolicy(setup);
  const store = new setup.PostgresStore();
  const result = await store.bootstrapUserCenter();
  assert.equal(setup.calls.length, 1);
  assert.equal(setup.calls[0].userId, 'usr_fresh_admin');
  assert.equal(setup.calls[0].password, 'test-only-long-password');
  assert.deepEqual([...new Set(setup.writes.map(row => row[0]))], ['iam-tenant', 'iam-org', 'iam-role']);
  assert.equal(result.users.length, 1);
  assert.deepEqual(result.serviceAccounts, []);
  await assert.rejects(readFile(setup.runtime.bootstrapAdminFile), { code: 'ENOENT' });
  for (const name of skippedSeedMethods) await store[name]();
  new setup.LauncherNetworkController().onModuleInit();
  await store.bootstrapUserCenter();
  assert.equal(setup.calls.length, 1, 'a restart must not reset the existing administrator password');
});

test('missing first-run password refuses initialization before any seed writes', async t => {
  const setup = await fixture(t);
  installNativePolicy(setup);
  await assert.rejects(new setup.PostgresStore().bootstrapUserCenter(), /password is required before Core can listen/);
  assert.deepEqual(setup.writes, []);
  assert.deepEqual(setup.calls, []);
});

test('native Core consumes an eight-character initial password and rejects seven before seeding', async t => {
  const setup=await fixture(t);installNativePolicy(setup);
  await writeFile(setup.runtime.bootstrapAdminFile,JSON.stringify({password:'seven77'}));
  const store=new setup.PostgresStore();
  await assert.rejects(store.bootstrapUserCenter(),/password is required/);
  assert.equal(setup.writes.length,0);
  await writeFile(setup.runtime.bootstrapAdminFile,JSON.stringify({password:'eight888'}));
  await store.bootstrapUserCenter();assert.equal(setup.calls[0].password,'eight888');
});

test('existing administrator never replays a leftover password file', async t => {
  const setup = await fixture(t, [{ userId: 'usr_fresh_admin', account: 'local-owner', status: 'active', roleIds: ['mx-admin'], credential: { hasPassword: true } }]);
  await writeFile(setup.runtime.bootstrapAdminFile, 'invalid JSON: must not be parsed or used');
  installNativePolicy(setup);
  await new setup.PostgresStore().bootstrapUserCenter();
  assert.deepEqual(setup.calls, []);
  await assert.rejects(readFile(setup.runtime.bootstrapAdminFile), { code: 'ENOENT' });
});

test('failed administrator persistence retains first-run material and refuses startup', async t => {
  const setup = await fixture(t);
  setup.PostgresStore.prototype.createUserCenterUser = async () => { throw new Error('simulated database failure'); };
  await writeFile(setup.runtime.bootstrapAdminFile, JSON.stringify({ password: 'test-only-long-password' }));
  installNativePolicy(setup);
  await assert.rejects(new setup.PostgresStore().bootstrapUserCenter(), /database failure/);
  assert.equal(JSON.parse(await readFile(setup.runtime.bootstrapAdminFile, 'utf8')).password, 'test-only-long-password');
});

test('hook and administrator drift fail without running legacy bootstrap', async t => {
  const broken = await fixture(t);
  delete broken.PostgresStore.prototype.registerBuiltinDns;
  assert.throws(() => installNativePolicy(broken), /hook is missing/);
  const inconsistent = await fixture(t, [{ userId: 'usr_fresh_admin', account: 'local-owner', status: 'disabled', roleIds: ['mx-admin'], credential: { hasPassword: true } }]);
  installNativePolicy(inconsistent);
  await assert.rejects(new inconsistent.PostgresStore().bootstrapUserCenter(), /refusing to reset credentials/);
  assert.deepEqual(inconsistent.writes, []);
  assert.deepEqual(inconsistent.calls, []);
});

function manifestSource() {
  return { revision: '300dc06cedf6087911bc6e80ba2f452866764c51', inputs: Object.entries(reviewedSourceHashes).map(([path, sha256]) => ({ path: `electron-dock/mx-launcher/server/src/${path}`, sha256 })) };
}

test('reviewed source fingerprint rejects changed startup code even with the same Git revision', () => {
  const manifest = { schemaVersion: 1, kind: 'launcher-core-runtime', source: manifestSource() };
  assertReviewedSource(manifest);
  manifest.source.inputs[0].sha256 = '0'.repeat(64);
  assert.throws(() => assertReviewedSource(manifest), /source changed/);
});

test('canonical hook fingerprints match maintained sources and reject changed code or ambiguous evidence', async () => {
  const inputs = [];
  for (const [path, expected] of Object.entries(canonicalReviewedSourceHashes)) {
    const bytes = await readFile(new URL(`../../../architecture/mx-launcher/server/src/${path}`, import.meta.url));
    assert.equal(sourceTextHash(bytes), expected, path);
    inputs.push({ path: `architecture/mx-launcher/server/src/${path}`, sha256: sourceTextHash(bytes) });
  }
  const source = { layout: 'architecture/mx-launcher', auditAlgorithm: sourceAuditAlgorithm, revision: 'a'.repeat(40), inputs };
  const manifest = { schemaVersion: 1, kind: 'launcher-core-runtime', source };
  assertReviewedSource(manifest);
  assert.throws(() => assertReviewedSource({ ...manifest, source: { ...source, auditAlgorithm: 'ignore-whitespace' } }), /unsupported/);
  source.inputs.push(source.inputs[0]);
  assert.throws(() => assertReviewedSource(manifest), /source changed/);
  source.inputs.pop();
  source.inputs[0].sha256 = '0'.repeat(64);
  assert.throws(() => assertReviewedSource(manifest), /source changed/);
});

test('compiled artifact tampering is detected before import', async t => {
  const { directory } = await fixture(t);
  const files = [];
  for (const path of ['dist/src/index.js', 'dist/src/store/postgres.js', 'dist/src/store/domain.js', 'dist/src/modules/launcher-network/launcher-network.controller.js']) {
    const content = 'export {};\n';
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), content);
    files.push({ path, sha256: createHash('sha256').update(content).digest('hex') });
  }
  await writeFile(join(directory, 'core-manifest.json'), JSON.stringify({ schemaVersion: 1, kind: 'launcher-core-runtime', source: manifestSource(), files }));
  assert.equal(await verifyNativeCore(directory), directory);
  await writeFile(join(directory, 'dist/src/index.js'), 'export {};\r\n');
  await assert.rejects(verifyNativeCore(directory), /artifact changed/, 'source EOL normalization must never relax installed artifact checks');
  await writeFile(join(directory, 'dist/src/index.js'), 'throw new Error("must not execute");');
  await assert.rejects(verifyNativeCore(directory), /artifact changed/);
});
