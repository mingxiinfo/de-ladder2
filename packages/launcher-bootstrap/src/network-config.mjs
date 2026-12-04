import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { isIP } from 'node:net';
import path from 'node:path';
import { validateProfile } from './profile.mjs';

export const NETWORK_PROVENANCE = Object.freeze([
  { source: 'electron-plugin/packages/tunnel-cli/src/edge.ts:1720,2026-2069', policy: 'X25519 keys supplied by caller; Internal dials public Domestic with keepalive 25. Linux-only PostUp hooks are not copied to Windows.' },
  { source: 'electron-plugin/packages/electron-core-wireguard/src/index.ts:372-412,698-710', policy: 'Portable WireGuard configuration and Windows tunnel-service configuration format.' },
  { source: 'electron-dock/mx-launcher/server/src/store/domain.ts:7977', policy: 'H2I requires same-interface Domestic relay and IPv4 forwarding, unlike the edge wg-nginx backhaul-only stack.' },
  { source: 'electron-dock/mx-launcher/server/src/modules/admin/admin.controller.ts:6592-6603,6635-6658', policy: 'Method-restricted H2I public facade; all unmatched public paths are denied. Upstream is the authenticated Identity facade, never a blanket API proxy.' },
]);

/** Pure rendering only. Returned WG contents contain private keys: never log this object. */
export function renderNetworkConfig(input, options = {}) {
  const checked = validateProfile(input);
  if (!checked.valid) throw failure('INVALID_PROFILE', '部署 profile 无效。', checked.errors);
  const profile = checked.profile;
  const { network, internal, domestic, access } = profile;
  if (internal.runtime !== 'native' || domestic.runtime !== 'native') {
    return blocked('此材料生成器只支持原生 1 Domestic + 1 Internal。', 'native-runtime-required');
  }
  if (network.lanCidrs.length && internal.os !== 'linux') {
    return blocked('Windows/macOS 的 LAN 转发和 NAT 尚未实现；本机应用访问不受此限制。请清空 LAN 网段。', 'lan-forwarding-unimplemented');
  }
  if (Number(network.clientSubnet.split('/')[1]) > 30) throw failure('INVALID_NETWORK', 'H2I 客户端网段必须包含可分配的主机地址。');
  const suffix = createHash('sha256').update(profile.deploymentId).digest('hex').slice(0, 10);
  const openvpn = network.site?.driver === 'openvpn';
  if (openvpn && network.lanCidrs.length) return blocked('OpenVPN 回源目前只支持访问 Internal 本机服务。', 'openvpn-lan-unimplemented');
  const interfaces = {
    domestic: interfaceName(options.interfaces?.domestic ?? `qpl-${suffix.slice(0, 8)}-d`),
    internal: interfaceName(options.interfaces?.internal ?? `qpl-${suffix.slice(0, 8)}-i`),
    ...(openvpn ? { site: `qpo-${suffix}` } : {}),
  };
  const keys = { domestic: keyPair(options.keys?.domestic, 'Domestic'), internal: keyPair(options.keys?.internal, 'Internal') };
  if (keys.domestic.publicKey === keys.internal.publicKey) throw failure('INVALID_KEYS', 'Domestic 与 Internal 必须使用不同的密钥对。');
  const tls = {
    certificateFile: posixFile(options.tls?.certificateFile, 'TLS certificateFile'),
    privateKeyFile: posixFile(options.tls?.privateKeyFile, 'TLS privateKeyFile'),
  };
  const upstreams = options.upstreams;
  if (upstreams?.identityProtocol !== 'https') throw failure('INVALID_UPSTREAM', '公网回源必须显式选择 HTTPS Identity。');
  const upstream = { ca: posixFile(upstreams.trustedCertificateFile, 'Identity CA'), serverName: hostName(upstreams.serverName) };
  // Older distribution Nginx builds verify DNS SANs but do not match IP SANs.
  if (upstream.serverName !== `launcher.${access.dns.zone}`) throw failure('INVALID_UPSTREAM', 'Identity serverName 必须使用本部署证书覆盖的 launcher.<zone>。');
  let lan = null;
  if (network.lanCidrs.length) {
    if (!['routed', 'masquerade'].includes(options.lan?.mode)) return blocked('Linux LAN 必须明确选择 routed 或 masquerade 并指定 LAN 接口。', 'lan-mode-required');
    lan = { mode: options.lan.mode, interface: interfaceName(options.lan.interface) };
    if (lan.interface === interfaces.internal) throw failure('INVALID_NETWORK', 'LAN 接口不能等于 Internal WireGuard 接口。');
  }
  const peers = normalizePeers(options.h2iPeers ?? [], network.clientSubnet, keys);
  const domesticAllowedIps = [`${network.internalAddress}/32`, ...network.lanCidrs];
  const internalAllowedIps = [`${network.domesticAddress}/32`, network.clientSubnet];
  const endpointHost = isIP(network.endpoint.host) === 6 ? `[${network.endpoint.host}]` : network.endpoint.host;
  const domesticWg = renderWg({ address: openvpn ? undefined : network.domesticAddress, privateKey: keys.domestic.privateKey, port: network.endpoint.port, peers: [
    ...(openvpn ? [] : [{ name: 'Internal service peer', publicKey: keys.internal.publicKey, allowedIps: domesticAllowedIps }]),
    ...peers.map(peer => ({ name: `H2I ${peer.id}`, publicKey: peer.publicKey, allowedIps: [`${peer.address}/32`] })),
  ] });
  const internalWg = renderWg({ address: network.internalAddress, privateKey: keys.internal.privateKey, peers: [
    { name: 'Domestic relay', publicKey: keys.domestic.publicKey, allowedIps: internalAllowedIps, endpoint: `${endpointHost}:${network.endpoint.port}`, keepalive: 25 },
  ] });
  const nginx = renderNginx(profile, tls, upstream);
  const domesticFirewall = firewall(profile, suffix, 'domestic', interfaces.domestic, null);
  const internalFirewall = lan ? firewall(profile, suffix, 'internal', interfaces.internal, lan) : null;
  const localJoin = internal.os === 'windows' ? path.win32.join : path.posix.join;
  const artifacts = [
    artifact('domestic', `/etc/wireguard/${interfaces.domestic}.conf`, domesticWg, true),
    ...(openvpn ? [] : [artifact('internal', localJoin(internal.dataDir, 'wireguard', `${interfaces.internal}.conf`), internalWg, true)]),
    artifact('domestic', `/etc/nginx/conf.d/qpjoy-${suffix}.conf`, nginx),
    ...firewallArtifacts('domestic', suffix, domesticFirewall),
    ...(internalFirewall ? firewallArtifacts('internal', suffix, internalFirewall) : []),
  ];
  return {
    schemaVersion: 1, status: 'ready', deploymentId: profile.deploymentId,
    capabilities: { renderingOnly: true, installationExecuted: false, siteBackhaul: 'supported', h2iRelay: 'supported', lan: lan ? 'supported-linux' : 'not-requested', peerEnrollment: peers.length ? 'configured' : 'required' },
    interfaces,
    domestic: { wireguard: domesticWg, nginx, firewallApplyScript: domesticFirewall.apply, firewallRemoveScript: domesticFirewall.remove, allowedIps: domesticAllowedIps,
      ...(internal.ports.dns !== 53 ? { dnsForwarding: dnsPortForwardingPolicy(profile, interfaces.domestic) } : {}) },
    internal: { wireguard: internalWg, allowedIps: internalAllowedIps, firewallApplyScript: internalFirewall?.apply ?? null, firewallRemoveScript: internalFirewall?.remove ?? null,
      requiredIngress: [
        { protocol: 'tcp', ports: [internal.ports.api, internal.ports.identity, internal.ports.dns], remoteAddresses: [network.domesticAddress, network.clientSubnet] },
        { protocol: 'udp', ports: [internal.ports.dns], remoteAddresses: [network.domesticAddress, network.clientSubnet] },
      ],
    },
    h2i: { peerCount: peers.length, dnsServer: access.dns.server, clientAllowedIps: domesticAllowedIps, fullTunnel: false },
    requirements: [
      'Install the supplied TLS certificate/CA references before nginx -t; preserve the public Host header and /identity path in the Identity facade.',
      'Identity must enforce the public H2I allowlist before forwarding to the loopback API; the public edge never proxies all paths to the API.',
      'The executor must create protected key files, apply Internal ingress rules, install WG services, and verify handshake plus authenticated H2I access.',
      'Apply the owned sysctl file for boot persistence. Removal leaves global ip_forward unchanged because other services may require it.',
      ...(lan?.mode === 'routed' ? [`LAN gateways must route ${network.clientSubnet} back through Internal.`] : []),
    ],
    artifacts, provenance: NETWORK_PROVENANCE,
  };
}

/** Client DNS stays Internal:53; Domestic translates only the port, retaining the H2I source IP. */
export function dnsPortForwardingPolicy(input, iface) {
  const checked = validateProfile(input);
  if (!checked.valid) throw failure('INVALID_PROFILE', 'DNS 转发 profile 无效。', checked.errors);
  const profile = checked.profile;
  interfaceName(iface);
  if (profile.internal.ports.dns === 53) return null;
  const suffix = createHash('sha256').update(profile.deploymentId).digest('hex').slice(0, 10);
  const policy = { chain: `QPL${suffix}DDNS`, interface: iface, clientSubnet: profile.network.clientSubnet,
    address: profile.network.internalAddress, publicPort: 53, listenerPort: profile.internal.ports.dns };
  const tag = createHash('sha256').update(JSON.stringify(policy)).digest('hex').slice(0, 16);
  return { ...policy, comment: `qpjoy:${profile.deploymentId}:dns-forward:${tag}`,
    rules: ['tcp', 'udp'].map(protocol => `-s ${policy.clientSubnet} -d ${policy.address}/32 -i ${iface} -p ${protocol} -m ${protocol} --dport 53 -j DNAT --to-destination ${policy.address}:${policy.listenerPort}`) };
}

function blocked(message, reason) {
  return { schemaVersion: 1, status: 'blocked', reason, message, capabilities: { renderingOnly: true, installationExecuted: false, lan: 'blocked' }, artifacts: [], provenance: NETWORK_PROVENANCE };
}
function failure(code, message, errors) { return Object.assign(new Error(message), { code, ...(errors ? { errors } : {}) }); }
function interfaceName(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]{0,14}$/.test(value)) throw failure('INVALID_INTERFACE', '接口名必须为 1–15 个字母、数字、连字符或下划线，以字母开头。');
  return value;
}
function posixFile(value, label) {
  if (typeof value !== 'string' || !/^\/[A-Za-z0-9_./ -]+$/.test(value) || value.endsWith('/') || value.includes('//')
    || value.split('/').some(part => part === '.' || part === '..') || path.posix.normalize(value) !== value) throw failure('INVALID_PATH', `${label} 必须是无 Shell/Nginx 特殊字符的 Domestic 绝对文件路径。`);
  return value;
}
function hostName(value) {
  if (typeof value !== 'string' || value.length > 253 || (!isIP(value) && !value.split('.').every(part => /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(part)))) throw failure('INVALID_UPSTREAM', 'Identity serverName 必须是证书覆盖的有效主机名或 IP。');
  return value;
}
function key(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(value) || Buffer.from(value, 'base64').toString('base64') !== value || Buffer.from(value, 'base64').every(byte => byte === 0)) throw failure('INVALID_KEYS', 'WireGuard 密钥必须是非零、规范 Base64 编码的 32 字节密钥。');
  return value;
}
function keyPair(pair, label) {
  const privateKey = key(pair?.privateKey), publicKey = key(pair?.publicKey);
  const secret = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), Buffer.from(privateKey, 'base64')]), format: 'der', type: 'pkcs8' });
  const derived = createPublicKey(secret).export({ format: 'jwk' }).x;
  if (Buffer.from(derived, 'base64url').toString('base64') !== publicKey) throw failure('INVALID_KEYS', `${label} 的公钥与私钥不匹配。`);
  return { privateKey, publicKey };
}
function ipNumber(value) { return value.split('.').reduce((total, part) => total * 256 + Number(part), 0); }
function normalizePeers(peers, subnet, keys) {
  if (!Array.isArray(peers) || peers.length > 4096) throw failure('INVALID_PEERS', 'H2I peers 必须是最多 4096 项的数组。');
  const [base, prefix] = subnet.split('/'), start = ipNumber(base), end = start + 2 ** (32 - Number(prefix)) - 1;
  const ids = new Set(), addresses = new Set(), publicKeys = new Set([keys.domestic.publicKey, keys.internal.publicKey]);
  return peers.map(peer => {
    if (!peer || typeof peer.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/.test(peer.id) || ids.has(peer.id)) throw failure('INVALID_PEERS', 'H2I peer 标识无效或重复。');
    if (isIP(peer.address) !== 4 || ipNumber(peer.address) <= start || ipNumber(peer.address) >= end || addresses.has(peer.address)) throw failure('INVALID_PEERS', 'H2I peer 地址必须是客户端网段内唯一的可用主机地址。');
    const publicKey = key(peer.publicKey);
    if (publicKeys.has(publicKey)) throw failure('INVALID_PEERS', 'H2I peer 公钥重复或与站点 peer 冲突。');
    ids.add(peer.id); addresses.add(peer.address); publicKeys.add(publicKey);
    return { id: peer.id, address: peer.address, publicKey };
  }).sort((a, b) => a.id.localeCompare(b.id));
}
function renderWg({ address, privateKey, port, peers }) {
  return ['# Managed by qpjoy launcher-bootstrap; contains a private key.', '[Interface]', ...(address ? [`Address = ${address}/32`] : []), `PrivateKey = ${privateKey}`, ...(port ? [`ListenPort = ${port}`] : []),
    ...peers.flatMap(peer => ['', `# ${peer.name}`, '[Peer]', `PublicKey = ${peer.publicKey}`, `AllowedIPs = ${peer.allowedIps.join(', ')}`, ...(peer.endpoint ? [`Endpoint = ${peer.endpoint}`] : []), ...(peer.keepalive ? [`PersistentKeepalive = ${peer.keepalive}`] : [])]), ''].join('\n');
}

/** Fixed Identity facade only; no caller-provided Nginx directives. */
export function renderDomesticNginxConfig(input, paths) {
  const checked = validateProfile(input);
  if (!checked.valid) throw failure('INVALID_PROFILE', '部署 profile 无效。');
  return renderNginx(checked.profile,
    { certificateFile: posixFile(paths.certificateFile, 'TLS certificateFile'), privateKeyFile: posixFile(paths.privateKeyFile, 'TLS privateKeyFile') },
    { ca: posixFile(paths.trustedCertificateFile, 'Identity CA'), serverName: hostName(`launcher.${checked.profile.access.dns.zone}`) });
}

function renderNginx(profile, tls, upstream) {
  const { network, internal, access } = profile, publicUrl = new URL(access.publicBaseUrl);
  const proxy = [
    `proxy_pass https://${network.internalAddress}:${internal.ports.identity};`,
    `proxy_set_header Host "${publicUrl.host}";`, `proxy_set_header X-Forwarded-Host "${publicUrl.host}";`,
    'proxy_set_header X-Forwarded-Proto https;', 'proxy_set_header X-Forwarded-For $remote_addr;', 'proxy_set_header X-Real-IP $remote_addr;',
    'proxy_set_header X-MX-Ops-Token "";', 'proxy_set_header X-MX-Identity-Gateway "";', 'proxy_set_header X-MX-Client-IP "";',
    'proxy_set_header Forwarded "";', 'proxy_set_header Authorization $http_authorization;',
    'proxy_set_header X-MX-Forwarded-By domestic-edge;', 'proxy_ssl_verify on;', 'proxy_ssl_verify_depth 3;',
    `proxy_ssl_trusted_certificate "${upstream.ca}";`, `proxy_ssl_name "${upstream.serverName}";`, 'proxy_ssl_server_name on;',
    'proxy_connect_timeout 10s;', 'proxy_read_timeout 60s;',
  ];
  const location = (match, method, health = false) => [`    location ${match} {`, ...(method ? [`        if ($request_method != ${method}) { return 405; }`] : []), ...proxy.map(line => `        ${health && line.startsWith('proxy_pass ') ? line.replace(/;$/, '/healthz;') : line}`), '    }'];
  return ['# Managed by qpjoy launcher-bootstrap. Public allowlist; Identity authenticates admin access.', 'server {', `    listen ${publicUrl.port || 443} ssl;`, `    server_name ${publicUrl.hostname};`,
    `    ssl_certificate "${tls.certificateFile}";`, `    ssl_certificate_key "${tls.privateKeyFile}";`, '    ssl_protocols TLSv1.2 TLSv1.3;', '    client_max_body_size 10m;',
    `    error_page 497 =308 ${publicUrl.origin}$request_uri;`,
    ...['= /identity', '^~ /identity/', '= /admin', '^~ /admin/', '^~ /auth/admin/', '^~ /admin-api/'].flatMap(match => location(match)),
    ...['/bootstrap-healthz', '/internal-healthz'].flatMap(route => location(`= ${route}`, 'GET', true)),
    ...location('~ ^/internal/v1/launcher-network/products/[A-Za-z0-9._-]+$', 'GET'),
    ...['/internal/v1/sdk/oauth/token', '/internal/v1/launcher-network/enrollments', '/internal/v1/launcher-network/snapshots'].flatMap(route => location(`= ${route}`, 'POST')),
    ...location('= /internal/v1/mincave/session', 'POST'),
    ...location('= /internal/v1/mincave/devices', 'GET'),
    ...location('= /native-pairing/exchange', 'POST'),
    ...location('~ ^/internal/v1/launcher-network/leases/[A-Za-z0-9._-]+/(release|domestic-peer/sync|internal-direct-peer/sync|domestic-relay/diagnostics)$', 'POST'),
    '    location = / { return 302 /admin/; }',
    '    location / { return 404; }', '}', ''].join('\n');
}

function artifact(target, filePath, content, sensitive = false, mode = sensitive ? '0600' : '0644') { return { target, path: filePath, content, sensitive, mode }; }
function firewallArtifacts(target, suffix, scripts) {
  return [artifact(target, `/opt/qpjoy-launcher/${suffix}/network-apply.sh`, scripts.apply, false, '0700'), artifact(target, `/opt/qpjoy-launcher/${suffix}/network-remove.sh`, scripts.remove, false, '0700'), artifact(target, `/etc/sysctl.d/90-qpjoy-${suffix}.conf`, 'net.ipv4.ip_forward=1\n')];
}

// Dedicated chains only. Never flush built-in chains or change their policies.
// Existing chains must carry our exact configuration marker; changing policy requires explicit removal first.
function firewall(profile, suffix, role, wg, lan) {
  const { network, internal, access } = profile;
  const targets = [`${network.internalAddress}/32`, ...network.lanCidrs];
  const chains = [], short = role === 'domestic' ? 'D' : 'I';
  if (role === 'domestic') {
    const openvpn = network.site?.driver === 'openvpn', site = openvpn ? `qpo-${suffix}` : wg;
    chains.push({ table: 'filter', base: 'INPUT', name: `QPL${suffix}${short}IN`, rules: [
      `-p udp --dport ${network.endpoint.port} -j ACCEPT`, `-p tcp --dport ${new URL(access.publicBaseUrl).port || 443} -j ACCEPT`,
      ...(access.tls.mode === 'letsencrypt' ? ['-p tcp --dport 80 -j ACCEPT'] : []),
      ...(openvpn ? [`-p ${network.site.transport} --dport ${network.site.port} -j ACCEPT`] : []),
      `-i ${site} -s ${network.internalAddress}/32 -j ACCEPT`, `-i ${wg} -j DROP`, ...(openvpn ? [`-i ${site} -j DROP`] : []),
    ] });
    chains.push({ table: 'filter', base: 'FORWARD', name: `QPL${suffix}${short}FW`, rules: [
      ...targets.flatMap(target => [`-i ${wg} -o ${site} -s ${network.clientSubnet} -d ${target} -j ACCEPT`, `-i ${site} -o ${wg} -s ${target} -d ${network.clientSubnet} -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT`]),
      `-i ${wg} -j DROP`, `-o ${wg} -j DROP`,
      ...(openvpn ? [`-i ${site} -j DROP`, `-o ${site} -j DROP`] : []),
    ] });
    const dns = dnsPortForwardingPolicy(profile, wg);
    if (dns) chains.push({ table: 'nat', base: 'PREROUTING', name: dns.chain, owner: dns.comment, rules: dns.rules });
  } else {
    chains.push({ table: 'filter', base: 'FORWARD', name: `QPL${suffix}${short}FW`, rules: [
      ...network.lanCidrs.flatMap(cidr => [`-i ${wg} -o ${lan.interface} -s ${network.clientSubnet} -d ${cidr} -j ACCEPT`, `-i ${lan.interface} -o ${wg} -s ${cidr} -d ${network.clientSubnet} -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT`]),
      `-i ${wg} -j DROP`, `-o ${wg} -j DROP`,
    ] });
    if (lan.mode === 'masquerade') chains.push({ table: 'nat', base: 'POSTROUTING', name: `QPL${suffix}${short}NT`, rules: network.lanCidrs.map(cidr => `-s ${network.clientSubnet} -d ${cidr} -o ${lan.interface} -j MASQUERADE`) });
  }
  const policyHash = createHash('sha256').update(JSON.stringify(chains)).digest('hex').slice(0, 16);
  const owner = `qpjoy:${profile.deploymentId}:${role}:${policyHash}`;
  const ownerOf = chain => chain.owner ?? owner;
  const preamble = ['#!/bin/sh', 'set -eu', '# Generated material only; caller must explicitly authorize privileged execution.', '[ "$(id -u)" = 0 ] || { echo "requires root" >&2; exit 1; }', 'command -v iptables >/dev/null', 'ipt() { iptables -w 5 "$@"; }'];
  const verify = chains.flatMap(chain => [`if ipt -t ${chain.table} -S ${chain.name} >/dev/null 2>&1; then`, `  ipt -t ${chain.table} -C ${chain.name} -m comment --comment '${ownerOf(chain)}' -j RETURN || { echo 'foreign or changed chain: ${chain.name}' >&2; exit 1; }`,
    ...(chain.owner ? [`  [ "$(ipt -t ${chain.table} -S ${chain.name} | grep -c '^-A ')" = '${chain.rules.length + 1}' ] || { echo 'changed DNS forwarding chain' >&2; exit 1; }`,
      ...chain.rules.map(rule => `  ipt -t ${chain.table} -C ${chain.name} ${rule} || { echo 'changed DNS forwarding rule' >&2; exit 1; }`),
      `  [ "$(ipt -t ${chain.table} -S ${chain.name} | tail -n 1 | tr -d '\"')" = '-A ${chain.name} -m comment --comment ${ownerOf(chain)} -j RETURN' ] || { echo 'changed DNS forwarding order' >&2; exit 1; }`] : []), 'fi']);
  const apply = [...preamble, 'command -v sysctl >/dev/null', ...verify,
    ...chains.flatMap(chain => [`if ! ipt -t ${chain.table} -S ${chain.name} >/dev/null 2>&1; then`, `  ipt -t ${chain.table} -N ${chain.name}`, ...chain.rules.map(rule => `  ipt -t ${chain.table} -A ${chain.name} ${rule}`), `  ipt -t ${chain.table} -A ${chain.name} -m comment --comment '${ownerOf(chain)}' -j RETURN`, 'fi']),
    ...chains.map(chain => `ipt -t ${chain.table} -C ${chain.base} -m comment --comment '${ownerOf(chain)}' -j ${chain.name} 2>/dev/null || ipt -t ${chain.table} -I ${chain.base} 1 -m comment --comment '${ownerOf(chain)}' -j ${chain.name}`),
    'sysctl -w net.ipv4.ip_forward=1 >/dev/null', ''].join('\n');
  const remove = [...preamble, ...verify, ...chains.flatMap(chain => [
    `while ipt -t ${chain.table} -C ${chain.base} -m comment --comment '${ownerOf(chain)}' -j ${chain.name} 2>/dev/null; do ipt -t ${chain.table} -D ${chain.base} -m comment --comment '${ownerOf(chain)}' -j ${chain.name}; done`,
    `if ipt -t ${chain.table} -S ${chain.name} >/dev/null 2>&1; then ipt -t ${chain.table} -F ${chain.name}; ipt -t ${chain.table} -X ${chain.name}; fi`,
  ]), '# Global ip_forward and all other owners\' firewall rules remain unchanged.', ''].join('\n');
  return { apply, remove };
}
