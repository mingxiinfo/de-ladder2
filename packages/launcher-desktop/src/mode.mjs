import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';

export const isConnectLaunchLink = value => value === 'qp-tunnel://connect';

export function desktopMode(input) {
  const args = [], pending = [...input]; let mode = 'internal', seen = false;
  while (pending.length) {
    const value = pending.shift();
    if (value === '--qp-mode' || value.startsWith('--qp-mode=')) {
      const requested = value === '--qp-mode' ? pending.shift() : value.slice('--qp-mode='.length);
      if (seen || !['internal', 'connect'].includes(requested)) throw new Error('QP Tunnel 模式只能为 internal 或 connect，且只能指定一次。');
      mode = requested; seen = true;
    } else args.push(value);
  }
  return { mode, args };
}

/** Fixed same-app handoff; no renderer URL, token or executable path enters the child. */
export function launchConnect({ packaged, executable, entry }, { spawnProcess = spawn, env = process.env } = {}) {
  if (typeof executable !== 'string' || !isAbsolute(executable) || (!packaged && (typeof entry !== 'string' || !isAbsolute(entry)))) throw new Error('QP Tunnel 启动路径无效。');
  const clean = { ...env };
  for (const name of Object.keys(clean)) if (['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH', 'QP_TUNNEL_SOURCE_ROOT'].includes(name.toUpperCase())) delete clean[name];
  const child = spawnProcess(executable, [...(packaged ? [] : [entry]), '--qp-mode=connect'],
    { detached: true, windowsHide: false, shell: false, stdio: 'ignore', env: clean });
  child.unref(); return child;
}
