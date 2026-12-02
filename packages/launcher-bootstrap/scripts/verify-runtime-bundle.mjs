import { createReadStream } from 'node:fs';
import { readFile, lstat, realpath, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { loadRuntimeBundle } from '../src/bundle.mjs';
import { parallelFiles } from '../../launcher-runtime/src/parallel.mjs';

const samePath = (left, right) => process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export async function fileDigest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
export async function regularPath(file, type = 'file') {
  const entry = await lstat(file);
  if (entry.isSymbolicLink() || !(type === 'directory' ? entry.isDirectory() : entry.isFile()) || !samePath(await realpath(file), resolve(file))) {
    throw new Error(`运行包路径包含链接或类型不符：${file}`);
  }
}
const validRelative = value => typeof value === 'string' && value.length > 0 && !isAbsolute(value)
  && !/[\\:\x00-\x1f\x7f<>"|?*]/.test(value) && value.split('/').every(part => part && part !== '.' && part !== '..');

export async function packageFiles(root) {
  await regularPath(root, 'directory');
  const files = [];
  async function walk(directory) {
    await regularPath(directory, 'directory');
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name), name = relative(root, absolute).split(sep).join('/');
      if (entry.isSymbolicLink()) throw new Error(`运行包包含链接：${name}`);
      if (entry.isDirectory()) await walk(absolute);
      else {
        if (!entry.isFile() || !validRelative(name)) throw new Error(`运行包包含无效文件：${name}`);
        if (name !== 'package-manifest.json') files.push({ path: name, sha256: null });
      }
    }
  }
  await walk(root);
  await parallelFiles(files, async entry => { await regularPath(join(root, entry.path)); entry.sha256 = await fileDigest(join(root, entry.path)); });
  return files.sort((left, right) => left.path.localeCompare(right.path));
}

/** Read only. Explicit bundle paths are caller-trusted; default delivery paths also pin this manifest to the verified archive. */
export async function verifyRuntimeBundle(file, { expectedManifestDigest } = {}) {
  file = resolve(file);
  const root = dirname(file), manifestFile = join(root, 'package-manifest.json');
  await regularPath(root, 'directory'); await regularPath(file); await regularPath(manifestFile);
  const bytes = await readFile(manifestFile), manifestDigest = digest(bytes);
  if (expectedManifestDigest && expectedManifestDigest !== manifestDigest) throw new Error('运行包清单与交付记录或原始压缩包不一致。');
  const manifest = JSON.parse(bytes);
  if (manifest.schemaVersion !== 1 || manifest.stage !== 'native-runtime' || manifest.platform !== process.platform || manifest.arch !== process.arch
      || !Array.isArray(manifest.files) || !manifest.files.length || manifest.files.length > 50000) throw new Error('运行包完整性清单无效或与当前平台不符。');
  const expected = new Map();
  for (const entry of manifest.files) {
    if (!validRelative(entry?.path) || entry.path === 'package-manifest.json' || !/^[a-f0-9]{64}$/.test(entry.sha256 || '')) throw new Error('运行包完整性清单包含无效路径或摘要。');
    const key = process.platform === 'win32' ? entry.path.toLowerCase() : entry.path;
    if (expected.has(key)) throw new Error('运行包完整性清单包含重复路径。');
    expected.set(key, entry.sha256);
  }
  if (!expected.has('runtime-bundle.json')) throw new Error('完整性清单缺少 runtime-bundle.json。');
  const files = await packageFiles(root);
  if (files.length !== expected.size) throw new Error('运行包文件数量与清单不符，请重新解压完整包。');
  for (const entry of files) {
    const key = process.platform === 'win32' ? entry.path.toLowerCase() : entry.path;
    if (expected.get(key) !== entry.sha256) throw new Error(`运行包文件缺失或摘要不符：${entry.path}`);
  }
  const bundle = await loadRuntimeBundle(file);
  if (bundle.packageManifestDigest !== manifestDigest) throw new Error('校验期间运行包清单发生变化，请重试。');
  return { file, root, manifest, manifestDigest, filesVerified: files.length, bundle };
}
