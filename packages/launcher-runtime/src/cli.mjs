#!/usr/bin/env node
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { json, atomicJson } from './io.mjs';
import { startRuntime, ownedRuntimeConfig } from './supervisor.mjs';
import { nativeAdminToken } from './admin-account.mjs';

export async function requestRuntimeStop(configFile, { timeoutMs = 30_000, pollMs = 100, dependencies = {} } = {}) {
  const io = { ownedRuntimeConfig, json, atomicJson, ...dependencies };
  const config = await io.ownedRuntimeConfig(resolve(configFile)); const dataDir = config.profile.internal.dataDir;
  const requestId = randomUUID();
  await io.atomicJson(join(dataDir, 'runtime.stop'), { requestId, at: new Date().toISOString() });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let status;
    try { status = await io.json(join(dataDir, 'runtime-status.json')); }
    catch (error) { if (error.code !== 'ENOENT') throw new Error('无法读取运行状态，请检查受保护状态目录。'); }
    if (status?.stopRequestId === requestId) {
      if (status.state === 'stopped') return status;
      if (status.state === 'failed') throw new Error('停止未完成，运行状态为 failed；请检查本机受保护状态文件。');
    }
    await delay(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }
  throw new Error('等待停止确认超时；未确认所有服务已停止，请检查运行状态。');
}

export async function main(args = process.argv.slice(2)) {
  const [action, option, filename, ...extra] = args;
  if (!['run', 'stop', 'status', 'admin-token'].includes(action) || option !== '--config' || !filename || extra.length) throw new Error('用法：run|stop|status|admin-token --config <runtime.json>');
  const configFile = resolve(filename);
  if (action === 'run') {
    const controller = new AbortController(); let runtime;
    const removeSignals = () => { process.removeListener('SIGINT', onSignal); process.removeListener('SIGTERM', onSignal); };
    const onSignal = () => {
      controller.abort();
      if (runtime) void runtime.stop().catch(() => { process.exitCode = 1; }).finally(removeSignals);
    };
    // Signals must cancel PostgreSQL initialization and readiness probes as well as a ready runtime.
    process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal);
    try {
      runtime = await startRuntime(configFile, { signal: controller.signal });
      console.log('本机 Core / Identity 已就绪；H2I 网络尚需单独安装与验证。');
      await runtime.closed;
      removeSignals();
    } catch (error) {
      removeSignals();
      if (error.code === 'START_CANCELLED') { console.log('启动已取消，本机资源已完成停止。'); return; }
      throw error;
    }
    return;
  }
  if (action === 'stop') { await requestRuntimeStop(configFile); console.log('本机运行时已确认停止。'); return; }
  const config = await ownedRuntimeConfig(configFile);
  if (action === 'admin-token') { process.stdout.write(nativeAdminToken(config).token + '\n'); return; }
  console.log(JSON.stringify(await json(join(config.profile.internal.dataDir, 'runtime-status.json')), null, 2));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(() => {
    // Protected JSON, database errors and child failures must never echo credentials to the console.
    process.stderr.write('运行时操作未完成。请检查本机受保护状态文件与日志，不能据此认定服务已停止。\n');
    process.exitCode = 1;
  });
}
