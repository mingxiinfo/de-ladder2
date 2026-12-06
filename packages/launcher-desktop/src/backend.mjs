import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { parseDesktopArguments, quitDecision } from './policy.mjs';

/** A real Node process: Core/Identity inherit Node, never Electron's executable. */
export async function runBackend(options, channel = process) {
  if (process.versions.electron) throw new Error('安装后台必须使用随包 Node 运行。');
  const fromRoot = file => import(pathToFileURL(join(options.root, file)).href);
  const [{ startBootstrapServer }, { findBootstrapInstance }] = await Promise.all([
    fromRoot('packages/launcher-bootstrap/src/server.mjs'), fromRoot('packages/launcher-bootstrap/src/cli.mjs')
  ]);
  const existing = await findBootstrapInstance({ port: options.port, stateDir: options.stateDir });
  if (existing) throw new Error(`此状态目录已有控制台运行：${existing.url}\n程序：${existing.sourceRoot}\n进程：${existing.pid}\n请使用已有控制台，或等待其任务结束后正常退出。不会接管令牌或终止进程。`);
  let runtimeBundle;
  if (options.bundleFile) {
    const { verifyRuntimeBundle } = await fromRoot('packages/launcher-bootstrap/scripts/verify-runtime-bundle.mjs');
    runtimeBundle = (await verifyRuntimeBundle(options.bundleFile)).bundle;
  }
  const bootstrap = await startBootstrapServer({ stateDir: options.stateDir, port: options.port,
    runtimeBundle, developmentMode: options.developmentMode });
  const status = async () => {
    const saved = await bootstrap.state.profile(), runtime = await bootstrap.runtime.snapshot(saved);
    const tasks = await bootstrap.state.tasks();
    return { busy: bootstrap.installation.busy || runtime.status.busy || bootstrap.demo?.status().publication?.busy === true || tasks.some(task => ['queued', 'running'].includes(task.status)),
      managedHere: runtime.status.managedHere, systemServiceInstalled: runtime.status.systemServiceInstalled };
  };
  let closing = null, closed = false, disconnectedTimer, retryAfter = 0;
  const send = message => { if (channel.connected) channel.send(message, () => {}); };
  const assertIdle = saved => {
    bootstrap.installation.assertIdle(); bootstrap.runtime.assertProfileChangeAllowed(saved.profile ?? {});
    if (bootstrap.demo?.status().publication?.busy === true) throw new Error('Demo 映射操作正在执行，请稍候再退出。');
  };
  const close = ({ disconnect = true } = {}) => {
    if (closed) return Promise.resolve();
    if (closing) return closing;
    closing = (async () => {
      await bootstrap.close();
      closed = true; clearInterval(disconnectedTimer); disconnectedTimer = null;
      if (disconnect && channel.connected) channel.disconnect?.();
    })().catch(error => {
      if (!closed) {
        closing = null;
        // 清理失败仍持有后台与状态锁；断线后降低重试频率，不重复并发清理。
        retryAfter = Date.now() + 5000;
        if (!channel.connected) onDisconnect();
      }
      throw error;
    });
    return closing;
  };
  const handle = async message => {
    if (!message || !/^[a-z0-9-]{1,80}$/.test(message.id ?? '') || !['status', 'quit'].includes(message.type)) return;
    try {
      const snapshot = await status();
      if (message.type === 'status') { send({ id: message.id, status: snapshot }); return; }
      const decision = quitDecision(snapshot);
      if (decision === 'busy' || decision === 'temporary-runtime' && message.confirmTemporary !== true) {
        send({ id: message.id, decision, status: snapshot }); return;
      }
      // No await between the final synchronous guards and beginClose. New mutations are rejected.
      const saved = await bootstrap.state.profile();
      try { assertIdle(saved); }
      catch { send({ id: message.id, decision: 'busy' }); return; }
      await close({ disconnect: false });
      if (channel.connected) await new Promise(resolve => channel.send({ id: message.id, decision: 'closed' }, resolve));
      if (channel.connected) channel.disconnect?.();
    } catch { send({ id: message.id, error: '后台状态或退出操作未能完成，请查看控制台状态。' }); }
  };
  channel.on('message', message => { void handle(message); });
  const onDisconnect = () => {
    if (closed || disconnectedTimer) return;
    // A crashed shell must not abort an installation. Finish accepted tasks first.
    let checking = false;
    disconnectedTimer = setInterval(async () => {
      if (checking || closing || Date.now() < retryAfter) return; checking = true;
      try {
        if (!(await status()).busy) {
          const saved = await bootstrap.state.profile();
          assertIdle(saved);
          await close();
        }
      } catch { /* Keep the owned backend alive if state cannot be verified. */ }
      finally { checking = false; }
    }, 1000);
  };
  channel.on('disconnect', onDisconnect);
  // Disconnect may have occurred while imports or package verification were awaiting.
  if (!channel.connected) onDisconnect();
  send({ type: 'ready', url: bootstrap.url, token: bootstrap.token, instance: bootstrap.instance });
  return { bootstrap, status, close };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (!process.send) throw new Error('桌面后台只接受受管 IPC 启动。');
  const options = parseDesktopArguments(process.argv.slice(2), { port: 0 });
  runBackend(options).catch(error => {
    if (process.connected) process.send({ type: 'startup-error', message: error.message }, () => process.disconnect());
    process.exitCode = 1;
  });
}
