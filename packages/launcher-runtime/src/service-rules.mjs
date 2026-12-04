import { createHash } from 'node:crypto';
import { validateProfile } from '../../launcher-bootstrap/src/profile.mjs';

const invalid = message => Object.assign(new Error(message), { code: 'SERVICE_RULE_INVALID', status: 422 });
const object = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));
const port = value => Number.isInteger(value) && value >= 1 && value <= 65535;
export const serviceGeneration = services => createHash('sha256').update(JSON.stringify(services)).digest('hex');
export function serviceReservedPorts(input) {
  const checked = validateProfile(input); if (!checked.valid) throw invalid('部署配置无效。');
  const p = checked.profile;
  return { internal: { tcp: [p.internal.ports.api, p.internal.ports.identity, p.internal.ports.dns, p.internal.database.port], udp: [53, p.internal.ports.dns] },
    domestic: { tcp: [p.domestic.ssh.port, Number(new URL(p.access.publicBaseUrl).port || 443), ...(p.access.tls.mode === 'letsencrypt' ? [80] : []), ...(p.network.site?.transport === 'tcp' ? [p.network.site.port] : [])],
      udp: [p.network.endpoint.port, ...(p.network.site?.transport === 'udp' ? [p.network.site.port] : [])] } };
}
/** Only explicit local services. No arbitrary shell, routes, remote upstream or raw gateway configuration. */
export function validateServiceRules(profile, input) {
  return normalizeRules(profile, input, false);
}
/** Automatic ports exist only in an incoming request, never in persisted or published rules. */
export function normalizeServiceRequests(profile, input) {
  return normalizeRules(profile, input, true);
}
function normalizeRules(profile, input, automatic) {
  if (!Array.isArray(input) || input.length > 32) throw invalid('最多配置 32 个服务。');
  const reserved = serviceReservedPorts(profile), ids = new Set(), listeners = new Set(), publications = new Set();
  const rules = input.map(item => {
    if (!object(item, ['id','name','protocol','upstream','internalPort','domesticPort','access','enabled'])
        || typeof item.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(item.id) || ids.has(item.id)) throw invalid('服务标识无效或重复。');
    if (typeof item.name !== 'string' || !item.name.trim() || item.name.trim().length > 80 || /[\x00-\x1f\x7f]/.test(item.name)) throw invalid('服务名称需为 1–80 个字符。');
    if (!['http','tcp','udp'].includes(item.protocol) || !['h2i','public'].includes(item.access) || typeof item.enabled !== 'boolean') throw invalid('请选择服务协议、访问范围和启用状态。');
    const upstream = item.upstream;
    if (!object(upstream, ['host','port','scheme']) || !['127.0.0.1','localhost','::1'].includes(upstream.host) || !port(upstream.port)) throw invalid('业务目标必须是本机 127.0.0.1、localhost 或 ::1 的有效端口。');
    if (item.protocol === 'http' ? !['http','https'].includes(upstream.scheme) : upstream.scheme !== undefined) throw invalid('HTTP 服务需选择 http 或 https 上游；TCP/UDP 不填写上游方案。');
    const domesticPort = item.domesticPort ?? upstream.port, transport = item.protocol === 'udp' ? 'udp' : 'tcp';
    const auto = automatic && item.internalPort === null;
    if (reserved.internal[transport].includes(upstream.port) || (transport === 'tcp' && [18089,18099].includes(upstream.port))) throw invalid('业务目标不能指向 QP Tunnel 的管理、数据库、DNS 或安装控制端口。');
    if ((!auto && !port(item.internalPort)) || !port(domesticPort)) throw invalid('映射端口需为 1–65535 的整数；自动 Internal 端口请使用 null。');
    if (reserved.internal[transport].includes(item.internalPort)) throw invalid('Internal 端口与系统服务冲突，请选择其他端口。');
    if (item.access === 'public' && reserved.domestic[transport].includes(domesticPort)) throw invalid('Domestic 端口与管理入口、SSH 或隧道端口冲突。');
    if (item.enabled) {
      const local = `${transport}:${item.internalPort}`, remote = `${transport}:${domesticPort}`;
      if (!auto && listeners.has(local)) throw invalid('多个已启用服务不能使用同一 Internal 端口。');
      if (item.access === 'public' && publications.has(remote)) throw invalid('多个公网服务不能使用同一 Domestic 端口。');
      if (!auto) listeners.add(local); if (item.access === 'public') publications.add(remote);
    }
    ids.add(item.id);
    return { id: item.id, name: item.name.trim(), protocol: item.protocol,
      upstream: { host: upstream.host === 'localhost' ? '127.0.0.1' : upstream.host, port: upstream.port, ...(item.protocol === 'http' ? { scheme: upstream.scheme } : {}) },
      internalPort: item.internalPort, domesticPort, access: item.access, enabled: item.enabled };
  });
  return rules.sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
