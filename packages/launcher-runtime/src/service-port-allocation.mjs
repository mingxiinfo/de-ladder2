import { randomInt } from 'node:crypto';
import { createServer, isIP } from 'node:net';
import { createSocket } from 'node:dgram';
import { normalizeServiceRequests, serviceReservedPorts, validateServiceRules } from './service-rules.mjs';
import { serviceError } from './service-state.mjs';

const transportOf = rule => rule.protocol === 'udp' ? 'udp' : 'tcp';
const probeError = code => Object.assign(new Error('Internal listener probe failed'), { code });

/** A short-lived socket on the exact tunnel address; it accepts no application traffic. */
export function probeInternalPort({ host, port, transport, signal }) {
  if (isIP(host) !== 4 || host === '0.0.0.0' || !Number.isInteger(port) || port < 1 || port > 65535 || !['tcp','udp'].includes(transport)) {
    return Promise.reject(probeError('EINVAL'));
  }
  return new Promise((resolve, reject) => {
    const socket = transport === 'udp' ? createSocket('udp4') : createServer(connection => connection.destroy());
    let finished = false;
    const finish = error => {
      if (finished) return;
      finished = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      const done = () => error ? reject(error) : resolve();
      try { socket.close(done); } catch { done(); }
    };
    const abort = () => finish(probeError('ABORT_ERR'));
    const timer = setTimeout(() => finish(probeError('ETIMEDOUT')), 2000);
    socket.on('error', error => finish(probeError(['EADDRINUSE','EACCES','EADDRNOTAVAIL'].includes(error.code) ? error.code : 'EPROBE')));
    socket.once('listening', () => finish());
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) { abort(); return; }
    try {
      if (transport === 'udp') socket.bind(port, host);
      else socket.listen({ host, port, exclusive: true });
    } catch { finish(probeError('EPROBE')); }
  });
}

/** Resolve once, before accepting a task. The real apply remains authoritative after the probe closes. */
export async function allocateInternalPorts(profile, input, { appliedServices = [], probe = probeInternalPort,
  candidate = () => randomInt(20000, 65536), maxAttempts = 32, signal } = {}) {
  const requests = normalizeServiceRequests(profile, input), applied = validateServiceRules(profile, appliedServices);
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 64) throw serviceError('SERVICE_ALLOCATION_INVALID', '自动端口分配参数无效。', 422);
  const reserved = serviceReservedPorts(profile).internal;
  const used = { tcp: new Set([...reserved.tcp, 18089, 18099]), udp: new Set(reserved.udp) };
  for (const rule of requests) {
    const ports = used[transportOf(rule)]; ports.add(rule.upstream.port);
    if (rule.internalPort !== null) ports.add(rule.internalPort);
  }
  // Preserve already-owned listeners before selecting candidates for new services.
  // Probing those listeners would reject our own socket; apply still checks the actual binding.
  const reused = new Map();
  for (const rule of requests.filter(item => item.internalPort === null)) {
    const transport = transportOf(rule), old = applied.find(item => item.id === rule.id && item.enabled && transportOf(item) === transport);
    if (old && !used[transport].has(old.internalPort)) { reused.set(rule.id, old.internalPort); used[transport].add(old.internalPort); }
  }
  const resolved = [];
  for (const rule of requests) {
    if (signal?.aborted) throw serviceError('SERVICE_ALLOCATION_ABORTED', '服务正在停止，端口分配已取消。', 503);
    if (rule.internalPort !== null) { resolved.push(rule); continue; }
    const transport = transportOf(rule), ports = used[transport];
    let selected = reused.get(rule.id);
    for (let attempt = 0; selected === undefined && attempt < maxAttempts; attempt++) {
      const port = candidate();
      if (!Number.isInteger(port) || port < 1024 || port > 65535 || ports.has(port)) continue;
      try { await probe({ host: profile.network.internalAddress, port, transport, signal }); selected = port; }
      catch (error) {
        if (['EADDRINUSE','EACCES'].includes(error.code)) continue;
        if (error.code === 'EADDRNOTAVAIL') throw serviceError('SERVICE_BIND_EADDRNOTAVAIL', 'Internal 隧道地址尚未就绪，无法自动分配端口；请先核对站点隧道和本机地址。', 422);
        if (error.code === 'ABORT_ERR' || signal?.aborted) throw serviceError('SERVICE_ALLOCATION_ABORTED', '服务正在停止，端口分配已取消。', 503);
        throw serviceError('SERVICE_ALLOCATION_FAILED', '无法确认可用的 Internal 端口，请检查本机运行状态后重试。', 503);
      }
    }
    if (selected === undefined) throw serviceError('SERVICE_PORT_ALLOCATION_EXHAUSTED', '未找到可用的 Internal 转发端口，请稍后重试或在高级设置中指定空闲端口。', 422);
    ports.add(selected); resolved.push({ ...rule, internalPort: selected });
  }
  return validateServiceRules(profile, resolved);
}
