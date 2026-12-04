import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { prepareMacClientResources, verifyMacClientResources } from '../scripts/mac-resources.mjs';
import { clientRepository } from '../src/client-artifacts.mjs';
const hash = value => createHash('sha256').update(value).digest('hex');

test('Mac resources use fixed preparation and reject missing, modified or extra files', async t => {
  const root = await mkdtemp(join(clientRepository, '.state/mac-resources-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const arch of ['arm64', 'x64']) {
    const prefix = `resources/wireguard/darwin-${arch}/`, base = join(root, '.state/client-network-resources', `darwin-${arch}`);
    const directory = join(base, 'electron-plugin/packages/wireguard-engines', `darwin-${arch}`, prefix), files = [];
    for (const name of ['wg', 'wireguard-go', 'COPYING']) {
      const data = Buffer.from(`fixture-${name}`), path = join(directory, name);
      await mkdir(dirname(path), { recursive: true }); await writeFile(path, data);
      files.push({ path: prefix + name, size: data.length, sha256: hash(data) });
    }
    const prepare = async options => {
      assert.deepEqual(options.engines, ['wireguard']); assert.equal(options.platform, 'darwin'); assert.equal(options.arch, arch);
      assert.equal(options.offline, true); assert.equal(options.outputDir, base);
      assert.equal(options.manifestPath, join(root, 'inventory/client-engine-artifacts.json'));
      return { platform: 'darwin', arch, manifestDigest: 'a'.repeat(64), packages: [{ name: `@qpjoy/electron-core-wireguard-engine-darwin-${arch}`, version: '0.1.2', resourcesDirectory: directory, files }] };
    };
    const resource = await prepareMacClientResources({ repository: root, arch, offline: true, prepare });
    assert.equal(resource.target, `wireguard/darwin-${arch}`); assert.equal(resource.files.length, 3);
    assert.deepEqual(await verifyMacClientResources(directory, resource), { verifiedFiles: 3 });
    await writeFile(join(directory, 'extra'), 'unexpected');
    await assert.rejects(verifyMacClientResources(directory, resource), /pinned platform/);
    await rm(join(directory, 'extra'));
    const original = await readFile(join(directory, 'wg'));
    await writeFile(join(directory, 'wg'), Buffer.alloc(original.length));
    await assert.rejects(verifyMacClientResources(directory, resource), /pinned platform/);
    await rm(join(directory, 'wg'));
    await assert.rejects(verifyMacClientResources(directory, resource), /ENOENT/);
  }
  await assert.rejects(prepareMacClientResources({ repository: root, arch: 'universal', prepare: () => assert.fail('must not prepare') }), /pinned platform/);
});
