import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, lstat, readdir, symlink, unlink, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { clientRuntimeMode, prepareClientUserData, clientDevelopmentHelp } from '../src/runtime-mode.mjs';
import { loadClientEngine } from '../src/development-engine.mjs';
import { clientPackages } from '../src/client-artifacts.mjs';

async function temporary(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'qp-runtime-mode-')));
  t.after(() => rm(root, { recursive: true, force: true })); return root;
}
async function bundled(t) {
  const root = await temporary(t);
  for (const item of clientPackages) {
    const directory = join(root, 'node_modules', item.name); await mkdir(join(directory, 'dist'), { recursive: true });
    await writeFile(join(directory, 'package.json'), JSON.stringify({ name: item.name }));
    await writeFile(join(directory, item.entry), '// bundled fixture');
  }
  return root;
}

test('Mac and Windows development defaults ignore legacy environment and allow only explicit legacy CLI', () => {
  for (const platform of ['darwin', 'win32']) {
    const path = platform === 'darwin' ? '/Users/fixture/v1' : 'C:\\fixture\\v1';
    const env = { QP_TUNNEL_SOURCE_ROOT: path, NODE_ENV: 'production' };
    const canonical = clientRuntimeMode({ platform, env, strict: true });
    assert.equal(canonical.mode, 'canonical-development'); assert.equal(canonical.sourceRoot, undefined); assert.equal(canonical.packaged, false);
    assert.match(canonical.notices[0], /已忽略 QP_TUNNEL_SOURCE_ROOT/);
    for (const args of [['--source-root', path], [`--source-root=${path}`]]) {
      const legacy = clientRuntimeMode({ platform, env, args, strict: true });
      assert.equal(legacy.mode, 'legacy-development'); assert.equal(legacy.sourceRoot, path);
    }
    assert.throws(() => clientRuntimeMode({ platform, args: ['--source-root', 'relative'], strict: true }), /绝对/);
    assert.throws(() => clientRuntimeMode({ platform, args: ['--source-root', path, '--source-root', path], strict: true }), /用法/);
  }
  assert.equal(clientRuntimeMode({ args: ['--help'], strict: true }).help, true); assert.match(clientDevelopmentHelp, /不需要 v1/);
});

test('Mac and Windows packaged mode ignores hostile environment and source/development arguments', async t => {
  const applicationRoot = await bundled(t);
  for (const platform of ['darwin', 'win32']) {
    const mode = clientRuntimeMode({ packaged: true, platform, env: { QP_TUNNEL_SOURCE_ROOT: 'untrusted-relative', NODE_ENV: 'development' },
      args: ['--source-root', '/outside', '--source-root=../../outside', '--development', '--dev', '--help'] });
    assert.equal(mode.mode, 'packaged'); assert.equal(mode.sourceRoot, undefined); assert.equal(mode.help, false);
    assert.match(mode.notices[0], /仅加载包内/);
    const loaded = [], value = await loadClientEngine({ packaged: true, platform, sourceRoot: '../../untrusted', repository: '/outside', applicationRoot,
      load: async path => { loaded.push(path); return { bundled: true }; } });
    const selected = clientPackages.filter(item => item.key !== 'wireguard' || platform === 'win32');
    assert.deepEqual(loaded, selected.map(item => pathToFileURL(join(applicationRoot, 'node_modules', item.name, item.entry)).href));
    assert.equal(value.core.bundled, true); if (platform === 'darwin') assert.deepEqual(value.wireguard, {});
  }
});

test('missing bundled dependencies fail before import and never search an external checkout or parent node_modules', async t => {
  const applicationRoot = await bundled(t), missing = clientPackages[1];
  await unlink(join(applicationRoot, 'node_modules', missing.name, missing.entry));
  let loaded = 0;
  await assert.rejects(loadClientEngine({ packaged: true, applicationRoot, sourceRoot: applicationRoot, load: async () => { loaded++; } }), /ENOENT/);
  assert.equal(loaded, 0);
});

test('packaged dependency directory junctions are rejected instead of loading an outside package', async t => {
  const root = await temporary(t), applicationRoot = join(root, 'app'), external = join(root, 'external');
  await mkdir(applicationRoot); await mkdir(external);
  for (const item of clientPackages) {
    const directory = join(external, item.name); await mkdir(join(directory, 'dist'), { recursive: true });
    await writeFile(join(directory, 'package.json'), JSON.stringify({ name: item.name })); await writeFile(join(directory, item.entry), '// outside');
  }
  const link = join(applicationRoot, 'node_modules'); await symlink(external, link, process.platform === 'win32' ? 'junction' : 'dir');
  try { await assert.rejects(loadClientEngine({ packaged: true, applicationRoot, load: async () => assert.fail('must not import outside') }), /non-redirected/); }
  finally { await unlink(link); }
});

test('clean userData and smoke directories exist before setPath and keep one shared development/product identity', async t => {
  const root = await temporary(t), appData = join(root, 'appData'); await mkdir(appData);
  const modeBefore = (await lstat(appData)).mode;
  const first = await prepareClientUserData({ appData });
  assert.equal(first, join(appData, 'QPJoy Connect')); assert.equal((await lstat(first)).isDirectory(), true);
  assert.equal(await prepareClientUserData({ appData }), first); assert.equal((await lstat(appData)).mode, modeBefore);
  const smoke = await prepareClientUserData({ appData, smokeOutput: join(root, 'new-smoke/output') });
  assert.equal(smoke, join(root, 'new-smoke/output/electron-data')); assert.equal((await lstat(smoke)).isDirectory(), true);
  assert.deepEqual(await readdir(appData), ['QPJoy Connect']);
});

test('userData refuses files and redirected directories without changing their target', async t => {
  const root = await temporary(t), appData = join(root, 'appData'), external = join(root, 'external'); await mkdir(appData); await mkdir(external);
  const data = join(appData, 'QPJoy Connect'); await writeFile(data, 'existing');
  await assert.rejects(prepareClientUserData({ appData }), /真实目录/); await unlink(data);
  await symlink(external, data, process.platform === 'win32' ? 'junction' : 'dir');
  try { await assert.rejects(prepareClientUserData({ appData }), /真实目录/); assert.deepEqual(await readdir(external), []); }
  finally { await unlink(data); }
  await assert.rejects(prepareClientUserData({ appData, smokeOutput: 'relative' }), /absolute/);
});
