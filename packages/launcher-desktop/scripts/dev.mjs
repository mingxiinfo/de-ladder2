import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDevRuntime, createDevelopmentBundle } from '../../launcher-bootstrap/scripts/dev.mjs';
import { desktopMode } from '../src/mode.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url)), ownRoot = fileURLToPath(new URL('../', import.meta.url));
export function parseDevArguments(args) {
  const options = { root, stateDir: join(root, '.state', 'launcher-desktop', `${process.platform}-${process.arch}`), port: 0, prepareBundle: false, show: true };
  const selection = desktopMode(args); options.mode = selection.mode; args = selection.args;
  while (args.length) {
    const flag = args.shift();
    if (flag === '--prepare-bundle') options.prepareBundle = true;
    else if (flag === '--no-show') options.show = false;
    else if (flag === '--help' || flag === '-h') options.help = true;
    else if (flag === '--port' && /^\d+$/.test(args[0] ?? '') && Number(args[0]) <= 65535) options.port = Number(args.shift());
    else if (['--electron', '--runtime-bundle', '--state-dir', '--smoke-output'].includes(flag) && args[0] && !args[0].startsWith('--')) {
      options[{ '--electron': 'electron', '--runtime-bundle': 'bundleFile', '--state-dir': 'stateDir', '--smoke-output': 'smokeOutput' }[flag]] = resolve(args.shift());
    } else throw new Error(`未知或缺值的参数：${flag}`);
  }
  return options;
}
export async function main(args = process.argv.slice(2)) {
  const options = parseDevArguments(args);
  if (options.help) { console.log('QP Tunnel 桌面开发\n  npm run desktop:dev             当前源码 UI/API\n  npm run desktop:bundle          当前源码快照，完整安装验证\n  npm run desktop:dev -- --qp-mode=connect   同一应用连接其他设备\n  --electron <绝对可执行路径>      或设置 ELECTRON_EXECUTABLE\n  --runtime-bundle <清单.json> --state-dir <目录> --port <端口>\n  首次安装依赖：npm run setup:desktop；连接模式另需 npm run connect:setup'); return; }
  let electron = options.electron || process.env.ELECTRON_EXECUTABLE;
  if (!electron) {
    const require = createRequire(join(ownRoot, 'package.json'));
    try { electron = require('electron'); } catch { throw new Error('请先运行 npm --prefix packages/launcher-desktop ci，或通过 --electron 指定已验证的 Electron。'); }
  }
  electron = resolve(electron); await access(electron);
  if (options.mode === 'connect') {
    if (options.prepareBundle || options.bundleFile) throw new Error('连接模式不使用 Internal 运行快照；请使用 desktop:dev -- --qp-mode=connect。');
    const invocation = [join(ownRoot, 'electron', 'main.mjs'), '--qp-mode=connect', '--source-root', root,
      '--node', process.execPath, '--state-dir', options.stateDir, '--development-mode', 'source'];
    if (!options.show) invocation.push('--no-show');
    if (options.smokeOutput) invocation.push(`--native-ui-smoke-output=${options.smokeOutput}`);
    const env = { ...process.env };
    for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH', 'QP_TUNNEL_SOURCE_ROOT']) delete env[key];
    const child = spawn(electron, invocation, { cwd: root, windowsHide: !options.show, stdio: 'inherit', env, shell: false });
    child.once('error', error => { console.error(error.message); process.exitCode = 1; });
    child.once('exit', code => { process.exitCode = code ?? 1; }); return child;
  }
  console.log('正在校验运行组件…');
  let runtime = await resolveDevRuntime(options);
  if (options.prepareBundle) { console.log('正在生成源码快照…'); runtime = await createDevelopmentBundle(runtime, options); }
  const sourceRoot = options.prepareBundle ? runtime.root : root;
  const invocation = [join(ownRoot, 'electron', 'main.mjs'), '--source-root', sourceRoot, '--node', process.execPath,
    '--state-dir', options.stateDir, '--port', String(options.port), '--development-mode', options.prepareBundle ? 'bundle' : 'source'];
  if (runtime) invocation.push('--runtime-bundle', runtime.file);
  if (!options.show) invocation.push('--no-show');
  if (options.smokeOutput) invocation.push('--smoke-output', options.smokeOutput);
  const env = { ...process.env };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH']) delete env[key];
  console.log(`QP Tunnel 桌面：${options.prepareBundle ? '源码快照' : '当前源码'}\n状态目录：${options.stateDir}`);
  console.log('正在启动 QP Tunnel 窗口…');
  const child = spawn(electron, invocation, { cwd: root, detached: true, windowsHide: !options.show, stdio: 'inherit', env, shell: false });
  child.once('error', error => { console.error(error.message); process.exitCode = 1; });
  child.once('exit', code => { process.exitCode = code ?? 1; });
  // Ctrl+C affects this launcher; desktop quit is controlled through its own menu.
  process.once('SIGINT', () => { console.log('桌面与后台仍由 QP Tunnel 管理，请从应用菜单退出。'); child.unref(); });
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1; });
