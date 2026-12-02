import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile, mkdir, rm, readdir, symlink, link } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import test from 'node:test';
import { prepareClientEngines, readEngineArchive, validateEngineManifest } from '../lib/engine-artifacts.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function tar(entries) {
  const blocks = [];
  for (const { path, bytes = Buffer.from('fixture'), type = '0' } of entries) {
    const header = Buffer.alloc(512);
    header.write(path, 0, 100); header.write('0000644\0', 100); header.write('0000000\0', 108); header.write('0000000\0', 116);
    header.write(bytes.length.toString(8).padStart(11, '0') + '\0', 124); header.write('00000000000\0', 136);
    header.fill(32, 148, 156); header.write(type, 156); header.write('ustar\0', 257); header.write('00', 263);
    const checksum = header.reduce((a, b) => a + b, 0);
    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}
async function fixture(t, targets = [['wireguard', 'win32', 'x64']]) {
  const base = fileURLToPath(new URL('../../.state/test-engine-artifacts/', import.meta.url));
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'qp-engines-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packages = [], archives = new Map(), sourceRoot = join(root, 'source');
  for (const [engine, platform, arch] of targets) {
    const key = `${platform}-${arch}`, wg = engine === 'wireguard', kind = wg ? 'wireguard' : 'engine';
    const packagePath = `electron-plugin/packages/${wg ? 'wireguard' : 'tunnel'}-engines/${key}`;
    const entries = [
      { path: `resources/${kind}/${key}/${wg ? 'wg.exe' : 'mihomo.gz'}`, kind: 'executable', bytes: Buffer.from(`fixture-${engine}-${key}`) },
      { path: `resources/${kind}/${key}/COPYING`, kind: 'license', bytes: Buffer.from('Pinned license text\n') }
    ];
    const archive = tar(entries.map(e => ({ ...e, path: 'package/' + e.path })));
    const url = `https://registry.npmjs.org/fixture/${engine}-${key}.tgz`;
    const pkg = { id: `${engine}-${key}`, engine, platform, arch, name: `@qpjoy/${wg ? 'electron-core-wireguard' : 'electron-plugin-tunnel'}-engine-${key}`, version: '0.1.2', packagePath, license: 'GPL-2.0-only', archive: { url, size: archive.length, sha256: hash(archive) }, files: entries.map(({ bytes, ...e }) => ({ ...e, size: bytes.length, sha256: hash(bytes) })), additionalFiles: [] };
    packages.push(pkg); archives.set(url, archive);
    for (const entry of entries) { const file = join(sourceRoot, packagePath, entry.path); await mkdir(dirname(file), { recursive: true }); await writeFile(file, entry.bytes); }
  }
  const manifest = { schemaVersion: 1, packages }, manifestPath = join(root, 'manifest.json');
  await writeFile(manifestPath, JSON.stringify(manifest));
  const calls = [];
  const options = { platform: targets[0][1], arch: targets[0][2], manifestPath, cacheDir: join(root, 'cache'), fetchImpl: async url => { calls.push(url); return new Response(archives.get(url), { headers: { 'content-length': String(archives.get(url).length) } }); } };
  return { root, sourceRoot, manifest, manifestPath, archives, calls, options, save: () => writeFile(manifestPath, JSON.stringify(manifest)) };
}
async function allNames(root) { const results = []; for (const entry of await readdir(root, { withFileTypes: true })) { results.push(entry.name); if (entry.isDirectory()) results.push(...await allNames(join(root, entry.name))); } return results; }

test('downloads only requested WireGuard target, preserves old package resolver layout and pinned licenses', async t => {
  const f = await fixture(t, [['wireguard', 'win32', 'x64'], ['mihomo', 'win32', 'x64'], ['wireguard', 'darwin', 'arm64']]);
  const events = [], result = await prepareClientEngines({ ...f.options, onProgress: e => events.push(e) });
  assert.equal(f.calls.length, 1); assert.equal(result.packages.length, 1);
  const pkg = result.packages[0]; assert.equal(pkg.name, '@qpjoy/electron-core-wireguard-engine-win32-x64');
  assert.match(pkg.resourcesDirectory, /resources[\\/]wireguard[\\/]win32-x64$/);
  assert.equal(await readFile(join(pkg.resourcesDirectory, 'COPYING'), 'utf8'), 'Pinned license text\n');
  const manifest = JSON.parse(await readFile(join(pkg.packageDirectory, 'package.json')));
  assert.equal(manifest.scripts, undefined); assert.deepEqual(manifest.os, ['win32']);
  assert.deepEqual(result.extraResources, [{ from: pkg.resourcesDirectory, to: 'wireguard/win32-x64' }]);
  assert.ok(events.some(e => e.phase === 'verified'));
  const cached = await prepareClientEngines({ ...f.options, offline: true, fetchImpl: () => assert.fail('Must reuse verified preparation') });
  assert.equal(cached.root, result.root);
  const anotherOutput = await prepareClientEngines({ ...f.options, offline: true, outputDir: join(f.root, 'package') });
  assert.equal(f.calls.length, 1); assert.notEqual(anotherOutput.root, result.root);
  const mac = await prepareClientEngines({ ...f.options, platform: 'darwin', arch: 'arm64' });
  assert.notEqual(mac.root, result.root); assert.equal(f.calls.length, 2);
});

test('local import is exact, offline, cross-platform and checks every license', async t => {
  const f = await fixture(t, [['wireguard', 'linux', 'arm64'], ['mihomo', 'linux', 'arm64']]);
  const result = await prepareClientEngines({ ...f.options, engines: ['wireguard', 'mihomo'], sourceRoot: f.sourceRoot, offline: true, fetchImpl: () => assert.fail('Local import must not fetch') });
  assert.equal(result.packages.length, 2);
  const file = f.manifest.packages[0].files.find(f => f.kind === 'license');
  await writeFile(join(f.sourceRoot, f.manifest.packages[0].packagePath, file.path), 'wrong license');
  await assert.rejects(prepareClientEngines({ ...f.options, sourceRoot: f.sourceRoot, outputDir: join(f.root, 'second') }), { code: 'ARTIFACT_DIGEST' });
});

test('local Windows checkout normalizes only declared license and README line endings', async t => {
  const f = await fixture(t), pkg = f.manifest.packages[0], license = pkg.files.find(f => f.kind === 'license');
  const path = join(f.sourceRoot, pkg.packagePath, license.path);
  await writeFile(path, (await readFile(path, 'utf8')).replace(/\n/g, '\r\n'));
  const result = await prepareClientEngines({ ...f.options, sourceRoot: f.sourceRoot, offline: true });
  assert.equal(hash(await readFile(join(result.packages[0].resourcesDirectory, 'COPYING'))), license.sha256);
  const executable = pkg.files.find(f => f.kind === 'executable');
  await writeFile(join(f.sourceRoot, pkg.packagePath, executable.path), 'unrecognized binary\r\n');
  await assert.rejects(prepareClientEngines({ ...f.options, sourceRoot: f.sourceRoot, outputDir: join(f.root, 'binary-change') }), e => ['ARTIFACT_SIZE', 'ARTIFACT_DIGEST'].includes(e.code));
});

test('changed prepared resources and unknown files fail instead of being silently reused or overwritten', async t => {
  const f = await fixture(t); const result = await prepareClientEngines(f.options);
  const executable = join(result.packages[0].resourcesDirectory, 'wg.exe');
  const original = await readFile(executable); await writeFile(executable, Buffer.alloc(original.length));
  await assert.rejects(prepareClientEngines(f.options), { code: 'ARTIFACT_DIGEST' });
  await writeFile(executable, original); await writeFile(join(result.root, 'foreign.txt'), 'foreign');
  await assert.rejects(prepareClientEngines(f.options), { code: 'PREPARED_MISMATCH' });
  assert.equal(await readFile(join(result.root, 'foreign.txt'), 'utf8'), 'foreign');
});

test('tampered archive cache is rejected before extracting to a new output', async t => {
  const f = await fixture(t); await prepareClientEngines(f.options);
  const pkg = f.manifest.packages[0], archive = join(f.options.cacheDir, 'archives', pkg.archive.sha256 + '.tgz');
  await writeFile(archive, Buffer.alloc(pkg.archive.size));
  await assert.rejects(prepareClientEngines({ ...f.options, outputDir: join(f.root, 'other') }), { code: 'ARTIFACT_DIGEST' });
  assert.equal(f.calls.length, 1);
});

test('symlink directories and hardlinked source resources are rejected without changing external files', async t => {
  const f = await fixture(t); const actual = join(f.root, 'outside'); await mkdir(actual);
  const redirected = join(f.root, 'redirected'); await symlink(actual, redirected, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(prepareClientEngines({ ...f.options, cacheDir: redirected }), { code: 'UNSAFE_PATH' });
  assert.deepEqual(await readdir(actual), []);
  const file = join(f.sourceRoot, f.manifest.packages[0].packagePath, f.manifest.packages[0].files[0].path);
  await link(file, join(f.root, 'hardlink'));
  await assert.rejects(prepareClientEngines({ ...f.options, sourceRoot: f.sourceRoot }), { code: 'UNSAFE_PATH' });
});

test('foreign existing output is preserved; unsupported target and missing offline archive fail early', async t => {
  const f = await fixture(t); const outputDir = join(f.root, 'foreign'); await mkdir(outputDir); await writeFile(join(outputDir, 'keep'), 'keep');
  await assert.rejects(prepareClientEngines({ ...f.options, outputDir }));
  assert.equal(await readFile(join(outputDir, 'keep'), 'utf8'), 'keep');
  await assert.rejects(prepareClientEngines({ ...f.options, platform: 'win32', arch: 'arm64' }), { code: 'INVALID_TARGET' });
  await assert.rejects(prepareClientEngines({ ...f.options, offline: true }), { code: 'ARTIFACT_UNAVAILABLE' });
});

test('interrupted, oversized and wrong-hash downloads never publish partial archives or output', async t => {
  const f = await fixture(t), archive = [...f.archives.values()][0];
  for (const mode of ['network', 'short', 'oversized', 'digest']) {
    const cacheDir = join(f.root, mode);
    const fetchImpl = async () => {
      if (mode === 'network') throw new Error('private transport error should not escape');
      return new Response(mode === 'short' ? archive.subarray(0, 2) : mode === 'oversized' ? Buffer.concat([archive, Buffer.from('x')]) : Buffer.alloc(archive.length));
    };
    await assert.rejects(prepareClientEngines({ ...f.options, cacheDir, fetchImpl }), e => e.code.startsWith('ARTIFACT_') && !e.message.includes('private transport'));
    const names = await allNames(cacheDir);
    assert.equal(names.some(n => /\.partial$|\.staging$|\.tgz$|\.qp-client-engines/.test(n)), false);
  }
});

test('timeout and supplied AbortSignal are bounded and leave no half preparation', async t => {
  const f = await fixture(t);
  const fetchImpl = (_url, { signal }) => new Promise((resolve, reject) => { if (signal.aborted) reject(signal.reason); else signal.addEventListener('abort', () => reject(signal.reason), { once: true }); });
  // AbortSignal.timeout uses an unref timer; hold a fixture handle until the timeout fires.
  const keepAlive = setInterval(() => {}, 1000); t.after(() => clearInterval(keepAlive));
  await assert.rejects(prepareClientEngines({ ...f.options, timeoutMs: 20, fetchImpl }), { code: 'ARTIFACT_ABORTED' });
  await assert.rejects(prepareClientEngines({ ...f.options, signal: AbortSignal.abort(), fetchImpl }), { code: 'ARTIFACT_ABORTED' });
});

test('concurrent preparations publish one independently verified directory', async t => {
  const f = await fixture(t);
  const results = await Promise.all([prepareClientEngines(f.options), prepareClientEngines(f.options)]);
  assert.equal(results[0].root, results[1].root);
  assert.equal((await allNames(f.options.cacheDir)).some(n => /\.partial$|\.staging$/.test(n)), false);
});

test('archive reader rejects links, traversal, PAX, duplicate paths and corruption', () => {
  const entries = [
    [{ path: 'package/../outside' }], [{ path: 'package/link', type: '2' }], [{ path: 'package/hardlink', type: '1' }],
    [{ path: 'package/pax', type: 'x' }], [{ path: 'package/file' }, { path: 'package/FILE' }], [{ path: '/absolute' }],
    ...['.. /outside', 'tail.', 'tail ', 'NUL', 'con.txt', 'COM1.bin', 'LPT9', 'CONIN$', 'COM¹', 'file:stream', 'wild*card'].map(path => [{ path: 'package/' + path }])
  ];
  for (const list of entries) assert.throws(() => readEngineArchive(tar(list)));
  assert.throws(() => readEngineArchive(Buffer.from('broken')));
});

test('manifest requires pinned license and resource metadata and rejects unsafe source URLs', async t => {
  const f = await fixture(t);
  for (const mutate of [m => m.packages[0].files.splice(1, 1), m => m.packages[0].archive.url = 'http://example.com/file', m => m.packages[0].archive.url = 'https://user:secret@example.com/file', m => m.packages[0].files[0].path = '../outside', m => m.packages[0].archive.sha256 = 'unverified']) {
    const copy = structuredClone(f.manifest); mutate(copy); assert.throws(() => validateEngineManifest(copy));
  }
});

test('additional repository license is verified and included in packaging output', async t => {
  const f = await fixture(t, [['mihomo', 'linux', 'x64']]);
  const license = Buffer.from('additional pinned license\n');
  const file = { path: 'resources/engine/linux-x64/THIRD_PARTY_NOTICES.md', source: 'NOTICE.txt', kind: 'license', size: license.length, sha256: hash(license) };
  f.manifest.packages[0].additionalFiles.push(file); await writeFile(join(f.root, file.source), license); await f.save();
  const result = await prepareClientEngines({ ...f.options, engines: ['mihomo'] });
  assert.equal(await readFile(join(result.packages[0].resourcesDirectory, 'THIRD_PARTY_NOTICES.md'), 'utf8'), license.toString());
  await writeFile(join(f.root, file.source), Buffer.alloc(license.length));
  await assert.rejects(prepareClientEngines({ ...f.options, engines: ['mihomo'] }), { code: 'ARTIFACT_DIGEST' });
});

test('checked-in manifest covers five target platforms with real package pins and license sources', async () => {
  const manifest = JSON.parse(await readFile(new URL('../../inventory/client-engine-artifacts.json', import.meta.url)));
  validateEngineManifest(manifest);
  assert.equal(manifest.packages.length, 10);
  for (const pkg of manifest.packages) {
    assert.equal(new URL(pkg.archive.url).hostname, 'registry.npmjs.org');
    for (const file of pkg.additionalFiles) { const bytes = await readFile(new URL('../../inventory/' + file.source, import.meta.url)); assert.equal(bytes.length, file.size); assert.equal(hash(bytes), file.sha256); }
  }
});
