import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { auditSourceFiles } from '../check-source-tree.mjs';

test('source guard keeps code, lockfiles and licenses but rejects engine artifacts and disguised binaries', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'qp-source-audit-'));
  try {
    const files = { 'architecture/core/src/main.ts': 'export const ready=true;', 'architecture/core/pnpm-lock.yaml': 'lockfileVersion: 9', 'architecture/core/LICENSE': 'license', 'payload/wireguard.exe': 'binary', 'payload/mihomo.gz': 'binary', 'architecture/core/src/hidden.js': Buffer.from([0, 1, 2]) };
    for (const [path, value] of Object.entries(files)) { const file = join(parent, path); await mkdir(join(file, '..'), { recursive: true }); await writeFile(file, value); }
    const valid = await auditSourceFiles(parent, Object.keys(files).slice(0, 3)); assert.equal(valid.passed, true);
    const result = await auditSourceFiles(parent, Object.keys(files));
    assert.deepEqual(result.failures.map(item => item.code).sort(), ['BINARY_DISGUISED_AS_SOURCE', 'GENERATED_OR_ENGINE_ARTIFACT', 'GENERATED_OR_ENGINE_ARTIFACT']);
    assert.equal((await auditSourceFiles(parent, ['../outside'])).failures[0].code, 'INVALID_SOURCE_PATH');
  } finally {
    const target = resolve(parent), boundary = resolve(tmpdir()), rel = relative(boundary, target);
    assert.ok(!isAbsolute(rel) && rel && !rel.startsWith('..'));
    await rm(target, { recursive: true, force: true });
  }
});
