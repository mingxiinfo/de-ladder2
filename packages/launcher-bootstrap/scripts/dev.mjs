#!/usr/bin/env node
import { cp, copyFile, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { digest, fileDigest, packageFiles, regularPath, verifyRuntimeBundle } from './verify-runtime-bundle.mjs';
import { buildElevationHelper } from './build-elevation-helper.mjs';

const workspace = fileURLToPath(new URL('../../../', import.meta.url));
const execute = promisify(execFile);
const sourceEntries = ['packages/launcher-bootstrap/src', 'packages/launcher-bootstrap/ui', 'packages/launcher-bootstrap/examples', 'packages/launcher-bootstrap/native', 'packages/launcher-bootstrap/package.json',
  'packages/launcher-bootstrap/scripts/verify-runtime-bundle.mjs', 'packages/launcher-desktop/src', 'packages/launcher-desktop/electron', 'packages/launcher-desktop/package.json',
  'packages/launcher-runtime/src', 'packages/launcher-runtime/ui', 'packages/launcher-runtime/node_modules', 'packages/launcher-runtime/package.json', 'packages/launcher-runtime/package-lock.json', 'console/ui-design/dist', 'console/brand'];
const help = `Launcher 源码开发入口（Node.js 22.12+）

  npm run setup                  安装源码运行依赖
  npm run dev                    启动当前源码 UI / API，端口 18099
  npm run dev:bundle              复制已验证组件与当前源码，再启动可安装开发快照
  npm run verify:package         只读核对默认交付包
  npm run dev -- --runtime-bundle <清单.json> [--port 18099] [--no-open]

默认状态目录：.state/launcher-dev/<platform>-<arch>，不使用正式包状态。
Windows 自动读取 dist/launcher-windows-delivery.json；其他平台可显式指定同平台运行包。
无运行组件时仍可开发配置界面；不代表 Linux/macOS 完整安装已经实现。
源码修改不自动重启后台，也不更新已经安装到系统保护目录的服务。
`;

export function parseDevArguments(args, { root = workspace, platform = process.platform, arch = process.arch } = {}) {
  const options = { root: resolve(root), port: 18099, stateDir: resolve(root, '.state', 'launcher-dev', `${platform}-${arch}`), open: false, prepareBundle: false, verifyOnly: false, help: false };
  args = [...args];
  while (args.length) {
    const flag = args.shift();
    if (flag === '--open') options.open = true;
    else if (flag === '--no-open') options.open = false;
    else if (flag === '--prepare-bundle') options.prepareBundle = true;
    else if (flag === '--verify-only') options.verifyOnly = true;
    else if (['--help', '-h'].includes(flag)) options.help = true;
    else if (['--runtime-bundle', '--state-dir', '--port'].includes(flag) && args.length && !args[0].startsWith('--')) {
      const value = args.shift();
      if (flag === '--port') {
        if (!/^\d+$/.test(value) || Number(value) > 65535) throw new Error('开发端口必须在 0–65535 之间。');
        options.port = Number(value);
      } else if (flag === '--runtime-bundle') options.bundleFile = resolve(value);
      else options.stateDir = resolve(value);
    } else throw new Error(`未知或缺值的开发参数：${flag}`);
  }
  if (options.prepareBundle && options.verifyOnly) throw new Error('--prepare-bundle 与 --verify-only 不能同时使用。');
  return options;
}

async function exists(file) {
  try { await lstat(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

export async function resolveDevRuntime(options, { platform = process.platform } = {}) {
  if (options.bundleFile) return verifyRuntimeBundle(options.bundleFile);
  if (platform !== 'win32') return null;
  const deliveryFile = join(options.root, 'dist', 'launcher-windows-delivery.json');
  if (!await exists(deliveryFile)) return null;
  await regularPath(deliveryFile);
  const delivery = JSON.parse(await readFile(deliveryFile, 'utf8')), entry = delivery.internal;
  if (delivery.schemaVersion !== 1 || !/^launcher-internal-win32-(?:x64|arm64)-[a-zA-Z0-9.-]+\.zip$/.test(entry?.archive || '')
      || !/^[a-f0-9]{64}$/.test(entry.sha256 || '')) throw new Error('Windows 交付记录无效，请显式指定已验证的 --runtime-bundle。');
  const archive = join(options.root, 'dist', entry.archive), packageName = entry.archive.slice(0, -4);
  await regularPath(archive);
  if (await fileDigest(archive) !== entry.sha256) throw new Error('Windows 交付包 ZIP 摘要不符，未使用其运行组件。');
  let manifestDigest = entry.packageManifestSha256;
  if (manifestDigest !== undefined && !/^[a-f0-9]{64}$/.test(manifestDigest)) throw new Error('Windows 交付记录的清单摘要无效。');
  if (!manifestDigest) {
    // Read one member from the verified archive; never extract or execute its contents.
    let result;
    try { result = await execute(process.platform === 'win32' ? 'tar.exe' : 'tar', ['-xOf', archive, `${packageName}/package-manifest.json`], { windowsHide: true, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 }); }
    catch { throw new Error('无法从已校验 ZIP 读取清单，请安装 tar 或更新交付记录中的 packageManifestSha256。'); }
    manifestDigest = digest(result.stdout);
  }
  return verifyRuntimeBundle(join(options.root, 'dist', packageName, 'runtime-bundle.json'), { expectedManifestDigest: manifestDigest });
}

/** Explicit snapshot, with fresh code directories. The verified payload baseline is never modified. */
export async function createDevelopmentBundle(base, { root = workspace, buildHelper = buildElevationHelper } = {}) {
  if (!base) throw new Error('dev:bundle 需要当前平台的完整运行组件，请先提供 --runtime-bundle。');
  for (const entry of sourceEntries) await regularPath(join(root, entry), /\.(json|mjs)$/.test(entry) ? 'file' : 'directory');
  const destination = join(root, '.state', 'launcher-dev', 'bundles', `${process.platform}-${process.arch}-${Date.now()}-${randomUUID().slice(0, 8)}`);
  await mkdir(dirname(destination), { recursive: true });
  const excluded = ['packages/launcher-bootstrap', 'packages/launcher-runtime', 'packages/launcher-desktop', 'console/ui-design/dist', 'console/brand', 'payload/elevation', 'package-manifest.json'];
  await cp(base.root, destination, { recursive: true, force: false, errorOnExist: true,
    filter: source => { const name = relative(base.root, source).split(sep).join('/'); return !excluded.some(entry => name === entry || name.startsWith(entry + '/')); } });
  for (const entry of sourceEntries) await cp(join(root, entry), join(destination, entry), { recursive: true, force: false, errorOnExist: true });
  if (process.platform === 'win32') await buildHelper(destination, { root });
  if (process.platform === 'win32') await copyFile(join(destination,'runtime','node.exe'),join(destination,'runtime','qp-gateway.exe'));
  const createdAt = new Date().toISOString();
  await writeFile(join(destination, 'DEVELOPMENT.txt'), `Launcher development source snapshot\nCreated: ${createdAt}\nBaseline manifest SHA-256: ${base.manifestDigest}\n\nUI, bootstrap, runtime and dependencies were copied from the current workspace. This is an unsigned development snapshot, not evidence of system installation or public H2I verification. Re-run npm run dev:bundle after backend changes. Existing protected system services are never silently updated.\n`);
  const files = await packageFiles(destination);
  const manifest = { ...base.manifest, development: { mode: 'source-snapshot', createdAt, baselineManifestSha256: base.manifestDigest },
    verification: { scope: 'this-development-snapshot-real-deployment', systemServiceInstalled: false, remoteLinuxInstalled: false, siteWireguard: false, siteOpenvpn: false, publicH2i: false }, files };
  await writeFile(join(destination, 'package-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return verifyRuntimeBundle(join(destination, 'runtime-bundle.json'), { expectedManifestDigest: digest(await readFile(join(destination, 'package-manifest.json'))) });
}

function requireDependencies(root) {
  const require = createRequire(join(root, 'packages', 'launcher-runtime', 'package.json'));
  try { for (const name of ['@peculiar/x509', 'reflect-metadata', 'ssh2']) require.resolve(name); }
  catch { throw new Error('源码运行依赖尚未安装，请先运行 npm run setup。'); }
}

export function createDevArguments(options, runtime) {
  const sourceRoot = options.prepareBundle ? runtime?.root : options.root;
  if (!sourceRoot) throw new Error('开发快照未生成，不能启动快照模式。');
  const args = ['serve', '--port', String(options.port), '--state-dir', options.stateDir,
    '--development-mode', options.prepareBundle ? 'bundle' : 'source'];
  if (runtime) args.push('--runtime-bundle', runtime.file);
  if (options.open) args.push('--open');
  return { entry: join(sourceRoot, 'packages', 'launcher-bootstrap', 'src', 'cli.mjs'), args };
}

export async function main(args = process.argv.slice(2)) {
  const options = parseDevArguments(args);
  if (options.help) { process.stdout.write(help); return; }
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || major === 22 && minor < 12) throw new Error('源码开发要求 Node.js 22.12+。');
  process.stdout.write('正在核对开发运行组件…\n');
  let runtime = await resolveDevRuntime(options);
  if (options.verifyOnly) {
    if (!runtime) throw new Error('没有可验证的当前平台运行包，请提供 --runtime-bundle。');
    process.stdout.write(`校验通过：${runtime.root}\n文件数：${runtime.filesVerified}\n清单 SHA-256：${runtime.manifestDigest}\n`); return;
  }
  requireDependencies(options.root);
  if (options.prepareBundle) { process.stdout.write('正在生成当前源码的开发运行快照（不生成 ZIP）…\n'); runtime = await createDevelopmentBundle(runtime, options); }
  if (!runtime && await exists(join(options.root, 'runtime-bundle.json'))) throw new Error('仓库根目录存在运行清单，请显式使用 --runtime-bundle 指定，避免意外载入旧组件。');
  process.stdout.write(`开发 UI / API：${options.prepareBundle ? '本次源码快照' : '当前源码'}\n状态目录：${options.stateDir}\n`);
  if (runtime) process.stdout.write(`运行组件：${runtime.root}\n${options.prepareBundle ? '后台安装代码：本次源码快照。源码变化后须重新运行 dev:bundle，已有系统服务不会自动更新。' : '当前模式只借用组件，不验证旧包的后台代码。完整服务安装请使用 npm run dev:bundle。'}\n`);
  else process.stdout.write('未提供本平台运行组件：可开发配置和检查界面，无法安装完整 Internal；Linux/macOS 实机安装仍待完成。\n');
  const invocation = createDevArguments(options, runtime);
  // Reuse CLI signal handling in this process: no wrapper child, forced kill or second Ctrl+C.
  const { main: serve } = await import(pathToFileURL(invocation.entry).href);
  await serve(invocation.args);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
