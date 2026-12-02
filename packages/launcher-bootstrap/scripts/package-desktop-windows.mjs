import { cp, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileDigest, packageFiles, verifyRuntimeBundle } from './verify-runtime-bundle.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const execute = promisify(execFile);
if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('当前桌面分发仅验收 Windows x64。');
const args = process.argv.slice(2), options = {};
while (args.length) {
  const flag = args.shift();
  if (!['--internal-dir', '--electron-archive', '--rcedit'].includes(flag) || !args.length || options[flag]) throw new Error('用法：package-desktop-windows.mjs --internal-dir <已验证Internal目录> --rcedit <rcedit.exe> [--electron-archive <官方ZIP>]');
  options[flag] = resolve(args.shift());
}
if (!options['--internal-dir'] || !options['--rcedit']) throw new Error('必须提供 Internal 目录与 rcedit；不会下载或运行未知的资源编辑器。');
const internal = await verifyRuntimeBundle(join(options['--internal-dir'], 'runtime-bundle.json'));
const inventory = JSON.parse(await readFile(join(root, 'inventory', 'launcher-desktop-artifacts.json'), 'utf8'));
const electron = inventory.electron;
const electronArchive = options['--electron-archive'] || join(root, '.state', 'downloads', electron.filename);
if (await fileDigest(electronArchive) !== electron.sha256) throw new Error('Electron 官方 ZIP 摘要与固定清单不符。');
const metadata = JSON.parse(await readFile(join(root, 'packages/launcher-desktop/package.json'), 'utf8'));
const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '');
const name = `qpjoy-internal-win32-x64-${metadata.version}-${stamp}`, destination = join(root, 'dist', name);
await mkdir(destination);
await execute('tar.exe', ['-xf', electronArchive, '-C', destination], { windowsHide: true, maxBuffer: 1024 * 1024 });
if ((await readFile(join(destination, 'version'), 'utf8')).trim() !== electron.version) throw new Error('Electron 解压版本不一致。');
const executable = join(destination, 'QPTunnel.exe');
await rename(join(destination, 'electron.exe'), executable);
await execute(options['--rcedit'], [executable, '--set-icon', join(root, 'console/brand/qpjoy-icon.ico'),
  '--set-version-string', 'ProductName', 'QP Tunnel Internal', '--set-version-string', 'FileDescription', 'QP Tunnel Internal',
  '--set-version-string', 'CompanyName', 'QP Tunnel', '--set-version-string', 'OriginalFilename', 'QPTunnel.exe',
  '--set-version-string', 'InternalName', 'QPTunnel', '--set-file-version', metadata.version, '--set-product-version', metadata.version], { windowsHide: true });
const app = join(destination, 'resources', 'app');
await cp(internal.root, app, { recursive: true, force: false, errorOnExist: true });
await writeFile(join(app, 'package.json'), JSON.stringify({ name: 'qpjoy-internal', productName: 'QP Tunnel Internal', version: metadata.version,
  private: true, type: 'module', main: 'packages/launcher-desktop/electron/main.mjs' }, null, 2) + '\n');
const manifest = { ...internal.manifest, desktop: { product: 'QP Tunnel Internal', electronVersion: electron.version, webConsole: true }, files: await packageFiles(app) };
await writeFile(join(app, 'package-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
const verified = await verifyRuntimeBundle(join(app, 'runtime-bundle.json'));
await writeFile(join(destination, 'StartWeb.cmd'), '@echo off\r\nsetlocal\r\n"%~dp0resources\\app\\runtime\\node.exe" "%~dp0resources\\app\\packages\\launcher-bootstrap\\src\\cli.mjs" serve --state-dir "%APPDATA%\\QPJoy\\InternalDesktop" --open\r\nif errorlevel 1 pause\r\n', 'ascii');
await writeFile(join(destination, 'README.txt'), `QP Tunnel Internal ${metadata.version}\r\n\r\n运行 QPTunnel.exe。首次安装隧道与系统服务时，开始安装时会弹出 Windows 权限确认；日常可用普通权限启动。首次进入三步安装向导，部署后进入概览；高级设置使用同一配置与后台检查。\r\n\r\n窗口关闭后保留托盘与安装任务，菜单可打开网页控制台或退出。任务进行中禁止退出。已安装的后台由系统服务管理，关闭桌面不停止它。单独使用网页时运行 StartWeb.cmd；桌面已打开时请用应用菜单打开网页，两个入口共用配置，不重复启动。\r\n\r\n这是未签名的 Windows 开发测试包。可运行界面不等于公网安装已验收。Linux/macOS 完整原生安装、已部署网络参数的变更维护仍在实施中；受保护配置不能被普通保存覆盖。\r\n\r\n内含独立 Node、PostgreSQL、Core/Identity、CoreDNS、WireGuard、OpenVPN 和服务组件，不需要安装 npm、Docker 或访问 v1 源仓库。Electron ${electron.version} 官方许可证及第三方声明保留在 LICENSE 与 LICENSES.chromium.html；后台组件许可证见 resources/app。\r\n`, 'utf8');
const files = await packageFiles(destination);
const record = { schemaVersion: 1, kind: 'qpjoy-internal-desktop', product: 'QP Tunnel Internal', version: metadata.version, platform: 'win32', arch: 'x64',
  executable: 'QPTunnel.exe', electron: { version: electron.version, source: electron.url, archiveSha256: electron.sha256 },
  runtimeManifestSha256: verified.manifestDigest, verification: { fileIntegrity: true, desktopSmoke: false, remoteInstallation: false, publicH2i: false }, files };
await writeFile(join(destination, 'desktop-build-manifest.json'), JSON.stringify(record, null, 2) + '\n');
const archive = destination + '.zip';
await execute('tar.exe', ['-a', '-c', '-f', archive, '-C', dirname(destination), name], { windowsHide: true, maxBuffer: 1024 * 1024 });
const sha256 = await fileDigest(archive);
await writeFile(archive + '.sha256', `${sha256}  ${name}.zip\n`);
console.log(JSON.stringify({ directory: destination, archive, sha256, electronVersion: electron.version, runtimeFilesVerified: verified.filesVerified, files: files.length, runtimeManifestSha256: verified.manifestDigest }, null, 2));
