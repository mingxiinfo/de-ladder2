import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, copyFile, rm, readdir, symlink, unlink } from 'node:fs/promises';
import { writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename, dirname } from 'node:path';
import { buildClientEngines } from '../scripts/build-engines.mjs';
import { currentClientArtifacts, clientRepository, clientPackages } from '../src/client-artifacts.mjs';
import { loadClientEngine } from '../src/development-engine.mjs';

test('canonical sources compile into a standalone three-package closure and default loader uses it', async t => {
  const built = await buildClientEngines(), again = await buildClientEngines();
  assert.equal(again.reused, true); assert.equal(again.root, built.root);
  assert.equal(built.definitions.length, 3);
  assert.ok(built.manifest.inputs.every(item => item.path.startsWith('architecture/mx-launcher/') || item.path.startsWith('packages/h2i-client-adapter/')));
  assert.ok(built.manifest.files.every(item => !item.path.includes('main-runtime') && !item.path.endsWith('.exe')));
  const loaded = await loadClientEngine({ platform: 'win32' });
  assert.equal(typeof loaded.core.createLauncherClient, 'function');
  assert.equal(typeof loaded.core.createLauncherNetworkSession, 'function');
  assert.equal(typeof loaded.wireguardCore.renderWireGuardInterface, 'function');
  assert.equal(typeof loaded.wireguard.probeLauncherWireGuardRoute, 'function');
  const prefix = join(clientRepository, '.state/client-artifact-test-'), dir = await mkdtemp(prefix);
  t.after(() => { assert.ok(dir.startsWith(prefix)); return rm(dir, { recursive: true, force: true }); });
  const base = join(dir, '.state/client-engines'), clone = join(base, basename(built.root));
  for (const name of ['client-engine-manifest.json', ...built.manifest.files.map(item => item.path)]) {
    const target = join(clone, name); await mkdir(dirname(target), { recursive: true }); await copyFile(join(built.root, name), target);
  }
  await writeFile(join(base, 'current.json'), JSON.stringify({ schemaVersion: 1, directory: basename(built.root), manifestDigest: built.manifestDigest }));
  const portable = await loadClientEngine({ repository: dir, platform: 'win32' });
  assert.equal(typeof portable.core.routePlanFromSnapshot, 'function');
  const changed = join(clone, built.manifest.files.find(item => item.path.endsWith('dist/index.js')).path);
  await writeFile(changed, (await readFile(changed, 'utf8')) + '\n// changed\n');
  let imported = false;
  await assert.rejects(loadClientEngine({ repository: dir, load: async () => { imported = true; } }), /modified/);
  assert.equal(imported, false, 'verify all package bytes before importing any module');
});
test('default artifact pointer cannot escape its fixed repository state directory', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'qp-client-pointer-')); t.after(() => rm(dir, { recursive: true, force: true }));
  await assert.rejects(currentClientArtifacts(dir), error => error.code === 'CLIENT_BUILD_REQUIRED');
  const base = join(dir, '.state/client-engines'); await mkdir(base, { recursive: true });
  for (const directory of ['../../outside', 'C:\\outside', 'build-no-valid-id']) {
    await writeFile(join(base, 'current.json'), JSON.stringify({ schemaVersion: 1, directory, manifestDigest: 'a'.repeat(64) }));
    await assert.rejects(currentClientArtifacts(dir), /pointer/);
  }
});
test('packaged loader imports only bundled public subpaths without development state', async () => {
  const loaded = [];
  await loadClientEngine({ packaged: true, platform: 'win32', load: async value => { loaded.push(value); return {}; } });
  assert.deepEqual(loaded, ['@qpjoy/mx-launcher-core', '@qpjoy/electron-core-wireguard', '@qpjoy/electron-launcher/wireguard']);
});

async function buildFixture(t) {
  const prefix = join(clientRepository, '.state/client-build-input-test-'), root = await mkdtemp(prefix);
  t.after(() => { assert.ok(root.startsWith(prefix)); return rm(root, { recursive: true, force: true }); });
  for (const item of clientPackages) {
    const directory = join(root, item.source); await mkdir(join(directory, 'src'), { recursive: true });
    await writeFile(join(directory, 'package.json'), JSON.stringify({ name: item.name, version: '1.0.0', type: item.type }));
    await writeFile(join(directory, 'tsconfig.json'), '{}');
    await writeFile(join(directory, 'src', item.key === 'wireguard' ? 'wireguard.ts' : 'index.ts'), 'export const value = 1;\n');
  }
  await mkdir(join(root, 'packages/h2i-client-adapter/scripts'), { recursive: true });
  await writeFile(join(root, 'packages/h2i-client-adapter/package-lock.json'), '{}');
  await writeFile(join(root, 'packages/h2i-client-adapter/scripts/build-engines.mjs'), '// fixture\n');
  return root;
}
function fixtureCompiler(change = () => {}) {
  let emitted = false;
  return { version: 'fixture', ScriptTarget: { ES2022: 1 }, ModuleKind: { CommonJS: 1, NodeNext: 2 }, ModuleResolutionKind: { Node10: 1, NodeNext: 2 }, DiagnosticCategory: { Error: 1 },
    getPreEmitDiagnostics: () => [], createProgram(source, options) {
      return { emit() {
        for (const path of source) writeFileSync(join(options.outDir, basename(path).replace(/\.ts$/, '.js')), 'export const fixture = true;\n');
        if (!emitted) { emitted = true; change(); }
        return { emitSkipped: false, diagnostics: [] };
      } };
    } };
}
test('source additions, deletions and input edits during emit cannot replace a published build', async t => {
  for (const mutation of ['edit-source', 'add-source', 'delete-source', 'edit-lock', 'edit-builder']) await t.test(mutation, async t => {
    const root = await buildFixture(t), first = await buildClientEngines({ repository: root, compiler: fixtureCompiler() });
    const pointer = join(root, '.state/client-engines/current.json'), original = await readFile(pointer, 'utf8');
    const source = join(root, clientPackages[0].source, 'src/index.ts');
    // Force a new compilation while retaining a valid old artifact as fallback.
    await writeFile(source, 'export const value = 2;\n');
    const compiler = fixtureCompiler(() => {
      if (mutation === 'edit-source') writeFileSync(source, 'export const value = 3;\n');
      if (mutation === 'add-source') writeFileSync(join(dirname(source), 'added.ts'), 'export const added = true;\n');
      if (mutation === 'delete-source') unlinkSync(source);
      if (mutation === 'edit-lock') writeFileSync(join(root, 'packages/h2i-client-adapter/package-lock.json'), '{"changed":true}');
      if (mutation === 'edit-builder') writeFileSync(join(root, 'packages/h2i-client-adapter/scripts/build-engines.mjs'), '// modified during emit\n');
    });
    await assert.rejects(buildClientEngines({ repository: root, compiler }), error => error.code === 'CLIENT_BUILD_INPUTS_CHANGED');
    assert.equal(await readFile(pointer, 'utf8'), original);
    assert.equal((await currentClientArtifacts(root)).root, first.root);
  });
});
test('output preflight rejects state/cache junctions before creating files in their target', async t => {
  for (const level of ['state', 'engines']) await t.test(level, async t => {
    const root = await buildFixture(t), external = join(root, 'external-target'); await mkdir(external);
    if (level === 'engines') await mkdir(join(root, '.state'));
    const link = join(root, level === 'state' ? '.state' : '.state/client-engines');
    await symlink(external, link, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      await assert.rejects(buildClientEngines({ repository: root, compiler: fixtureCompiler(() => assert.fail('must not compile')) }), /Redirected client build directory/);
      assert.deepEqual(await readdir(external), []);
    } finally { await unlink(link); }
  });
});
