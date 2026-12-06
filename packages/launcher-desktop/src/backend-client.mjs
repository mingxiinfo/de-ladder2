import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { consoleLink } from './policy.mjs';

export function launchBackend(options, { spawnProcess = spawn } = {}) {
  const args = [join(options.desktopRoot, 'src', 'backend.mjs'), '--source-root', options.root,
    '--state-dir', options.stateDir, '--port', String(options.port ?? 0)];
  if (options.bundleFile) args.push('--runtime-bundle', options.bundleFile);
  if (options.developmentMode) args.push('--development-mode', options.developmentMode);
  const env = { ...process.env };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH']) delete env[key];
  const child = spawnProcess(options.node, args, { cwd: options.root, detached: true, windowsHide: true,
    shell: false, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env });
  let ready, finished = false;
  const pending = new Map();
  const readyPromise = new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('后台启动仍未完成。未终止该进程，请稍后查看状态。')), 120_000);
    const fail = error => { clearTimeout(deadline); reject(error); };
    child.once('error', fail);
    child.on('message', message => {
      if (message?.type === 'startup-error') { fail(new Error(message.message)); return; }
      if (message?.type === 'ready' && !ready) {
        try { consoleLink(message.url, message.token); ready = message; clearTimeout(deadline); resolve(message); }
        catch (error) { fail(error); }
      }
      if (message?.decision === 'closed') finished = true;
      const request = pending.get(message?.id);
      if (request) { pending.delete(message.id); clearTimeout(request.timer); message.error ? request.reject(new Error(message.error)) : request.resolve(message); }
    });
    child.once('exit', (code, signal) => {
      finished = true; clearTimeout(deadline);
      if (!ready) reject(new Error(`后台未能启动（${signal || code}）。请检查端口及状态目录。`));
      for (const request of pending.values()) { clearTimeout(request.timer); request.resolve({ decision: 'closed' }); }
      pending.clear();
    });
  });
  const request = (type, extra = {}) => new Promise((resolve, reject) => {
    if (finished) { resolve({ decision: 'closed' }); return; }
    if (!child.connected) { reject(new Error('后台连接已断开，请保留现有任务和状态。')); return; }
    const id = randomUUID(), timer = setTimeout(() => { pending.delete(id); reject(new Error('后台仍在处理，请稍后重试；未强制停止。')); }, type === 'quit' ? 180_000 : 90_000);
    pending.set(id, { resolve, reject, timer });
    child.send({ type, id, ...extra }, error => { if (error) { clearTimeout(timer); pending.delete(id); reject(error); } });
  });
  return { ready: readyPromise, child, request, get finished() { return finished; } };
}
