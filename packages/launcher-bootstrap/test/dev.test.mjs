import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDevArguments, resolveDevRuntime, createDevArguments, createDevelopmentBundle } from '../scripts/dev.mjs';
import { digest, fileDigest, packageFiles, verifyRuntimeBundle } from '../scripts/verify-runtime-bundle.mjs';

async function fixture(t) {
  const directory = fileURLToPath(new URL('../../../.state/launcher-dev-tests/', import.meta.url));
  await mkdir(directory, { recursive: true });
  const root = await mkdtemp(join(directory, 'fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(file, text) { await mkdir(dirname(file), { recursive: true }); await writeFile(file, text); }
async function bundleAt(root) {
  const value = { schemaVersion: 1, kind: 'launcher-runtime-bundle', platform: process.platform, arch: process.arch };
  for (const key of ['coreDir', 'postgresDir', 'dnsDir', 'wireguardDir', 'serviceDir', 'openvpnDir']) {
    value[key] = `payload/${key}`; await mkdir(join(root, value[key]), { recursive: true });
  }
  await put(join(root, value.coreDir, 'fixture.bin'), 'verified payload');
  if(process.platform==='win32')await put(join(root,'runtime/node.exe'),'verified node fixture');
  await put(join(root, 'runtime-bundle.json'), JSON.stringify(value));
  await put(join(root, 'packages/launcher-runtime/src/old-only.mjs'), 'old snapshot');
  const files = await packageFiles(root);
  await put(join(root, 'package-manifest.json'), JSON.stringify({ schemaVersion: 1, stage: 'native-runtime', platform: process.platform, arch: process.arch, files }));
  return join(root, 'runtime-bundle.json');
}

test('all platform development defaults isolate state and select source or snapshot CLI arguments', () => {
  const root = resolve('workspace with spaces');
  for (const platform of ['win32', 'linux', 'darwin']) {
    const options = parseDevArguments(['--open', '--port', '19099'], { root, platform, arch: 'arm64' });
    assert.equal(options.stateDir, join(root, '.state', 'launcher-dev', `${platform}-arm64`));
    assert.equal(options.port, 19099);
    const runtime = { root: join(root, 'component package'), file: join(root, 'component package', 'runtime-bundle.json') };
    const invocation = createDevArguments(options, runtime);
    assert.equal(invocation.entry, join(root, 'packages/launcher-bootstrap/src/cli.mjs'));
    assert.equal(invocation.args[0], 'serve');
    assert.equal(invocation.args[invocation.args.indexOf('--runtime-bundle') + 1], runtime.file);
    assert.ok(invocation.args.includes('--open'));
    assert.equal(invocation.args[invocation.args.indexOf('--development-mode') + 1], 'source');
    const snapshotInvocation = createDevArguments({ ...options, prepareBundle: true }, runtime);
    assert.equal(snapshotInvocation.args[snapshotInvocation.args.indexOf('--development-mode') + 1], 'bundle');
    assert.equal(snapshotInvocation.entry, join(runtime.root, 'packages/launcher-bootstrap/src/cli.mjs'));
  }
  assert.equal(parseDevArguments(['--open', '--no-open']).open, false);
  assert.throws(() => parseDevArguments(['--port', '65536']), /端口/);
  assert.throws(() => parseDevArguments(['--runtime-bundle']), /缺值/);
  assert.throws(() => parseDevArguments(['--prepare-bundle', '--verify-only']), /同时/);
  assert.throws(() => createDevArguments({ prepareBundle: true }, null), /快照未生成/);
});

test('missing local platform artifacts are explicit; an invalid delivery pointer never falls back to a guessed dist directory', async t => {
  const root = await fixture(t), options = parseDevArguments([], { root });
  assert.equal(await resolveDevRuntime(options, { platform: 'linux' }), null);
  assert.equal(await resolveDevRuntime(options, { platform: 'darwin' }), null);
  assert.equal(await resolveDevRuntime(options, { platform: 'win32' }), null);
  await put(join(root, 'dist/launcher-windows-delivery.json'), JSON.stringify({ schemaVersion: 1, internal: { archive: '../old.zip', sha256: 'a'.repeat(64) } }));
  await assert.rejects(resolveDevRuntime(options, { platform: 'win32' }), /交付记录无效/);
});

test('explicit runtime validation detects altered payload, unlisted files and unpinned manifest changes', async t => {
  const root = await fixture(t), file = await bundleAt(join(root, 'components'));
  const verified = await resolveDevRuntime({ root, bundleFile: file });
  assert.equal(verified.filesVerified, process.platform==='win32'?4:3);
  await assert.rejects(verifyRuntimeBundle(file, { expectedManifestDigest: '0'.repeat(64) }), /清单.*不一致/);
  await put(join(verified.root, 'payload/coreDir/fixture.bin'), 'modified');
  await assert.rejects(verifyRuntimeBundle(file), /摘要不符/);
  await put(join(verified.root, 'payload/coreDir/fixture.bin'), 'verified payload');
  await put(join(verified.root, 'unexpected.mjs'), 'unexpected');
  await assert.rejects(verifyRuntimeBundle(file), /文件数量/);
});

test('manifest path traversal and platform mismatch are rejected before launching source', async t => {
  const root = await fixture(t), file = await bundleAt(join(root, 'components')), manifestFile = join(root, 'components/package-manifest.json');
  const manifest = JSON.parse(await readFile(manifestFile));
  await writeFile(manifestFile, JSON.stringify({ ...manifest, files: [...manifest.files, { path: '../outside', sha256: 'a'.repeat(64) }] }));
  await assert.rejects(verifyRuntimeBundle(file), /无效路径/);
  await writeFile(manifestFile, JSON.stringify({ ...manifest, platform: 'unsupported' }));
  await assert.rejects(verifyRuntimeBundle(file), /当前平台不符/);
});

test('default delivery verifies both the archive and its pinned extracted manifest', async t => {
  const root = await fixture(t), name = `launcher-internal-win32-${process.arch}-fixture`, file = await bundleAt(join(root, 'dist', name));
  const archive = join(root, 'dist', name + '.zip'); await put(archive, 'fixture archive bytes (manifest separately pinned)');
  const record = { schemaVersion: 1, internal: { archive: name + '.zip', sha256: await fileDigest(archive), packageManifestSha256: digest(await readFile(join(dirname(file), 'package-manifest.json'))) } };
  await put(join(root, 'dist/launcher-windows-delivery.json'), JSON.stringify(record));
  const result = await resolveDevRuntime({ root }, { platform: 'win32' }); assert.equal(result.file, file);
  await writeFile(archive, 'tampered archive');
  await assert.rejects(resolveDevRuntime({ root }, { platform: 'win32' }), /ZIP 摘要不符/);
  await writeFile(archive, 'fixture archive bytes (manifest separately pinned)');
  await writeFile(join(dirname(file), 'package-manifest.json'), (await readFile(join(dirname(file), 'package-manifest.json'), 'utf8')) + '\n');
  await assert.rejects(resolveDevRuntime({ root }, { platform: 'win32' }), /清单.*不一致/);
});

test('dev:bundle copies verified payload and fresh source without carrying old source or changing the baseline', async t => {
  const root = await fixture(t), file = await bundleAt(join(root, 'baseline')), base = await verifyRuntimeBundle(file);
  const sources = ['packages/launcher-bootstrap/src/cli.mjs', 'packages/launcher-bootstrap/ui/app.js', 'packages/launcher-bootstrap/examples/example.json', 'packages/launcher-bootstrap/native/windows/elevation-helper.cs', 'packages/launcher-bootstrap/package.json',
    'packages/launcher-bootstrap/scripts/verify-runtime-bundle.mjs', 'packages/launcher-desktop/src/backend.mjs', 'packages/launcher-desktop/electron/main.mjs', 'packages/launcher-desktop/package.json', 'console/brand/qpjoy-icon.png',
    'packages/launcher-runtime/src/cli.mjs', 'packages/launcher-runtime/ui/services/index.html', 'packages/launcher-runtime/node_modules/fixture/index.js', 'packages/launcher-runtime/package.json', 'packages/launcher-runtime/package-lock.json', 'console/ui-design/dist/styles.css'];
  for (const entry of sources) await put(join(root, entry), `source: ${entry}`);
  let helperBuilt = false;
  const built = await createDevelopmentBundle(base, { root, buildHelper: async destination => {
    helperBuilt = true; await put(join(destination, 'payload/elevation/build-test.txt'), 'new helper build');
  } });
  assert.equal(helperBuilt, process.platform === 'win32');
  assert.equal(built.manifest.development.mode, 'source-snapshot');
  assert.equal(built.manifest.development.baselineManifestSha256, base.manifestDigest);
  assert.equal(built.manifest.verification.publicH2i, false);
  assert.equal(await readFile(join(built.root, 'payload/coreDir/fixture.bin'), 'utf8'), 'verified payload');
  assert.equal(await readFile(join(built.root, sources[0]), 'utf8'), `source: ${sources[0]}`);
  assert.equal(built.manifest.files.some(entry => entry.path.endsWith('old-only.mjs')), false);
  assert.equal((await verifyRuntimeBundle(file)).manifestDigest, base.manifestDigest);
  await assert.rejects(createDevelopmentBundle(null, { root }), /需要当前平台/);
});
