import { isIP } from 'node:net';
import path from 'node:path';

const own = (value, key) => Object.hasOwn(value, key);
const idPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const secretFieldPattern = /password|passwd|secret|token|privatekey|private_key|credential/i;

/** Validate an untrusted deployment profile without reading files or contacting hosts. */
export function validateProfile(input) {
  const errors = [];
  const add = (field, message) => errors.push({ path: field, message });
  function object(value, field, keys, optional = []) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
      add(field, '必须是对象。');
      return {};
    }
    for (const key of Object.keys(value)) {
      if (!keys.includes(key) && !optional.includes(key)) add(`${field ? `${field}.` : ''}${key}`,
        secretFieldPattern.test(key) ? '不接受明文凭据字段；请使用已定义的凭据文件引用。' : '未知字段。');
    }
    for (const key of keys) if (!own(value, key)) add(`${field ? `${field}.` : ''}${key}`, '缺少必填字段。');
    return value;
  }
  function text(value, field) {
    if (typeof value !== 'string') { add(field, '必须是字符串。'); return null; }
    if (value !== value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
      add(field, '不允许首尾空白或控制字符。'); return null;
    }
    return value;
  }
  function identifier(value, field) {
    const result = text(value, field);
    if (result !== null && (result.length > 63 || !idPattern.test(result))) add(field, '标识须为 1–63 个小写字母、数字或分隔连字符，以字母开头。');
    return result;
  }
  function choice(value, field, allowed) {
    if (!allowed.includes(value)) { add(field, `只支持：${allowed.join('、')}。`); return null; }
    return value;
  }
  function port(value, field) {
    if (!Number.isInteger(value) || value < 1 || value > 65535) { add(field, '端口必须是 1–65535 的整数。'); return null; }
    return value;
  }
  function host(value, field, allowIP = true) {
    const result = text(value, field);
    if (result === null) return null;
    if (allowIP && isIP(result)) return result.toLowerCase();
    const normalized = result.toLowerCase().replace(/\.$/, '');
    const labels = normalized.split('.');
    if (!normalized || normalized.length > 253 || /^[\d.]+$/.test(normalized)
      || labels.some(label => label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) {
      add(field, '必须是有效 IP 或 DNS 名称，不接受选项、空白或 Shell 字符。');
      return null;
    }
    return normalized;
  }
  function localPath(value, field, os, emptyAllowed = false) {
    const result = text(value, field);
    if (result === null || (emptyAllowed && result === '')) return result;
    if (!result) { add(field, '必须是目标 Internal 上的绝对本机路径。'); return null; }
    if (os === 'windows') {
      if (!/^[a-z]:[\\/]/i.test(result) || /[<>"|?*]/.test(result) || result.slice(2).includes(':')) {
        add(field, 'Windows 路径必须含盘符且为绝对本机路径，不支持 UNC、设备路径或通配符。'); return null;
      }
      const segments = result.slice(3).split(/[\\/]/).filter(Boolean);
      if (!segments.length || segments.some(segment => segment === '.' || segment === '..' || /[. ]$/.test(segment)
        || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment))) {
        add(field, '路径不能是盘符根目录，或包含相对段、保留设备名及末尾点/空格。'); return null;
      }
      const normalized = path.win32.normalize(result);
      return normalized[0].toUpperCase() + normalized.slice(1).replace(/\\$/, '');
    }
    if (os === 'linux' || os === 'macos') {
      if (!path.posix.isAbsolute(result) || result.startsWith('//') || result.includes('\\')
        || result.split('/').some(segment => segment === '.' || segment === '..') || path.posix.normalize(result) === '/') {
        add(field, '必须是非根目录的 POSIX 绝对路径，不接受相对段或 Windows 路径。'); return null;
      }
      return path.posix.normalize(result).replace(/\/$/, '');
    }
    return null;
  }
  function ipv4(value, field) {
    const result = text(value, field);
    if (result === null) return null;
    if (isIP(result) !== 4) { add(field, '当前网络配置只支持 IPv4 地址。'); return null; }
    return result;
  }
  function cidr(value, field) {
    const result = text(value, field);
    if (result === null) return null;
    const match = /^([^/]+)\/(0|[1-9]\d?)$/.exec(result);
    if (!match || isIP(match[1]) !== 4 || Number(match[2]) > 32) { add(field, '必须是有效的 IPv4 CIDR。'); return null; }
    const prefix = Number(match[2]);
    const start = ipNumber(match[1]);
    const size = 2 ** (32 - prefix);
    if (start % size !== 0) { add(field, 'CIDR 必须使用网段起始地址，不能包含主机位。'); return null; }
    return { text: `${match[1]}/${prefix}`, start, end: start + size - 1, prefix, field };
  }
  function httpsUrl(value, field, requireOrigin) {
    const result = text(value, field);
    if (result === null) return null;
    const raw = /^https:\/\/(\[[^\]]+\]|[^:/?#@]+)(?::([0-9]+))?(\/[^?#]*)?$/.exec(result);
    let url;
    try { url = new URL(result); } catch { add(field, '必须是有效 HTTPS URL，端口为 1–65535。'); return null; }
    if (!raw || url.protocol !== 'https:' || url.username || url.password
      || url.search || url.hash || /[\\\s]/.test(result) || url.port === '0') {
      add(field, '必须使用 HTTPS；不接受凭据、空白、反斜线、查询、片段或空端口/端口 0。'); return null;
    }
    const parsedHost = url.hostname.replace(/^\[|\]$/g, '');
    // WHATWG URL accepts noncanonical IPv4 such as 127.1; deployment addresses must be explicit.
    const inputHost = raw[1].replace(/^\[|\]$/g, '');
    if (isIP(parsedHost) === 4 && isIP(inputHost) !== 4) { add(field, 'URL 中 IPv4 必须使用完整四段十进制地址。'); return null; }
    if (!host(inputHost, field)) return null;
    if ((raw[3] || '/') !== url.pathname) { add(field, 'URL 路径不能包含相对段或隐式规范化。'); return null; }
    if (requireOrigin && raw[3] && raw[3] !== '/') { add(field, '公网入口必须是 HTTPS origin，不能带路径。'); return null; }
    return requireOrigin ? url.origin : `${url.origin}${url.pathname.replace(/\/$/, '')}`;
  }

  const root = object(input, '', ['schemaVersion', 'deploymentId', 'internal', 'domestic', 'network', 'access']);
  if (root.schemaVersion !== 1) add('schemaVersion', '当前只支持 schemaVersion 1。');
  const deploymentId = identifier(root.deploymentId, 'deploymentId');
  const internal = object(root.internal, 'internal', ['id', 'os', 'runtime', 'dataDir', 'ports', 'database']);
  const internalId = identifier(internal.id, 'internal.id');
  const os = choice(internal.os, 'internal.os', ['linux', 'windows', 'macos']);
  const runtime = choice(internal.runtime, 'internal.runtime', ['native', 'docker']);
  if (runtime === 'docker' && os && os !== 'linux') add('internal.runtime', 'unsupported：Windows/macOS Internal 当前只规划原生运行时。');
  const dataDir = localPath(internal.dataDir, 'internal.dataDir', os);
  if(os==='windows'&&runtime==='native'&&dataDir&&/[^\x20-\x7e]/.test(dataDir))add('internal.dataDir', '当前 Windows 原生数据目录须使用英文路径（ASCII，可含空格），例如 C:\\ProgramData\\QPJoyLauncher-lab；随包 PostgreSQL 暂不支持中文运行路径。');
  const ports = object(internal.ports, 'internal.ports', ['api', 'identity', 'dns']);
  const apiPort = port(ports.api, 'internal.ports.api');
  const identityPort = port(ports.identity, 'internal.ports.identity');
  const dnsPort = port(ports.dns, 'internal.ports.dns');
  const database = object(internal.database, 'internal.database', ['mode', 'port']);
  choice(database.mode, 'internal.database.mode', ['managed']);
  const databasePort = port(database.port, 'internal.database.port');
  const listeners = [
    ['internal.ports.api', apiPort], ['internal.ports.identity', identityPort],
    ['internal.ports.dns', dnsPort], ['internal.database.port', databasePort]
  ];
  const seenPorts = new Map();
  for (const [field, value] of listeners) {
    if (value === null) continue;
    if (seenPorts.has(value)) add(field, `Internal TCP 监听端口与 ${seenPorts.get(value)} 冲突。`);
    else seenPorts.set(value, field);
  }

  const domestic = object(root.domestic, 'domestic', ['id', 'os', 'runtime', 'ssh']);
  const domesticId = identifier(domestic.id, 'domestic.id');
  if (internalId && internalId === domesticId) add('domestic.id', 'Domestic 与 Internal 必须使用不同节点 ID。');
  choice(domestic.os, 'domestic.os', ['linux']);
  const domesticRuntime = choice(domestic.runtime, 'domestic.runtime', ['native', 'docker']);
  const ssh = object(domestic.ssh, 'domestic.ssh', ['host', 'port', 'user', 'identityFile', 'knownHostsFile']);
  const sshHost = host(ssh.host, 'domestic.ssh.host');
  const sshPort = port(ssh.port, 'domestic.ssh.port');
  const user = text(ssh.user, 'domestic.ssh.user');
  if (user !== null && (user.length > 64 || !/^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(user))) add('domestic.ssh.user', 'SSH 用户名不能是选项或包含空白、Shell 字符。');
  const identityFile = localPath(ssh.identityFile, 'domestic.ssh.identityFile', os, true);
  const knownHostsFile = localPath(ssh.knownHostsFile, 'domestic.ssh.knownHostsFile', os, true);

  const network = object(root.network, 'network', ['driver', 'endpoint', 'subnet', 'domesticAddress', 'internalAddress', 'clientSubnet', 'lanCidrs'], ['site']);
  choice(network.driver, 'network.driver', ['wireguard']);
  const endpoint = object(network.endpoint, 'network.endpoint', ['host', 'port']);
  const endpointHost = host(endpoint.host, 'network.endpoint.host');
  const endpointPort = port(endpoint.port, 'network.endpoint.port');
  let site;
  if (network.site !== undefined) {
    const input = object(network.site, 'network.site', ['driver', 'port', 'transport']);
    const driver = choice(input.driver, 'network.site.driver', ['openvpn']);
    const sitePort = port(input.port, 'network.site.port');
    const transport = choice(input.transport, 'network.site.transport', ['udp', 'tcp']);
    if (transport === 'udp' && sitePort === endpointPort) add('network.site.port', 'OpenVPN 与 H2I WireGuard 的 UDP 端口不能相同。');
    if (transport === 'tcp' && sitePort === sshPort) add('network.site.port', 'OpenVPN TCP 端口不能与 SSH 端口相同。');
    site = { driver, port: sitePort, transport };
  }
  const subnet = cidr(network.subnet, 'network.subnet');
  if (subnet && subnet.prefix > 30) add('network.subnet', '站点隧道网段必须容纳两个不同的可用主机地址，前缀不得超过 /30。');
  const domesticAddress = ipv4(network.domesticAddress, 'network.domesticAddress');
  const internalAddress = ipv4(network.internalAddress, 'network.internalAddress');
  if (domesticAddress && domesticAddress === internalAddress) add('network.internalAddress', '隧道两端地址必须不同。');
  for (const [field, value] of [['network.domesticAddress', domesticAddress], ['network.internalAddress', internalAddress]]) {
    if (value && subnet && !(ipNumber(value) > subnet.start && ipNumber(value) < subnet.end)) add(field, '地址必须属于站点隧道网段，且不能是网络或广播地址。');
  }
  const clientSubnet = cidr(network.clientSubnet, 'network.clientSubnet');
  const lanCidrs = [];
  if (!Array.isArray(network.lanCidrs)) add('network.lanCidrs', '必须是 CIDR 数组。');
  else network.lanCidrs.forEach((value, index) => { const range = cidr(value, `network.lanCidrs[${index}]`); if (range) lanCidrs.push(range); });
  const ranges = [subnet, clientSubnet, ...lanCidrs].filter(Boolean);
  for (let i = 0; i < ranges.length; i++) for (let j = 0; j < i; j++) {
    if (ranges[i].start <= ranges[j].end && ranges[j].start <= ranges[i].end) add(ranges[i].field, `网段与 ${ranges[j].field} 重叠。`);
  }

  const access = object(root.access, 'access', ['publicBaseUrl', 'issuer', 'tls', 'dns']);
  const publicBaseUrl = httpsUrl(access.publicBaseUrl, 'access.publicBaseUrl', true);
  if (site?.transport === 'tcp' && publicBaseUrl && site.port === Number(new URL(publicBaseUrl).port || 443)) add('network.site.port', 'OpenVPN TCP 端口不能与 HTTPS 入口相同。');
  const issuer = httpsUrl(access.issuer, 'access.issuer', false);
  if (publicBaseUrl && sshPort === Number(new URL(publicBaseUrl).port || 443)) add('access.publicBaseUrl', 'Domestic HTTPS TCP 监听端口不能与 SSH TCP 端口重复。');
  if (publicBaseUrl && issuer && issuer !== `${publicBaseUrl}/identity`) add('access.issuer', 'issuer 必须为当前公网入口的 /identity，不能属于另一个 origin。');
  const tls = object(access.tls, 'access.tls', ['mode'], ['email', 'agreeToTerms']);
  const tlsMode = choice(tls.mode, 'access.tls.mode', ['private-ca', 'provided', 'letsencrypt']);
  let certificateEmail;
  if (tlsMode === 'letsencrypt') {
    certificateEmail = text(tls.email, 'access.tls.email');
    if (certificateEmail !== null && (!/^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?\.[a-zA-Z]{2,}$/.test(certificateEmail) || certificateEmail.length > 254)) add('access.tls.email', '请填写接收证书通知的有效邮箱。');
    if (tls.agreeToTerms !== true) add('access.tls.agreeToTerms', '自动申请证书需要同意 Let’s Encrypt 服务条款。');
    if (publicBaseUrl) {
      const name = new URL(publicBaseUrl).hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
      if (isIP(name) || !name.includes('.') || name.endsWith('.internal') || name.endsWith('.local') || name.endsWith('.test') || name === 'localhost') add('access.publicBaseUrl', '自动证书请使用可公开解析的域名。');
      if (Number(new URL(publicBaseUrl).port || 443) === 80) add('access.publicBaseUrl', 'TCP 80 用于证书验证与 HTTP 跳转，不能同时作为 HTTPS 入口。');
    }
    if (sshPort === 80 || site?.transport === 'tcp' && site.port === 80) add('access.tls.mode', '自动证书需要 Domestic TCP 80，请调整冲突的 SSH 或 OpenVPN 端口。');
  } else if (tls.email !== undefined || tls.agreeToTerms !== undefined) add('access.tls', '证书邮箱和条款仅适用于自动证书模式。');
  const dns = object(access.dns, 'access.dns', ['zone', 'server']);
  const zone = host(dns.zone, 'access.dns.zone', false);
  if (zone && !zone.includes('.')) add('access.dns.zone', '内网 zone 必须至少包含两个 DNS 标签。');
  const dnsServer = ipv4(dns.server, 'access.dns.server');
  if (dnsServer && internalAddress && dnsServer !== internalAddress) add('access.dns.server', '当前 1D1I profile 的 DNS authority 必须使用 Internal 隧道地址。');

  if (errors.length) return { valid: false, errors };
  return {
    valid: true,
    errors: [],
    profile: {
      schemaVersion: 1, deploymentId,
      internal: { id: internalId, os, runtime, dataDir, ports: { api: apiPort, identity: identityPort, dns: dnsPort }, database: { mode: 'managed', port: databasePort } },
      domestic: { id: domesticId, os: 'linux', runtime: domesticRuntime, ssh: { host: sshHost, port: sshPort, user, identityFile, knownHostsFile } },
      network: { driver: 'wireguard', endpoint: { host: endpointHost, port: endpointPort }, subnet: subnet.text, domesticAddress, internalAddress, clientSubnet: clientSubnet.text, lanCidrs: lanCidrs.map(range => range.text).sort(), ...(site ? { site } : {}) },
      access: { publicBaseUrl, issuer, tls: { mode: tlsMode, ...(tlsMode === 'letsencrypt' ? { email: certificateEmail, agreeToTerms: true } : {}) }, dns: { zone, server: dnsServer } }
    }
  };
}

function ipNumber(value) {
  return value.split('.').reduce((number, octet) => number * 256 + Number(octet), 0);
}
