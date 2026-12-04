import test from 'node:test';
import assert from 'node:assert/strict';
import { extensionCatalog, validateExtensionManifest } from '../src/extension-manifest.mjs';

const manifest = () => ({ schemaVersion: 1, apiVersion: 1, id: 'example.diagnostics', name: '诊断扩展', description: '审核清单测试。',
  packageName: '@example/diagnostics', version: '1.0.0', sha256: 'a'.repeat(64), platforms: ['win32-x64'], permissions: ['diagnostics:read'] });

test('extension review requires fixed package identity, API compatibility, digest and bounded permissions', () => {
  assert.deepEqual(validateExtensionManifest(manifest()), manifest());
  for (const patch of [
    { schemaVersion: 2 }, { apiVersion: 2 }, { version: 'latest' }, { version: '^1.0.0' }, { version: '01.0.0' },
    { sha256: '' }, { packageName: 'https://example.com/plugin.tgz' }, { packageName: '../plugin' },
    { permissions: ['system:exec:*'] }, { permissions: ['network:capture', 'network:capture'] },
    { platforms: ['unknown-x64'] }, { platforms: [] }, { entry: 'arbitrary.mjs' }, { postinstall: 'arbitrary command' }
  ]) assert.throws(() => validateExtensionManifest({ ...manifest(), ...patch }), { code: 'EXTENSION_MANIFEST_INVALID' });
});

test('planned extension catalog never claims an installable or active package', () => {
  const catalog = extensionCatalog();
  assert.equal(catalog.length, 3);
  for (const item of catalog) {
    assert.equal(item.status, 'planned'); assert.equal(item.available, false);
    assert.equal(item.packageName, undefined); assert.equal(item.version, undefined);
  }
  catalog[0].status = 'active'; assert.equal(extensionCatalog()[0].status, 'planned');
});
