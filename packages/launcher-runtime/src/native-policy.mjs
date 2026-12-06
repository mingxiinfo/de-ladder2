import { lstat, readFile, realpath, unlink } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { sourceAuditAlgorithm } from './source-audit.mjs';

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
// Canonical prod 80c3a6b source plus the original hooks; UTF-8 LF audit only.
export const canonicalReviewedSourceHashes = Object.freeze({
  "app.module.ts": "842e9bd4be98eaed54eb545095e032f5ab1ad520995689bef15806231a417f1b",
  "config.ts": "53067cbb071d01b92ec51e6e87b6c796fda5dbef57ca44577e313fc589e27a88",
  "env.ts": "06bd34bbdde43b908241eb608903fb9a1b74e5b6f5c295aa10061a1cb13792d9",
  "index.ts": "73a19e764aa350a7986fa7c0568e181054bcad9f53ab717e3171b8b6a657a013",
  "modules/launcher-network/launcher-network.controller.ts": "ce0e9057c09af0f403cdcdfacd81b565ca6f301120cc580d2a1fc64394741e71",
  "modules/sdk-gateway/sdk-gateway.controller.ts": "a8ad4ddde35ee64763c8b9880ece4347cd678970cb9ef130af4ac2d1a1b8f744",
  "modules/mincave/mincave.service.ts": "a16d48a2337789ae7e06f4ccee86c71e45572d33b39fd694caabe0fef3134380",
  "lib/mincave-workspace.ts": "887da89b932f0b88a9b831fb3429ad8d290cb67b0e8071b89386388c8173006f",
  "lib/mincave-devices.ts": "d27a591ad3dd969bdcd55abafa020a5bc92540859d47d81a5b4fcbd14245f36c",
  "lib/web-session-security.ts": "63e98747f1b03db1194411a1f06efccedb48472d37a7d7b6059bf25aaee9c7a7",
  "shared.module.ts": "39e3694a5ac0a4c0ca2a82a3264b13e6ec5595e24a5d5142a78d279df87ccafc",
  "store/domain.ts": "316e3458e7a4a6dd9556ed6864ea5c421d11984dcca7de9219320daaf86d7c49",
  "store/postgres.ts": "116d7b2438d2581deca483c2add9b73a4fa6d1765602e764babfafba99d60cd6",
  "types.ts": "3cf2f32926a8a3d44e19e09b33a5fed7fa36fc79e67ce2fc80386839392b1a9f",
  "store/memory.ts": "43c125324428f1af049000209916e4697891b74a44cf2cb362a80716ef868f40",
  "modules/admin/admin.controller.ts": "643d0020c2b225d31e3fc828e821aff27a7a0332be5488565e0c47722c87a0e3",
  "modules/config-center/config-center.controller.ts": "9d467c180a020d87b3f47daaa0384cc781c60bddfe6de37dd82bcae136b11a4c",
  "lib/trust-proxy.ts": "e2c26ebccd79deff3608d6d13916b66150fd9e426ad7d9cf884c2adc039767a7",
  "lib/host-runner-node-selector.ts": "5e90bfbe0c180514caaa0a318bd5567fa6353238eb1d87664559614a847da7bf",
  "store/native-device.ts": "6cc9f3e28fbf3135f3cbb85c020445bdcc095b35c8c0c12631108a1336f50bac",
  "store/platform-store.ts": "aff64239f597307a5938645a97e0460122042648fdfcd42a4ba71e9d4e508de9",
  "lib/auth-rate-limit.ts": "6d180d971735c146e5677f2418f288d4c65f10bd582ba790c746c7f14c539ee8"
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
    || !Array.isArray(manifest.source?.inputs)) throw new Error('Native Core source baseline is unsupported');
  const source = manifest.source;
  const canonical = source.layout === 'architecture/mx-launcher';
  if (canonical ? source.auditAlgorithm !== sourceAuditAlgorithm || !/^[a-f0-9]{40,64}$/.test(source.revision ?? '')
    : source.layout !== undefined || source.auditAlgorithm !== undefined || source.revision !== '300dc06cedf6087911bc6e80ba2f452866764c51') {
    throw new Error('Native Core source baseline is unsupported');
  }
  const hashes = canonical ? canonicalReviewedSourceHashes : reviewedSourceHashes;
  const prefix = canonical ? 'architecture/mx-launcher/server/src/' : 'electron-dock/mx-launcher/server/src/';
  for (const [path, sha256] of Object.entries(hashes)) {
    const matches = source.inputs.filter(input => input.path === prefix + path);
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
