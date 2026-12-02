import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const sourceRoot = fileURLToPath(new URL('../../../', import.meta.url));
const execute = promisify(execFile);

/** Builds our own unsigned executable. Node and all third-party binaries are read-only. */
export async function buildElevationHelper(destination, { root = sourceRoot } = {}) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('管理员授权组件当前仅支持 Windows x64。');
  const output = join(resolve(destination), 'payload', 'elevation');
  await mkdir(output, { recursive: true });
  const executable = join(output, 'QP Tunnel.exe');
  const compiler = join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const native = join(root, 'packages', 'launcher-bootstrap', 'native', 'windows');
  try {
    await execute(compiler, ['/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/warnaserror+',
      '/reference:System.Web.Extensions.dll', '/out:' + executable,
      '/win32manifest:' + join(native, 'elevation-helper.manifest'), '/win32icon:' + join(root, 'console', 'brand', 'qpjoy-icon.ico'),
      join(native, 'elevation-helper.cs')], { windowsHide: true, timeout: 60000, maxBuffer: 1024 * 1024 });
  } catch (error) {
    throw new Error(`QP Tunnel 授权组件编译失败，请检查系统 .NET Framework C# 编译器。${error.stdout ? '\n' + error.stdout.trim() : ''}`);
  }
  const sha256 = createHash('sha256').update(await readFile(executable)).digest('hex');
  await copyFile(join(native, 'elevation-helper.config'), executable + '.config');
  const configSha256 = createHash('sha256').update(await readFile(executable + '.config')).digest('hex');
  const metadata = { schemaVersion: 1, kind: 'qp-tunnel-elevation-helper', executable: 'QP Tunnel.exe', product: 'QP Tunnel',
    platform: 'win32', arch: 'x64', signature: 'unsigned-development', sha256, configSha256 };
  await writeFile(join(output, 'helper-manifest.json'), JSON.stringify(metadata, null, 2) + '\n');
  return { executable, metadata };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== '--package-dir') throw new Error('用法：build-elevation-helper.mjs --package-dir <新运行包目录>');
  await buildElevationHelper(resolve(args[1]));
}
