import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, rm, readdir, symlink, unlink, rename } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { packagingPlan, clientBuilderConfiguration, packagingEnvironment, stageClientPackage, verifyPackageStage, verifyApplicationFiles, resolveClientElectron, signMacAdHoc } from '../scripts/package-client.mjs';
import { smokeInvocation } from '../scripts/smoke-electron.mjs';
import { clientRepository, clientPackages, clientHash, verifyClientArtifacts } from '../src/client-artifacts.mjs';

const adapter = 'packages/h2i-client-adapter';
async function fixture(t) {
  const prefix = join(clientRepository, '.state/client-package-test-'), root = await mkdtemp(prefix);
  t.after(() => { assert.ok(root.startsWith(prefix)); return rm(root, { recursive: true, force: true }); });
  async function put(path, text) { const target = join(root, path); await mkdir(dirname(target), { recursive: true }); await writeFile(target, text); }
  for (const [path, value] of Object.entries({
    [`${adapter}/src/client.mjs`]: 'export const client = true;\n', [`${adapter}/electron/main.mjs`]: 'export const main = true;\n',
    [`${adapter}/ui/index.html`]: '<title>Client</title>', [`${adapter}/package.json`]: '{"version":"0.1.0"}',
    [`${adapter}/package-lock.json`]: '{}', [`${adapter}/scripts/package-client.mjs`]: '// packaging fixture', [`${adapter}/scripts/build-engines.mjs`]: '// engine fixture', [`${adapter}/scripts/mac-resources.mjs`]: '// resources fixture',
    [`${adapter}/.env`]: 'DO_NOT_PACKAGE=fixture-secret', 'runtime.json': '{"password":"fixture-secret"}', 'logs/test.log': 'not included', 'docs/private.md': 'not included'
  })) await put(path, value);
  const engineRoot = join(root, '.state/client-engines', `build-${randomUUID()}`), inputs = [], files = [];
  for (const item of clientPackages) {
    for (const [name, text] of Object.entries({ 'package.json': JSON.stringify({ name: item.name, version: '1.0.0' }), 'tsconfig.json': '{}', 'src/index.ts': 'export const value = true;' })) {
      const path = `${item.source}/${name}`; await put(path, text); inputs.push({ path, sha256: clientHash(text) });
    }
    for (const [name, text] of Object.entries({ 'package.json': JSON.stringify({ name: item.name, version: '1.0.0', type: item.type }), [item.entry]: 'export const value = true;', 'dist/index.d.ts': 'export declare const value: true;' })) {
      const path = `node_modules/${item.name}/${name}`, target = join(engineRoot, path); await mkdir(dirname(target), { recursive: true }); await writeFile(target, text); files.push({ path, sha256: clientHash(text) });
    }
  }
  for (const path of [`${adapter}/package-lock.json`, `${adapter}/scripts/build-engines.mjs`]) inputs.push({ path, sha256: clientHash(await readFile(join(root, path))) });
  const manifest = { schemaVersion: 1, kind: 'qp-tunnel-client-engines', sourceDigest: 'a'.repeat(64), inputs, files };
  const raw = JSON.stringify(manifest); await writeFile(join(engineRoot, 'client-engine-manifest.json'), raw);
  const built = await verifyClientArtifacts(engineRoot, clientHash(raw));
  return { root, built, put, stage: options => stageClientPackage({ repository: root, buildEngines: async () => built, ...options }) };
}

test('package plans are finite, current-host/current-arch only, with truthful local signing', () => {
  for (const platform of ['win32', 'darwin']) for (const arch of ['x64', 'arm64']) {
    const common = { platform, arch, hostPlatform: platform, hostArch: arch };
    const dir = packagingPlan({ ...common, mode: 'dir' }), dist = packagingPlan(common);
    assert.equal(dir.productName, 'QP Tunnel');
    assert.equal(dir.executable.endsWith(platform === 'darwin' ? '/QP Tunnel.app/Contents/MacOS/QP Tunnel' : '/QP Tunnel.exe'), true);
    assert.deepEqual(dir.targets, ['dir']); assert.deepEqual(dist.targets, platform === 'darwin' ? ['dmg', 'zip'] : ['zip']);
    assert.equal(dir.signing.notarized, false); assert.equal(dir.signing.published, false);
    assert.equal(dir.signing.status, platform === 'darwin' ? 'local-ad-hoc' : 'unsigned');
    assert.equal(dir.capabilities.bundledWireGuard, platform === 'darwin'); assert.equal(dir.capabilities.networkTested, false);
    assert.throws(() => packagingPlan({ ...common, hostArch: arch === 'x64' ? 'arm64' : 'x64' }), /Cross/);
    assert.throws(() => packagingPlan({ ...common, hostPlatform: 'linux' }), /Cross/);
  }
  for (const override of [{ platform: 'linux' }, { arch: 'universal' }, { mode: 'publish' }]) assert.throws(() => packagingPlan(override));
});

test('builder configuration uses dist root, app directory and fixed non-publishing targets', () => {
  const stageRoot = join(clientRepository, '.state/test-stage'), outputRoot = join(clientRepository, 'dist/test-output'), electron = { dist: join(clientRepository, 'vendor/electron/dist'), version: '45.5.0' };
  for (const platform of ['darwin', 'win32']) {
    const networkResources = { arch: 'arm64', directory: join(clientRepository, '.state/network-fixture'), target: 'wireguard/darwin-arm64' };
    const plan = packagingPlan({ platform, arch: 'arm64', hostPlatform: platform, hostArch: 'arm64' }), config = clientBuilderConfiguration({ plan, stageRoot, outputRoot, electron, networkResources });
    assert.equal(config.productName, 'QP Tunnel'); assert.equal(config.executableName, 'QP Tunnel');
    assert.equal(config.appId, 'com.qpjoy.connect'); assert.equal(config.artifactName, 'QP-Tunnel-${version}-${os}-${arch}.${ext}');
    assert.equal(config.asar, false); assert.equal(config.extends, null); assert.equal(config.npmRebuild, false); assert.equal(config.nodeGypRebuild, false);
    assert.equal(config.electronDist, electron.dist); assert.equal(config.directories.app, join(stageRoot, 'app'));
    assert.equal(config.publish, null); assert.equal(config.mac.identity, '-'); assert.equal(config.mac.notarize, false); assert.equal(config.mac.hardenedRuntime, false);
    assert.equal(typeof config.mac.sign, 'function'); assert.equal(config.mac.timestamp, 'none');
    assert.equal(config.win.signAndEditExecutable, false); assert.equal(config.dmg.sign, false);
    assert.deepEqual(config[platform === 'darwin' ? 'mac' : 'win'].target.map(item => item.target), plan.targets);
    assert.deepEqual(config.extraResources, platform === 'darwin' ? [{ from: networkResources.directory, to: networkResources.target }] : []);
    if (platform === 'darwin') assert.throws(() => clientBuilderConfiguration({ plan, stageRoot, outputRoot, electron }), /pinned network resources/);
  }
});

test('Mac signer overrides a selected real identity and drops all credential-bearing signing options', async () => {
  const app = join(clientRepository, 'dist/fixture/QP Tunnel.app'), calls = [], ignored = () => false;
  const options = { app, platform: 'darwin', type: 'distribution', version: '45.5.0', identity: 'Developer ID Application: Fixture-Team',
    identityValidation: true, keychain: '/fixture/login.keychain', provisioningProfile: '/fixture/profile', preEmbedProvisioningProfile: true,
    strictVerify: true, preAutoEntitlements: false, ignore: ignored, binaries: ['/fixture/external'],
    optionsForFile: () => ({ entitlements: '/fixture/builtin-entitlements.plist', hardenedRuntime: true, timestamp: 'https://fixture.invalid', additionalArguments: ['--sign', 'real-cert'], signatureFlags: 'runtime' }) };
  await signMacAdHoc(options, { sign: async value => { calls.push(value); } });
  assert.equal(calls.length, 1); const actual = calls[0];
  assert.equal(actual.app, app); assert.equal(actual.identity, '-'); assert.equal(actual.identityValidation, false);
  assert.equal(actual.keychain, undefined); assert.equal(actual.provisioningProfile, undefined); assert.equal(actual.binaries, undefined);
  assert.equal(actual.preEmbedProvisioningProfile, false); assert.equal(actual.strictVerify, true); assert.equal(actual.ignore[0], ignored);
  const pinnedTool = actual.ignore[1];
  assert.equal(pinnedTool(join(app, 'Contents/Resources/wireguard/darwin-arm64/wg')), true);
  assert.equal(pinnedTool(join(app, 'Contents/Resources/wireguard/darwin-x64/wireguard-go')), true);
  assert.equal(pinnedTool(join(app, 'Contents/Resources/wireguard/darwin-arm64/unknown')), false);
  assert.equal(pinnedTool(join(app, 'Contents/MacOS/QP Tunnel')), false);
  assert.deepEqual(actual.optionsForFile('fixture'), { entitlements: '/fixture/builtin-entitlements.plist', hardenedRuntime: false, timestamp: 'none' });
  assert.equal(options.identity, 'Developer ID Application: Fixture-Team', 'do not mutate builder options');
  await assert.rejects(signMacAdHoc({ ...options, platform: 'mas' }, { sign: () => assert.fail('must not sign MAS') }), /generated macOS/);
  await assert.rejects(signMacAdHoc(options, { sign: async () => { throw new Error('signing fixture failed'); } }), /signing fixture failed/);
});

test('worker environment discards signing, publishing, source and Node override credentials', () => {
  const clean = packagingEnvironment({ PATH: 'system-path', HOME: 'home', TMP: 'tmp', CSC_LINK: 'secret.p12', CSC_KEY_PASSWORD: 'secret', WIN_CSC_LINK: 'secret', APPLE_ID: 'private',
    APPLE_APP_SPECIFIC_PASSWORD: 'secret', GH_TOKEN: 'secret', NODE_OPTIONS: '--require external', ELECTRON_RUN_AS_NODE: '1', QP_TUNNEL_SOURCE_ROOT: 'outside', ELECTRON_BUILDER_CONFIG: 'outside', CUSTOM_SECRET: 'secret' }, { platform: 'darwin' });
  assert.deepEqual(clean, { PATH: 'system-path', HOME: 'home', TMP: 'tmp', CSC_IDENTITY_AUTO_DISCOVERY: 'false' });
});

test('Windows builder child can find official PowerShell with a minimal parent PATH', () => {
  const env = packagingEnvironment({ Path: 'D:\\Program Files\\nodejs;;.;relative-tools', SystemRoot: 'C:\\Windows' }, { platform: 'win32' });
  assert.equal(env.PATH, 'C:\\Windows\\System32;C:\\Windows\\System32\\WindowsPowerShell\\v1.0;D:\\Program Files\\nodejs');
  assert.equal(env.Path, undefined); assert.equal(env.NoDefaultCurrentDirectoryInExePath, '1');
});

test('stage includes only adapter directories and three runtime public packages, without private workspace files', async t => {
  const f = await fixture(t);
  await f.put(`${adapter}/src/macos-wireguard.sh`, '#!/bin/sh\nexit 0\n');
  const result = await f.stage();
  const manifest = await verifyPackageStage(result), metadata = JSON.parse(await readFile(join(result.app, 'package.json')));
  assert.deepEqual(Object.keys(metadata.dependencies).sort(), clientPackages.map(item => item.name).sort());
  assert.equal(metadata.main, 'electron/main.mjs'); assert.equal(metadata.scripts, undefined); assert.equal(metadata.build, undefined);
  assert.ok(manifest.files.some(item => item.path === 'src/macos-wireguard.sh'));
  assert.ok(manifest.files.every(item => /^(src\/|electron\/|ui\/|node_modules\/@qpjoy\/|package.json$)/.test(item.path) && !item.path.endsWith('.d.ts')));
  assert.ok(!JSON.stringify(manifest).includes(f.root));
  for (const file of manifest.files) assert.ok(!(await readFile(join(result.app, file.path), 'utf8')).includes('fixture-secret'));
  await assert.rejects(stageClientPackage({ repository: f.root, sourceRoot: f.root }), /external source roots/);
  await writeFile(join(result.app, 'src/unlisted.mjs'), '// extra');
  await assert.rejects(verifyApplicationFiles(result.app, manifest.files), /Unexpected or missing/);
});

test('source edits, additions, removals, lock changes and new canonical source invalidate staging', async t => {
  for (const kind of ['edit', 'add', 'remove', 'lock', 'canonical-add']) await t.test(kind, async t => {
    const f = await fixture(t);
    await assert.rejects(f.stage({ afterCopy: async () => {
      if (kind === 'edit') await f.put(`${adapter}/src/client.mjs`, '// changed');
      if (kind === 'add') await f.put(`${adapter}/src/added.mjs`, '// added');
      if (kind === 'remove') await unlink(join(f.root, adapter, 'src/client.mjs'));
      if (kind === 'lock') await f.put(`${adapter}/package-lock.json`, '{"changed":true}');
      if (kind === 'canonical-add') await f.put(`${clientPackages[0].source}/src/added.ts`, '// added');
    } }), error => error.code === 'CLIENT_PACKAGE_INPUTS_CHANGED');
  });
});

test('engine edits, copied file edits and secret-like source files fail closed', async t => {
  for (const kind of ['engine', 'copy', 'secret']) await t.test(kind, async t => {
    const f = await fixture(t);
    if (kind === 'secret') await f.put(`${adapter}/src/private.pem`, 'fixture-private-key');
    await assert.rejects(f.stage({ afterCopy: async ({ app }) => {
      if (kind === 'engine') await writeFile(join(f.built.root, f.built.manifest.files[0].path), '{}');
      if (kind === 'copy') await writeFile(join(app, 'src/client.mjs'), '// tampered');
    } }));
  });
});

test('source/output junctions are rejected before writing through them', async t => {
  for (const kind of ['state', 'dist', 'source']) await t.test(kind, async t => {
    const f = await fixture(t), external = join(f.root, 'outside'); await mkdir(external);
    const link = join(f.root, kind === 'state' ? '.state' : kind === 'dist' ? 'dist' : `${adapter}/src/linked`);
    if (kind === 'state') await rename(link, join(f.root, '.original-state'));
    await symlink(external, link, process.platform === 'win32' ? 'junction' : 'dir');
    try { await assert.rejects(f.stage(), /Linked|redirected/i); assert.deepEqual(await readdir(external), []); }
    finally { await unlink(link); }
  });
});

test('smoke supports fixed Mac bundle paths, Windows packages and legacy overlay without external overrides', () => {
  const root = join(clientRepository, 'dist/smoke-fixture'), output = join(clientRepository, '.state/smoke-fixture');
  for (const platform of ['darwin', 'win32']) {
    const plan = packagingPlan({ platform, arch: 'arm64', hostPlatform: platform, hostArch: 'arm64', mode: 'dir' });
    const manifest = { ...plan, kind: 'qp-tunnel-client-package', sourceMode: 'canonical-repository', runtimeMode: 'packaged', executableSha256: 'a'.repeat(64) };
    const result = smokeInvocation({ root, output, manifest, platform, arch: 'arm64', env: { PATH: 'path', QP_TUNNEL_SOURCE_ROOT: 'outside', NODE_OPTIONS: 'outside', ELECTRON_RUN_AS_NODE: '1' } });
    assert.equal(result.executable, join(root, plan.executable)); assert.equal(result.options.shell, false); assert.deepEqual(result.options.env, { PATH: 'path' });
    const legacy = { ...manifest };
    for (const key of ['productName', 'executable', 'applicationRoot', 'appDirectory']) legacy[key] = legacy[key].replaceAll('QP Tunnel', 'QP Tunnel Connect');
    assert.equal(smokeInvocation({ root, output, manifest: legacy, platform, arch: 'arm64' }).executable, join(root, legacy.executable));
    assert.throws(() => smokeInvocation({ root, output, manifest: { ...manifest, productName: 'Other Application' }, platform, arch: 'arm64' }), /Unexpected/);
    assert.throws(() => smokeInvocation({ root, output, manifest: { ...manifest, executable: '../outside' }, platform, arch: 'arm64' }), /Unexpected/);
    assert.throws(() => smokeInvocation({ root, output, manifest, platform, arch: 'x64' }), /Cross/);
  }
  assert.equal(smokeInvocation({ root, output, manifest: { executable: 'QP Tunnel Connect.exe' }, platform: 'win32' }).executable, join(root, 'QP Tunnel Connect.exe'));
  assert.throws(() => smokeInvocation({ root, output, manifest: { executable: 'arbitrary.exe' }, platform: 'win32' }), /Unexpected/);
});

test('Electron package resolves to complete distribution root without running its executable', async t => {
  const f = await fixture(t), packageRoot = 'packages/launcher-desktop/node_modules/electron';
  await f.put('packages/launcher-desktop/package.json', '{}');
  await f.put(`${packageRoot}/package.json`, '{"name":"electron","version":"45.5.0"}');
  await f.put(`${packageRoot}/dist/version`, '45.5.0');
  await f.put(`${packageRoot}/dist/${process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron.exe'}`, 'fixture is not executable');
  const electron = await resolveClientElectron(f.root);
  assert.equal(electron.version, '45.5.0'); assert.ok(/[\\/]electron[\\/]dist$/.test(electron.dist));
  await f.put(`${packageRoot}/dist/version`, '44.0.0');
  await assert.rejects(resolveClientElectron(f.root), /version mismatch/);
});
