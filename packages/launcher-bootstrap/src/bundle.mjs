import { readFile, realpath, lstat } from 'node:fs/promises';
import { dirname, resolve, join, relative, isAbsolute, sep } from 'node:path';
import { createHash } from 'node:crypto';

// This is a startup-only input. The HTTP API never accepts executable locations.
export async function loadRuntimeBundle(file, { optional = false } = {}) {
  let value;
  try { value = JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (optional && error.code === 'ENOENT') return null; throw error; }
  if (value.schemaVersion !== 1 || value.kind !== 'launcher-runtime-bundle'
    || value.platform !== process.platform || value.arch !== process.arch) throw new Error('运行组件清单与当前平台不符。');
  const root = await realpath(dirname(resolve(file)));
  const result = {packageRoot:root,manifestFile:join(root,'package-manifest.json')};
  let manifestBytes;
  try { manifestBytes = await readFile(result.manifestFile); result.packageManifestDigest=createHash('sha256').update(manifestBytes).digest('hex'); }
  catch(error) { if(error.code!=='ENOENT')throw error;result.packageManifestDigest=null; }
  for (const key of ['coreDir', 'postgresDir', 'dnsDir', 'wireguardDir', 'serviceDir', 'openvpnDir']) {
    if (key === 'openvpnDir' && value[key] === undefined) continue;
    const path = value[key];
    if (typeof path !== 'string' || !path || isAbsolute(path) || path.includes('\\') || path.includes(':')
      || path.split('/').some(part => !part || part === '..' || part === '.')) throw new Error('运行组件路径无效。');
    const absolute = join(root, path), resolved = await realpath(absolute), rel = relative(root, resolved);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
      || resolved.toLowerCase() !== absolute.toLowerCase() || !(await lstat(absolute)).isDirectory()) throw new Error('运行组件路径被重定向或不是目录。');
    result[key] = resolved;
  }
  const helperDirectory = join(root, 'payload', 'elevation'), helperManifest = join(helperDirectory, 'helper-manifest.json');
  let helper, helperBytes;
  try { helperBytes = await readFile(helperManifest); helper = JSON.parse(helperBytes); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (helper !== undefined) {
    const executable = join(helperDirectory, 'QP Tunnel.exe');
    if (!helper || process.platform !== 'win32' || process.arch !== 'x64' || helper.schemaVersion !== 1 || helper.kind !== 'qp-tunnel-elevation-helper'
        || helper.executable !== 'QP Tunnel.exe' || helper.product !== 'QP Tunnel' || helper.platform !== 'win32' || helper.arch !== 'x64'
        || helper.signature !== 'unsigned-development' || !/^[a-f0-9]{64}$/.test(helper.sha256 || '') || !/^[a-f0-9]{64}$/.test(helper.configSha256 || '')) throw new Error('管理员授权组件清单无效。');
    const manifest = manifestBytes && JSON.parse(manifestBytes);
    const pinned = new Map();
    const required = new Set(['payload/elevation/qp tunnel.exe', 'payload/elevation/qp tunnel.exe.config', 'payload/elevation/helper-manifest.json']);
    for (const entry of manifest?.files || []) {
      const key = entry?.path?.toLowerCase();
      if (!required.has(key)) continue;
      if (pinned.has(key) || !/^[a-f0-9]{64}$/.test(entry.sha256 || '')) throw new Error('管理员授权组件未被完整运行包清单固定。');
      pinned.set(key, entry.sha256);
    }
    if (pinned.size !== required.size || pinned.get('payload/elevation/qp tunnel.exe') !== helper.sha256
        || pinned.get('payload/elevation/qp tunnel.exe.config') !== helper.configSha256
        || pinned.get('payload/elevation/helper-manifest.json') !== createHash('sha256').update(helperBytes).digest('hex')) throw new Error('管理员授权组件与完整运行包清单不符。');
    for (const path of [helperDirectory, helperManifest, executable, executable + '.config']) {
      const info = await lstat(path);
      if (info.isSymbolicLink() || (path === helperDirectory ? !info.isDirectory() : !info.isFile())
          || (await realpath(path)).toLowerCase() !== path.toLowerCase()) throw new Error('管理员授权组件路径被重定向。');
    }
    if (createHash('sha256').update(await readFile(executable)).digest('hex') !== helper.sha256) throw new Error('管理员授权组件摘要不符。');
    if (createHash('sha256').update(await readFile(executable + '.config')).digest('hex') !== helper.configSha256) throw new Error('管理员授权组件配置摘要不符。');
    result.elevationHelper = Object.freeze({ executable, sha256: helper.sha256, configSha256: helper.configSha256, authorization: Object.freeze({ appName: 'QP Tunnel', publisher: 'unknown', development: true }) });
  }
  return Object.freeze(result);
}
