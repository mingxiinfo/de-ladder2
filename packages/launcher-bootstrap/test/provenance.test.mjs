import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import test from 'node:test';
import { inspectSources } from '../src/provenance.mjs';

const manifest = JSON.parse(await readFile(new URL('../../../inventory/launcher-reuse.json', import.meta.url), 'utf8'));
const firstFile = manifest.modules[0].files[0];
const digest = value => createHash('sha256').update(value).digest('hex');

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'launcher-provenance-'));
  t.after(async () => {
    // Validate the recursive cleanup target within the task's temporary directory.
    const absolute = resolve(root);
    assert.ok(absolute.startsWith(`${resolve(tmpdir())}${sep}launcher-provenance-`));
    await rm(absolute, { recursive: true, force: true });
  });
  return root;
}

test('requires an explicit source root', async () => {
  await assert.rejects(inspectSources(), /sourceRoot must be explicitly provided/);
  await assert.rejects(inspectSources('   '), /sourceRoot must be explicitly provided/);
});

test('inventory covers fourteen groups using portable paths and recorded package metadata', () => {
  assert.deepEqual(manifest.modules.map(module => module.id), Array.from({ length: 14 }, (_, index) => `R${String(index + 1).padStart(2, '0')}`));
  assert.match(manifest.baseline.revision, /^[a-f0-9]{40}$/);
  assert.equal(manifest.baseline.worktreeStatus, 'not-inspected');
  for (const module of manifest.modules) {
    assert.ok(module.classification && module.files.length && module.packageIds.length);
    for (const file of module.files) {
      assert.ok(!file.path.startsWith('/') && !file.path.includes('\\') && !file.path.includes(':'));
      assert.ok(!file.path.split('/').includes('..'));
      assert.match(file.sha256, /^[a-f0-9]{64}$/);
    }
    for (const id of module.packageIds) {
      const pkg = manifest.packages.find(item => item.id === id);
      assert.ok(pkg?.name && pkg.version && pkg.buildEntrypoints.length);
      assert.ok(module.files.some(file => file.path === pkg.path));
    }
  }
});

test('reports absent listed files without scanning unrelated files or claiming a clean worktree', async t => {
  const root = await fixture(t);
  await writeFile(join(root, '.env'), 'SHOULD_NOT_BE_INSPECTED=private');
  await mkdir(join(root, 'keys'));
  await writeFile(join(root, 'keys', 'private.key'), 'SHOULD_NOT_BE_INSPECTED');
  const result = await inspectSources(root);
  assert.equal(result.status, 'missing');
  assert.equal(result.worktreeStatus, 'not-inspected');
  assert.equal(result.revision, null);
  assert.equal(result.revisionStatus, 'unavailable');
  assert.equal(result.modules.length, 14);
  for (const module of result.modules) {
    assert.equal(module.status, 'missing');
    for (const file of module.files) {
      assert.equal(file.status, 'missing');
      assert.equal(file.sha256, null);
      assert.ok(!file.path.includes('.env') && !file.path.includes('private.key'));
    }
  }
});

test('hashes exact listed contents and detects a subsequent change in a partial source directory', async t => {
  const root = await fixture(t);
  const path = join(root, ...firstFile.path.split('/'));
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, 'first fixture content\n');
  const first = (await inspectSources(root)).modules[0].files[0];
  assert.equal(first.status, 'changed');
  assert.equal(first.sha256, digest('first fixture content\n'));
  assert.equal(first.expectedSha256, firstFile.sha256);
  await writeFile(path, 'changed fixture content\n');
  const second = (await inspectSources(root)).modules[0].files[0];
  assert.equal(second.sha256, digest('changed fixture content\n'));
  assert.notEqual(second.sha256, first.sha256);
});

test('refuses a listed path redirected to another directory', async t => {
  const root = await fixture(t);
  const destination = join(root, 'unlisted');
  await mkdir(destination);
  const top = firstFile.path.split('/')[0];
  try {
    await symlink(destination, join(root, top), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') return t.skip('directory links are unavailable for this test account');
    throw error;
  }
  const redirected = join(destination, ...firstFile.path.split('/').slice(1));
  await mkdir(dirname(redirected), { recursive: true });
  await writeFile(redirected, 'not allowlisted under this path');
  const file = (await inspectSources(root)).modules[0].files[0];
  assert.equal(file.status, 'error');
  assert.equal(file.error, 'source-path-redirected');
  assert.equal(file.sha256, null);
});
