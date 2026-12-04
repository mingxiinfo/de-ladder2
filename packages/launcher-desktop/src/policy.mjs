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

/** Exact saved management links and confirmed public HTTP listeners only. */
export function approvedExternalUrl(value, { publicBaseUrl, services } = {}) {
  let target, entry;
  try { target = new URL(value); entry = new URL(publicBaseUrl); } catch { return null; }
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password || target.search || target.hash
      || entry.protocol !== 'https:' || entry.username || entry.password || entry.search || entry.hash || entry.pathname !== '/') return null;
  if ([entry.href, new URL('/admin/', entry).href].includes(target.href)) return target.href;
  if (services?.gateway?.phase !== 'ready' || services?.ports?.publicHost !== entry.hostname || !Array.isArray(services?.appliedServices)) return null;
  for (const service of services.appliedServices) {
    if (service.enabled !== true || service.access !== 'public' || service.protocol !== 'http'
        || !Number.isInteger(service.domesticPort) || service.domesticPort < 1 || service.domesticPort > 65535) continue;
    const endpoint = new URL(entry); endpoint.port = String(service.domesticPort);
    if (target.href === endpoint.href) return target.href;
    if (services.capabilities?.publicHttp === true) {
      // Set protocol first: switching a URL on default port 443 otherwise loses
      // that explicit service port before HTTP comparison.
      endpoint.protocol = 'http:'; endpoint.port = String(service.domesticPort);
      if (target.href === endpoint.href) return target.href;
    }
  }
  return null;
}

export async function resolveDesktopExternalUrl(value, { read }) {
  const saved = await read('/api/state'), publicBaseUrl = saved?.profile?.access?.publicBaseUrl;
  if (!publicBaseUrl) throw new Error('尚未保存公网入口，请先完成本机配置。');
  const management = approvedExternalUrl(value, { publicBaseUrl });
  if (management) return management;
  const services = await read('/api/runtime/services');
  const target = approvedExternalUrl(value, { publicBaseUrl, services });
  if (!target) throw new Error('此链接不是已保存的管理入口或当前已应用的公网网页服务。请刷新服务状态后重试；H2I 地址请从 Connect 连接后打开。');
  return target;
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
