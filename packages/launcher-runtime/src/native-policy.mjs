import { lstat, readFile, realpath, unlink } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

export const nativePolicyVersion = 1;
// Hooks are reviewed against these exact source inputs, including the startup path.
// A different HEAD or a changed worktree must be reviewed before this adapter is used.
export const reviewedSourceHashes = Object.freeze({
  'app.module.ts': 'beeca9d176c3fb712f321a23fccebdcf39cf3b3e9dd6e61dabe97454d4625041',
  'config.ts': 'c891daa72aaf9d97df05516f9929f95fe93a93deebfedd38810ae6ed9ccc3cec',
  'env.ts': '4096f5cf950f58ec3894649af50824bac3841129ce1c35ff8f767a17ac7c0885',
  'index.ts': '365f7b8f0b7ca838a31beb43c27e75dabec6a2cb287469186da8f34f6794500d',
  'modules/launcher-network/launcher-network.controller.ts': 'c3c80d8a4002fbc99e9a3569b3f4478b1ea037d692ffd6f5507a48d0f9213d32',
  'modules/sdk-gateway/sdk-gateway.controller.ts': '47dc728b195a32f5d3aef9dc1c00a132d8c7c58ffe126c57960be03bda3055aa',
  'modules/mincave/mincave.service.ts': 'be278fb6082b4adabe2ea839ede08fe92f968edce84d5b2f1fb49521ebd256e1',
  'lib/mincave-workspace.ts': 'a3b188a14ac71dc8fbc651fb00c3f83b9db66b7ddf7e9b8cdfda61d5643109eb',
  'lib/mincave-devices.ts': 'ae2e1148d24114307a6ea195e712e0b2b17d83f9befc7b959168b1308a531420',
  'lib/web-session-security.ts': '0f5ff6acb4eb78df805521d8b08e29679f51824fe396aadbe3aa9d0d79c2613d',
  'shared.module.ts': '3c53b1167d456ee59057bf2af138a417cd0458b69dc96a4703ad0de1c44fca25',
  'store/domain.ts': '4884bc1945865237feae60b10121cc76aaa10654a82fec4616e7cd38dd3df273',
  'store/postgres.ts': 'b23d0c6533b1c8d14b9af3ecd9d3d92e5e737b26ae902e685703b8d110bf7438'
});
export const skippedSeedMethods = Object.freeze([
  'registerBuiltinProductNetworks', 'registerBuiltinDns', 'registerBuiltinGatewayRuntimeConfig',
  'registerBuiltinDomesticRuntimeConfigs', 'registerBuiltinSecretRegistry',
  'backfillLegacyLauncherProductUserAccess', 'ensureEnabledAppPublisherServiceAccounts',
  'importConfiguredLegacyServiceAccountCredentials'
]);
const marker = Symbol.for('qpjoy.launcher.nativePolicy');
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

export function assertReviewedSource(manifest) {
  if (manifest?.schemaVersion !== 1 || manifest.kind !== 'launcher-core-runtime'
    || manifest.source?.revision !== '300dc06cedf6087911bc6e80ba2f452866764c51'
    || !Array.isArray(manifest.source?.inputs)) throw new Error('Native Core source baseline is unsupported');
  for (const [path, sha256] of Object.entries(reviewedSourceHashes)) {
    const matches = manifest.source.inputs.filter(input => input.path === `electron-dock/mx-launcher/server/src/${path}`);
    if (matches.length !== 1 || matches[0].sha256 !== sha256) throw new Error(`Native Core source changed: ${path}`);
  }
}

async function bootstrapFile(path, { read = false } = {}) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Initial administrator file must use an explicit absolute path');
  const expected = resolve(path);
  let details;
  try { details = await lstat(expected); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!details.isFile() || details.isSymbolicLink() || !samePath(await realpath(expected), expected)) throw new Error('Initial administrator file is redirected or not a regular file');
  if (read && details.size > 16 * 1024) throw new Error('Initial administrator file is too large');
  return read ? JSON.parse(await readFile(expected, 'utf8')) : true;
}

async function removeBootstrapFile(path) {
  if (!await bootstrapFile(path)) return;
  try { await unlink(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export function installNativePolicy({ PostgresStore, LauncherNetworkController, domain, runtime }) {
  const prototype = PostgresStore?.prototype;
  if (!prototype || !LauncherNetworkController?.prototype || prototype[marker]) throw new Error('Native policy hooks cannot be applied');
  for (const name of ['bootstrapUserCenter', 'upsertRecord', 'listUserCenterRoles', 'listUserCenterUsers', 'createUserCenterUser', ...skippedSeedMethods]) {
    if (typeof prototype[name] !== 'function') throw new Error(`Native Core hook is missing: ${name}`);
  }
  for (const name of ['builtinUserCenterTenant', 'builtinUserCenterOrg', 'builtinUserCenterRoles', 'createBootstrapResult']) {
    if (typeof domain?.[name] !== 'function') throw new Error(`Native Core domain export is missing: ${name}`);
  }
  if (typeof LauncherNetworkController.prototype.onModuleInit !== 'function') throw new Error('Native network startup hook is missing');
  const { adminUserId, adminAccount } = runtime?.secrets ?? {};
  if (typeof adminUserId !== 'string' || !/^[A-Za-z0-9_-]{3,128}$/.test(adminUserId) || adminUserId.startsWith('usr_demo_')
    || typeof adminAccount !== 'string' || !adminAccount.trim() || adminAccount !== adminAccount.trim()) throw new Error('Native administrator identity is invalid');
  if (typeof runtime.bootstrapAdminFile !== 'string' || !isAbsolute(runtime.bootstrapAdminFile)) throw new Error('Initial administrator file must use an explicit absolute path');
  prototype.bootstrapUserCenter = async function nativeBootstrapUserCenter() {
    const users = await this.listUserCenterUsers();
    let admin = users.find(user => user.userId === adminUserId);
    if (admin && (admin.account !== adminAccount || admin.status !== 'active' || !admin.roleIds?.includes('mx-admin') || !admin.credential?.hasPassword)) {
      throw new Error('Existing native administrator is inconsistent; refusing to reset credentials');
    }
    if (!admin && users.some(user => user.account?.toLowerCase() === adminAccount.toLowerCase())) throw new Error('Native administrator account is already owned by another user');
    // Check first-run material before any generic identity records are written.
    const initial = admin ? null : await bootstrapFile(runtime.bootstrapAdminFile, { read: true });
    if (!admin && (typeof initial?.password !== 'string' || initial.password.length < 8 || initial.password.length > 128)) {
      throw new Error('Initial administrator password is required before Core can listen');
    }
    const tenant = domain.builtinUserCenterTenant(), org = domain.builtinUserCenterOrg();
    await this.upsertRecord('iam-tenant', tenant.tenantId, tenant, this.config.siteId);
    await this.upsertRecord('iam-org', org.orgId, org, this.config.siteId);
    for (const role of domain.builtinUserCenterRoles()) await this.upsertRecord('iam-role', role.roleId, role, this.config.siteId);
    if (!admin) {
      try {
        admin = await this.createUserCenterUser({ userId: adminUserId, account: adminAccount, displayName: 'QP Tunnel 管理员',
          password: initial.password, roleIds: ['mx-admin'], orgIds: [org.orgId], requestId: 'native-initial-administrator' });
      } finally { initial.password = ''; }
      if (admin?.userId !== adminUserId || admin.account !== adminAccount || admin.status !== 'active'
        || !admin.roleIds?.includes('mx-admin') || !admin.credential?.hasPassword) throw new Error('Initial administrator persistence did not return a usable account');
    }
    // A crash after commit may leave this file behind. Never read or replay it on restart.
    await removeBootstrapFile(runtime.bootstrapAdminFile);
    return domain.createBootstrapResult(await this.listUserCenterRoles(), [admin], []);
  };
  for (const name of skippedSeedMethods) prototype[name] = async function nativeSkipLegacySeed() {};
  // The v1 handover timer has no disable ENV; suppress all network startup timers.
  LauncherNetworkController.prototype.onModuleInit = function nativeNetworkTimersDisabled() {};
  Object.defineProperty(prototype, marker, { value: nativePolicyVersion });
  return { policyVersion: nativePolicyVersion, skippedSeeds: [...skippedSeedMethods], networkTimers: 'disabled' };
}
