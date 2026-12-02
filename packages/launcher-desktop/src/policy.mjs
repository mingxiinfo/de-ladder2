import { resolve, isAbsolute } from 'node:path';

export function consoleOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password
      || url.pathname !== '/' || url.search || url.hash) throw new Error('控制台必须使用独立的本机地址。');
  return url.origin;
}
export function isConsoleUrl(value, origin, { document = false } = {}) {
  try {
    const url = new URL(value);
    return url.origin === consoleOrigin(origin) && !url.username && !url.password
      && (!document || url.pathname === '/' && !url.search);
  } catch { return false; }
}
export function isConsoleRequest(value, origin) {
  return isConsoleUrl(value, origin) || value.startsWith(`blob:${consoleOrigin(origin)}/`);
}
export function consoleLink(origin, token) {
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('控制台访问令牌无效。');
  return `${consoleOrigin(origin)}/#token=${token}`;
}
export function parseDesktopArguments(args, defaults) {
  const options = { ...defaults };
  const flags = new Map([['--source-root', 'root'], ['--runtime-bundle', 'bundleFile'], ['--node', 'node'],
    ['--state-dir', 'stateDir'], ['--user-data-dir', 'userDataDir'], ['--smoke-output', 'smokeOutput']]);
  args = [...args];
  while (args.length) {
    const flag = args.shift();
    if (flag === '--no-show') { options.show = false; continue; }
    if (flag === '--development-mode' && ['source', 'bundle'].includes(args[0])) { options.developmentMode = args.shift(); continue; }
    if (flag === '--port' && /^\d+$/.test(args[0] ?? '') && Number(args[0]) <= 65535) { options.port = Number(args.shift()); continue; }
    if (flags.has(flag) && args[0] && !args[0].startsWith('--')) {
      const value = args.shift();
      if (!isAbsolute(value)) throw new Error(`${flag} 必须是绝对路径。`);
      options[flags.get(flag)] = resolve(value); continue;
    }
    throw new Error(`未知或缺值的桌面参数：${flag}`);
  }
  return options;
}
export function quitDecision(status) {
  if (!status || status.busy) return 'busy';
  return status.managedHere ? 'temporary-runtime' : 'ready';
}
