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
