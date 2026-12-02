import { readFile, readdir, lstat, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, relative, resolve, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const clientRepository = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const clientPackages = Object.freeze([
  { key: 'core', name: '@qpjoy/mx-launcher-core', source: 'architecture/mx-launcher/packages/launcher-core', entry: 'dist/index.js', type: 'module' },
  { key: 'wireguardCore', name: '@qpjoy/electron-core-wireguard', source: 'architecture/mx-launcher/electron-plugin/packages/electron-core-wireguard', entry: 'dist/index.js', type: 'commonjs' },
  { key: 'wireguard', name: '@qpjoy/electron-launcher', source: 'architecture/mx-launcher/packages/electron-launcher', entry: 'dist/wireguard.js', type: 'module' }
]);
export const clientHash = value => createHash('sha256').update(value).digest('hex');
const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const allowed = name => typeof name === 'string' && !isAbsolute(name) && !name.includes('\\') && !name.includes(':')
  && name.split('/').every(part => part && part !== '.' && part !== '..');

export async function plainClientFile(path) {
  const expected = resolve(path), info = await lstat(expected);
  if (!info.isFile() || info.isSymbolicLink() || !same(await realpath(expected), expected)) throw new Error('Client artifact/source must be a regular, non-redirected file');
  return readFile(expected);
}

export async function verifyClientArtifacts(root, expectedDigest) {
  if (!isAbsolute(root) || !same(await realpath(root), resolve(root))) throw new Error('Client artifact directory is redirected');
  const raw = await plainClientFile(join(root, 'client-engine-manifest.json'));
  if (expectedDigest && clientHash(raw) !== expectedDigest) throw new Error('Client engine manifest digest mismatch');
  const manifest = JSON.parse(raw);
  if (manifest.schemaVersion !== 1 || manifest.kind !== 'qp-tunnel-client-engines' || !/^[a-f0-9]{64}$/.test(manifest.sourceDigest)
      || !Array.isArray(manifest.files)) throw new Error('Unsupported client engine manifest');
  const expected = new Map();
  for (const file of manifest.files) {
    if (!allowed(file.path) || !file.path.startsWith('node_modules/@qpjoy/') || !/^[a-f0-9]{64}$/.test(file.sha256) || expected.has(file.path)) throw new Error('Invalid client engine file list');
    expected.set(file.path, file.sha256);
  }
  let count = 0;
  async function visit(directory) {
    if (!same(await realpath(directory), directory)) throw new Error('Client artifact directory is redirected');
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name), name = relative(root, path).split(sep).join('/');
      if (entry.isSymbolicLink()) throw new Error('Linked client engine artifact');
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile() && name === 'client-engine-manifest.json') continue;
      else if (entry.isFile() && expected.get(name) === clientHash(await plainClientFile(path))) count++;
      else throw new Error('Unexpected or modified client engine artifact');
    }
  }
  await visit(root);
  if (count !== expected.size) throw new Error('Missing client engine artifacts');
  for (const item of clientPackages) {
    const prefix = `node_modules/${item.name}/`, metadata = JSON.parse(await plainClientFile(join(root, prefix, 'package.json')));
    if (metadata.name !== item.name || !expected.has(prefix + item.entry) || !expected.has(prefix + 'package.json')) throw new Error('Client package contract mismatch');
  }
  return { root, manifest, manifestDigest: clientHash(raw), definitions: clientPackages.map(item => ({ ...item, root: join(root, 'node_modules', item.name) })) };
}

export async function currentClientArtifacts(repository = clientRepository) {
  const base = resolve(repository, '.state/client-engines');
  let pointer;
  try { pointer = JSON.parse(await plainClientFile(join(base, 'current.json'))); }
  catch (error) { if (error.code === 'ENOENT') throw Object.assign(new Error('请先运行 npm run connect:build，构建本仓 Connect 引擎。'), { code: 'CLIENT_BUILD_REQUIRED' }); throw error; }
  if (pointer.schemaVersion !== 1 || !/^build-[a-f0-9-]{36}$/.test(pointer.directory) || !/^[a-f0-9]{64}$/.test(pointer.manifestDigest)) throw new Error('Invalid client artifact pointer');
  return verifyClientArtifacts(join(base, pointer.directory), pointer.manifestDigest);
}
