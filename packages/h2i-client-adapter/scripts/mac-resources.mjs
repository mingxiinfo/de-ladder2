import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { join, resolve, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { prepareClientEngines } from '../../../scripts/lib/engine-artifacts.mjs';
import { clientRepository } from '../src/client-artifacts.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const same = (left, right) => process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
const invalid = () => new Error('Mac network resources do not match the pinned platform package');

export async function verifyMacClientResources(directory, resource) {
  const root = resolve(directory), info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink() || !same(await realpath(root), root)) throw invalid();
  if (!Array.isArray(resource?.files) || !resource.files.length || resource.files.length > 16) throw invalid();
  const expected = new Set();
  for (const file of resource.files) {
    if (!/^[A-Za-z0-9_.-]+$/.test(file.name) || ['.', '..'].includes(file.name) || expected.has(file.name)
      || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > 16 * 1024 * 1024) throw invalid();
    expected.add(file.name);
    const path = join(root, file.name), stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size !== file.size || !same(await realpath(path), path)) throw invalid();
    if (hash(await readFile(path)) !== file.sha256) throw invalid();
  }
  const names = await readdir(root);
  if (names.length !== expected.size || names.some(name => !expected.has(name))) throw invalid();
  return { verifiedFiles: expected.size };
}

/** Prepared at build/dev startup; the installed client never downloads tools. */
export async function prepareMacClientResources({ repository = clientRepository, arch = process.arch, offline = false, prepare = prepareClientEngines } = {}) {
  if (!['arm64', 'x64'].includes(arch)) throw invalid();
  const root = resolve(repository), outputDir = join(root, '.state/client-network-resources', `darwin-${arch}`);
  const prepared = await prepare({ platform: 'darwin', arch, engines: ['wireguard'], cacheDir: join(root, '.state/client-engines'),
    outputDir, manifestPath: join(root, 'inventory/client-engine-artifacts.json'), offline });
  const pkg = prepared.packages?.[0], prefix = `resources/wireguard/darwin-${arch}/`;
  const expectedDirectory = resolve(outputDir, 'electron-plugin/packages/wireguard-engines', `darwin-${arch}`, prefix);
  if (prepared.packages.length !== 1 || prepared.platform !== 'darwin' || prepared.arch !== arch
    || pkg.name !== `@qpjoy/electron-core-wireguard-engine-darwin-${arch}` || !same(resolve(pkg.resourcesDirectory), expectedDirectory)) throw invalid();
  if (pkg.files.some(file => file.path !== prefix + basename(file.path))) throw invalid();
  const resource = { platform: 'darwin', arch, version: pkg.version, manifestDigest: prepared.manifestDigest,
    directory: expectedDirectory, target: `wireguard/darwin-${arch}`,
    files: pkg.files.map(file => ({ name: basename(file.path), size: file.size, sha256: file.sha256 })) };
  await verifyMacClientResources(resource.directory, resource);
  return resource;
}
