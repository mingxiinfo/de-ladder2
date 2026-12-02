import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { adminAssetMap, assertSelfContained, collectBuildInputs } from '../scripts/build-core.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'launcher-core-inputs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function put(path, value) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), value);
  }
  const prefix = 'electron-dock/mx-launcher/server';
  await put(`${prefix}/package.json`, '{"type":"module"}');
  await put(`${prefix}/pnpm-lock.yaml`, "lockfileVersion: '9.0'\n");
  await put(`${prefix}/tsconfig.json`, '{"compilerOptions":{}}');
  await put(`${prefix}/src/index.ts`, 'export const value = 1;');
  return { root, put, prefix };
}

test('build input evidence hashes production source without collecting credentials or tests', async t => {
  const { root, put, prefix } = await fixture(t);
  await put(`${prefix}/src/index.test.ts`, 'not a production input');
  await put(`${prefix}/src/.env`, 'must not be read');
  await put(`${prefix}/src/keys/private.ts`, 'must not be read');
  await put(`${prefix}/.env`, 'must not be read');
  const before = await collectBuildInputs(root, { admin: false });
  assert.equal(before.inputs.length, 4);
  assert.ok(before.inputs.every(input => /^[a-f0-9]{64}$/.test(input.sha256)));
  await put(`${prefix}/src/index.ts`, 'export const value = 2;');
  const after = await collectBuildInputs(root, { admin: false });
  assert.notEqual(before.inputs.find(input => input.path.endsWith('/index.ts')).sha256,
    after.inputs.find(input => input.path.endsWith('/index.ts')).sha256);
  assert.equal(await readFile(join(root, prefix, '.env'), 'utf8'), 'must not be read');
});

test('missing locked inputs fail instead of silently building partial Core', async t => {
  const { root, prefix } = await fixture(t);
  await rm(join(root, prefix, 'pnpm-lock.yaml'));
  await assert.rejects(collectBuildInputs(root, { admin: false }), { code: 'ENOENT' });
  await assert.rejects(collectBuildInputs(), /explicit v1 sourceRoot/);
});

test('artifact verifier rejects external dependency junctions', async t => {
  const { root } = await fixture(t);
  const artifact = join(root, 'artifact'), external = join(root, 'external');
  await mkdir(artifact); await mkdir(external);
  await writeFile(join(artifact, 'entry.js'), 'export {};');
  assert.equal(await assertSelfContained(artifact), 1);
  await symlink(external, join(artifact, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(assertSelfContained(artifact), /Non-portable dependency link/);
});

test('admin asset list includes browser dependency closure without desktop/native entrypoints', () => {
  const targets = adminAssetMap.map(asset => asset.target);
  for (const target of ['index.html', 'admin-session.js', 'ui-design/tokens.css', 'ui-design/select.js',
    'node_modules/three/build/three.module.js', 'node_modules/three/build/three.core.js', 'node_modules/three/LICENSE']) {
    assert.ok(targets.includes(target));
  }
  assert.ok(targets.every(target => !/main\.cjs|preload\.cjs|\.env|native\//.test(target)));
  assert.equal(new Set(targets).size, targets.length);
});
