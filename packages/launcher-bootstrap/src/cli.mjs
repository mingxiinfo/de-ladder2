#!/usr/bin/env node
import { readFile, lstat, realpath } from 'node:fs/promises';
import { resolve, join, isAbsolute } from 'node:path';
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { validateProfile } from './profile.mjs';
import { createPlan } from './plan.mjs';
import { inspectLocal, inspectDomestic } from './preflight.mjs';
import { inspectSources } from './provenance.mjs';
import { startBootstrapServer } from './server.mjs';
import { loadRuntimeBundle } from './bundle.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const help = `Launcher 本机安装控制台

  serve [--port 18089] [--state-dir <目录>] [--open]   启动本机控制台
        [--runtime-bundle <清单.json>]                 指定可信本机运行组件清单
        [--development-mode source|bundle]             源码开发或开发快照运行
  validate <配置.json>                              校验部署配置
  plan <配置.json>                                  生成计划，不安装
  preflight <配置.json> [--remote]                   本机检查；--remote 显式连接 Domestic
  reuse <v1仓库根目录>                              只读核对复用来源和摘要

组件完整的分发包支持本机 Core、Identity 和 PostgreSQL 初始化及运行。
网络安装和系统服务的能力以控制台实际检查结果为准。
`;

function browser(url) {
  let command, args;
  if (process.platform === 'win32') {
    command = 'powershell.exe';
    // URL is generated here from a loopback address and a hex token, never user input.
    args = ['-NoProfile', '-NonInteractive', '-Command', `Start-Process -FilePath '${url}'`];
  } else if (process.platform === 'darwin') { command = 'open'; args = [url]; }
  else { command = 'xdg-open'; args = [url]; }
  const child = spawn(command, args, { shell: false, windowsHide: true, stdio: 'ignore' });
  child.once('error', () => process.stderr.write('无法自动打开浏览器，请手动打开上面的本机链接。\n'));
  child.unref();
}
const output = value => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

const samePath = (left, right) => process.platform === 'win32' ? resolve(left).toLowerCase() === resolve(right).toLowerCase() : resolve(left) === resolve(right);
function localDirectory(value) {
  return typeof value === 'string' && value.length < 4096 && !/[\x00-\x1f\x7f]/.test(value) && isAbsolute(value)
    && (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(value)) && !value.startsWith('//');
}
function instanceShape(value) {
  return value?.schemaVersion === 1 && value.product === 'qpjoy.launcher.bootstrap'
    && /^[a-f0-9-]{36}$/.test(value.instanceId ?? '') && /^[A-Za-z0-9.+-]{1,64}$/.test(value.version ?? '')
    && ['source', 'package'].includes(value.kind) && [null, 'source', 'bundle'].includes(value.developmentMode) && localDirectory(value.sourceRoot) && localDirectory(value.stateDir)
    && Number.isSafeInteger(value.pid) && value.pid > 0 && Number.isFinite(Date.parse(value.startedAt))
    && /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(value.url ?? '') && Number(new URL(value.url).port) <= 65535
    && (value.packageId === null || typeof value.packageId === 'string' && value.packageId.length < 255 && !/[\x00-\x1f\x7f]/.test(value.packageId))
    && (value.manifestDigest === null || /^[a-f0-9]{64}$/.test(value.manifestDigest ?? ''));
}
async function localRecord(directory) {
  if (!localDirectory(directory)) return null;
  try {
    const actual = await realpath(directory);
    if (!localDirectory(actual)) return null;
    const file = join(actual, 'console-instance.json'), info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 32_768) return null;
    const value = JSON.parse(await readFile(file, 'utf8'));
    return instanceShape(value.instance) && samePath(value.instance.stateDir, actual) && /^[a-f0-9]{64}$/.test(value.probeKey ?? '') ? value : null;
  } catch { return null; }
}
function publicProbe(origin, challenge) {
  return new Promise(resolve => {
    const req = request(`${origin}/api/instance?challenge=${challenge}`, { agent: false, timeout: 1200, headers: { Accept: 'application/json' } }, response => {
      if (response.statusCode !== 200 || !/^application\/json(?:;|$)/i.test(response.headers['content-type'] ?? '')) { response.destroy(); resolve(null); return; }
      const chunks = []; let size = 0;
      response.on('data', chunk => { size += chunk.length; if (size > 32_768) { response.destroy(); resolve(null); } else chunks.push(chunk); });
      response.on('error', () => resolve(null));
      response.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { resolve(null); } });
    });
    const deadline = setTimeout(() => { req.destroy(); resolve(null); }, 1200);
    req.once('close', () => clearTimeout(deadline));
    req.on('timeout', () => { req.destroy(); resolve(null); }); req.on('error', () => resolve(null)); req.end();
  });
}

/** Read-only discovery. A matching local secret proves identity; HTTP branding alone is insufficient. */
export async function findBootstrapInstance({ port = 18089, stateDir } = {}) {
  const local = stateDir ? await localRecord(resolve(stateDir)) : null;
  const origins = new Set([...(local ? [local.instance.url] : []), ...(Number.isInteger(port) && port > 0 && port <= 65535 ? [`http://127.0.0.1:${port}`] : [])]);
  for (const origin of origins) {
    const challenge = randomBytes(32).toString('hex'), response = await publicProbe(origin, challenge);
    if (!instanceShape(response?.instance) || response.instance.url !== origin || response.challenge !== challenge || !/^[a-f0-9]{64}$/.test(response.proof ?? '')) continue;
    const record = await localRecord(response.instance.stateDir);
    if (!record || JSON.stringify(record.instance) !== JSON.stringify(response.instance)) continue;
    const expected = createHmac('sha256', record.probeKey).update(challenge + '\n' + JSON.stringify(response.instance)).digest();
    if (timingSafeEqual(Buffer.from(response.proof, 'hex'), expected)) return response.instance;
  }
  return null;
}
function alreadyRunning(instance) {
  const message = `已有 Launcher 控制台正在运行：${instance.url}\n版本：${instance.version} · ${instanceMode(instance)}${instance.packageId ? ` · ${instance.packageId}` : ''}\n程序目录：${instance.sourceRoot}\n状态目录：${instance.stateDir}\n进程：${instance.pid}\n请使用原启动窗口的访问链接。要切换版本，先在原窗口按 Ctrl+C，再启动当前程序；关闭控制台不会停止已经交接的后台服务。\n并行运行请同时指定不同的 --port 和 --state-dir，并为部署选择独立数据目录。不会自动终止进程或覆盖旧数据。`;
  return Object.assign(new Error(message), { code: 'BOOTSTRAP_ALREADY_RUNNING', instance });
}
const instanceMode = instance => instance.developmentMode === 'source' ? '源码开发' : instance.developmentMode === 'bundle' ? '开发快照' : instance.kind === 'package' ? '分发包' : '源码';

export async function main(args = process.argv.slice(2)) {
  const command = args.shift() ?? 'help';
  if (['help', '--help', '-h'].includes(command)) { process.stdout.write(help); return; }
  if (command === 'serve') {
    let port = 18089, stateDir = resolve(root, '.state/launcher-bootstrap'), open = false, developmentMode;
    let bundleFile = resolve(root, 'runtime-bundle.json'), explicitBundle = false;
    while (args.length) {
      const option = args.shift();
      if (option === '--open') open = true;
      else if (option === '--port' && args.length && /^\d+$/.test(args[0])) port = Number(args.shift());
      else if (option === '--state-dir' && args.length) stateDir = resolve(args.shift());
      else if (option === '--runtime-bundle' && args.length) { bundleFile = resolve(args.shift()); explicitBundle = true; }
      else if (option === '--development-mode' && ['source', 'bundle'].includes(args[0])) developmentMode = args.shift();
      else throw new Error(`未知或缺值的参数：${option}`);
    }
    const existing = await findBootstrapInstance({ port, stateDir });
    if (existing) throw alreadyRunning(existing);
    const runtimeBundle = await loadRuntimeBundle(bundleFile, { optional: !explicitBundle });
    let app;
    try { app = await startBootstrapServer({ stateDir, port, runtimeBundle, developmentMode }); }
    catch (error) {
      if (['EADDRINUSE', 'BOOTSTRAP_LOCKED', 'BOOTSTRAP_LOCK_UNAVAILABLE'].includes(error.code)) {
        const existing = await findBootstrapInstance({ port, stateDir });
        if (existing) throw alreadyRunning(existing);
        if (error.code === 'EADDRINUSE') throw Object.assign(new Error(`本机端口 ${port} 已被占用，无法核实为当前 Launcher 控制台。请核对占用程序后正常关闭，或用 --port 选择其他端口。\n未停止任何进程，也未覆盖旧部署数据。`), { code: 'BOOTSTRAP_PORT_OCCUPIED' });
        throw Object.assign(new Error(`${error.message}\n状态目录：${stateDir}\n无法核实已有实例，未终止进程或删除锁文件。并行运行请使用独立的 --state-dir 与 --port。`), { code: error.code });
      }
      throw error;
    }
    const url = `${app.url}/#token=${app.token}`;
    process.stdout.write(`Launcher ${app.instance.version} · ${instanceMode(app.instance)} · 安装向导（3 步）\n${url}\n程序目录：${app.instance.sourceRoot}\n状态目录：${app.instance.stateDir}\n进程：${app.instance.pid}\n此链接仅供本机使用，请勿分享访问令牌。按 Ctrl+C 停止引导服务。\n`);
    if (open) browser(url);
    let stopping = false;
    const stop = async () => {
      if (stopping) return; stopping = true;
      await app.close();
    };
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    return;
  }
  if (command === 'reuse') {
    if (args.length !== 1) throw new Error('用法：reuse <v1仓库根目录>');
    const report = await inspectSources(args[0]); output(report);
    if (report.status !== 'ok') process.exitCode = 1;
    return;
  }
  if (['validate', 'plan', 'preflight'].includes(command)) {
    const file = args.shift(); const remote = args.length === 1 && args[0] === '--remote';
    if (!file || (args.length && !(command === 'preflight' && remote))) throw new Error(`用法：${command} <配置.json>${command === 'preflight' ? ' [--remote]' : ''}`);
    const checked = validateProfile(JSON.parse(await readFile(resolve(file), 'utf8')));
    if (!checked.valid) { output({ valid: false, errors: checked.errors }); process.exitCode = 1; return; }
    if (command === 'validate') { output({ valid: true, profile: checked.profile }); return; }
    if (command === 'plan') { output(createPlan(checked.profile)); return; }
    const report = await (remote ? inspectDomestic : inspectLocal)(checked.profile); output(report);
    if (report.status === 'blocked') process.exitCode = 1;
    return;
  }
  throw new Error(`未知命令：${command}\n${help}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
