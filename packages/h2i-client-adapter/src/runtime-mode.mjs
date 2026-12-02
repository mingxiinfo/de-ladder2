import { dirname, isAbsolute, join, posix, resolve, win32 } from 'node:path';
import { lstat, mkdir, realpath } from 'node:fs/promises';

export const clientDevelopmentHelp = '用法：npm run connect:dev [-- --source-root <旧 v1 的绝对路径>]\n默认从本仓源码构建，不需要 v1 目录。--source-root 只用于显式兼容旧制品；成品仅加载包内依赖。';

/** app.isPackaged is the authority; no argument or environment variable can change it. */
export function clientRuntimeMode({ packaged = false, args = [], env = process.env, strict = false, platform = process.platform } = {}) {
  const notices = [], externalArgument = args.some(value => value === '--source-root' || value.startsWith('--source-root='));
  if (packaged) {
    if (externalArgument || env.QP_TUNNEL_SOURCE_ROOT) notices.push('成品模式已忽略外部源码设置，仅加载包内依赖。');
    return { mode: 'packaged', packaged: true, sourceRoot: undefined, notices, help: false };
  }
  if (env.QP_TUNNEL_SOURCE_ROOT) notices.push('已忽略 QP_TUNNEL_SOURCE_ROOT；开发默认使用本仓源码。兼容旧制品请显式传 --source-root。');
  let sourceRoot, help = false;
  const paths = platform === 'win32' ? win32 : posix;
  for (let i = 0; i < args.length; i++) {
    const argument = args[i];
    if (argument === '--help' || argument === '-h') { help = true; continue; }
    if (argument === '--source-root' || argument.startsWith('--source-root=')) {
      if (sourceRoot !== undefined) throw new Error(clientDevelopmentHelp);
      const value = argument === '--source-root' ? args[++i] : argument.slice('--source-root='.length);
      if (!value || !paths.isAbsolute(value)) throw new Error('--source-root 必须是旧 v1 已构建制品的绝对路径。');
      sourceRoot = paths.normalize(value); continue;
    }
    if (strict) throw new Error(clientDevelopmentHelp);
  }
  return { mode: sourceRoot ? 'legacy-development' : 'canonical-development', packaged: false, sourceRoot, notices, help };
}

async function ensurePlainDirectory(path) {
  let info;
  try { info = await lstat(path); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    await ensurePlainDirectory(parent);
    try { await mkdir(path); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    info = await lstat(path);
  }
  const actual = await realpath(path), expected = resolve(path);
  const same = process.platform === 'win32' ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
  if (!info.isDirectory() || info.isSymbolicLink() || !same) throw new Error('客户端数据目录不是可验证的真实目录，未更改其内容。');
}

/** Create before Electron setPath; never chmod/chown appData or split dev/product identities. */
export async function prepareClientUserData({ appData, smokeOutput } = {}) {
  if (typeof appData !== 'string' || !isAbsolute(appData) || (smokeOutput !== undefined && (typeof smokeOutput !== 'string' || !isAbsolute(smokeOutput)))) throw new Error('Client data paths must be absolute');
  const directory = smokeOutput === undefined ? join(appData, 'QPJoy Connect') : join(smokeOutput, 'electron-data');
  await ensurePlainDirectory(directory);
  return directory;
}
