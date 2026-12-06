import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { validateProfile } from '../../launcher-bootstrap/src/profile.mjs';
import { buildSshInvocation } from '../../launcher-bootstrap/src/preflight.mjs';
import { command } from './io.mjs';
import { validateServiceRules, serviceGeneration } from './service-rules.mjs';
import { publicCertificatePaths } from './domestic-certificate.mjs';

export const DOMESTIC_SERVICES_LIMIT = 32;
const digest = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const invalid = message => Object.assign(new Error(message), { code: 'DOMESTIC_SERVICES_INVALID' });
function exact(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key)) || fields.some(key => !Object.hasOwn(value, key))) throw invalid('服务配置字段无效。');
}
function checkedProfile(input) { const result = validateProfile(input); if (!result.valid) throw invalid('部署配置无效。'); return result.profile; }
/** One canonical order is shared by Internal durable jobs and Domestic revisions. */
export function validateDomesticServices(input, services) {
  const normalized = validateServiceRules(checkedProfile(input), services);
  return { schemaVersion: 1, services: normalized, generation: serviceGeneration(normalized) };
}

export function buildDomesticServicesRequest(input, options) {
  const profile = checkedProfile(input);
  if (!options || !['services.plan', 'services.apply', 'services.status'].includes(options.kind) || typeof options.requestId !== 'string' || !/^[A-Za-z0-9-]{8,80}$/.test(options.requestId)) throw invalid('服务发布请求无效。');
  const base = { schemaVersion: 1, kind: options.kind, deploymentId: profile.deploymentId, profileHash: digest(profile), requestId: options.requestId };
  if (options.kind === 'services.status') { exact(options, ['kind', 'requestId']); return base; }
  exact(options, ['kind', 'requestId', 'expectedRevision', 'revision', 'services']);
  if (!Number.isSafeInteger(options.expectedRevision) || options.expectedRevision < 0 || options.revision !== options.expectedRevision + 1) throw invalid('服务版本必须按顺序递增。');
  return { ...base, expectedRevision: options.expectedRevision, revision: options.revision, ...validateDomesticServices(profile, options.services) };
}

/** Existing LocalService key, strict host trust, no desktop agent or password. */
export async function applyDomesticServices(config, request, { signal, run = command } = {}) {
  signal?.throwIfAborted();
  const fields = request.kind === 'services.status' ? ['kind', 'requestId'] : ['kind', 'requestId', 'expectedRevision', 'revision', 'services'];
  const canonical = buildDomesticServicesRequest(config.profile, Object.fromEntries(fields.map(key => [key, request[key]])));
  if (JSON.stringify(canonical) !== JSON.stringify(request)) throw invalid('服务请求不是当前部署的规范数据。');
  const profile = structuredClone(config.profile), network = config.siteNetwork;
  if (!network?.controlKeyFile || !network.knownHostsFile || !network.sshPath) throw invalid('专用服务控制凭据尚未准备。');
  const systemSsh = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe');
  if (profile.internal.os === 'windows' && resolve(network.sshPath).toLowerCase() !== resolve(systemSsh).toLowerCase()) throw invalid('常驻服务必须使用系统 OpenSSH。');
  profile.domestic.ssh.identityFile = network.controlKeyFile; profile.domestic.ssh.knownHostsFile = network.knownHostsFile;
  const invocation = buildSshInvocation(profile, { sshPath: network.sshPath });
  const args = ['-o', 'IdentityAgent=none', '-o', 'GlobalKnownHostsFile=none', '-o', 'CertificateFile=none', ...invocation.args.slice(0, -2), 'qpjoy-services-control'];
  const unknown = { schemaVersion: 1, status: 'unknown', requestId: request.requestId, retryRequiresStatus: true };
  let result; try { result = await run(invocation.command, args, { input: JSON.stringify(request), timeout: 90000, signal }); } catch { return unknown; }
  if (result.code !== 0 || result.expired || result.aborted) return unknown;
  let receipt; try { receipt = JSON.parse(result.stdout); } catch { return unknown; }
  if (!receipt || receipt.schemaVersion !== 1 || receipt.deploymentId !== profile.deploymentId || receipt.requestId !== request.requestId || !['planned', 'applied', 'status', 'rejected', 'rolled-back', 'rollback-failed', 'unknown'].includes(receipt.status)) return unknown;
  if (['planned', 'applied'].includes(receipt.status) && (receipt.generation !== request.generation || receipt.revision !== request.revision)) return unknown;
  return receipt;
}

export function renderDomesticServices(input, services) {
  const profile = checkedProfile(input), checked = validateDomesticServices(profile, services), suffix = digest(profile.deploymentId).slice(0, 10);
  const root = `/opt/qpjoy-launcher/${suffix}`, url = new URL(profile.access.publicBaseUrl), iface = `qpl-${suffix.slice(0, 8)}-d`, site = profile.network.site ? `qpo-${suffix}` : iface;
  const published = checked.services.filter(service => service.enabled && service.access === 'public');
  const http = published.filter(service => service.protocol === 'http'), connection = `qps_${suffix}_connection`;
  const certificate = publicCertificatePaths(profile, root);
  const nginx = ['# QPJoy managed application services. Only explicit public services listen on Domestic.',
    ...(http.length ? [`map $http_upgrade $${connection} { default upgrade; '' close; }`] : []),
    ...http.flatMap(service => ['server {', `    listen ${service.domesticPort} ssl;`, `    server_name ${url.hostname};`,
      `    ssl_certificate "${certificate.certificateFile}";`, `    ssl_certificate_key "${certificate.privateKeyFile}";`, '    ssl_protocols TLSv1.2 TLSv1.3;',
      '    error_page 497 = @plain_http;',
      ...['/', '@plain_http'].flatMap(location => [`    location ${location} {`, `        proxy_pass https://${profile.network.internalAddress}:${service.internalPort};`, '        proxy_ssl_verify on;',
      `        proxy_ssl_trusted_certificate "${root}/current/ca.crt";`, `        proxy_ssl_name "launcher.${profile.access.dns.zone}";`, '        proxy_ssl_server_name on;',
      '        proxy_http_version 1.1;', '        proxy_set_header Upgrade $http_upgrade;', `        proxy_set_header Connection $${connection};`,
      `        proxy_set_header Host "${url.host}";`, `        proxy_set_header X-Forwarded-Host "${url.hostname}:${service.domesticPort}";`,
      `        proxy_set_header X-Forwarded-Proto ${location === '/' ? 'https' : 'http'};`, '        proxy_set_header X-Forwarded-For $remote_addr;', '        proxy_set_header X-Real-IP $remote_addr;',
      ...['X-MX-Ops-Token', 'X-MX-Identity-Gateway', 'X-MX-Client-IP', 'Forwarded', 'X-QP-Service-ID', 'X-QP-Access'].map(header => `        proxy_set_header ${header} "";`),
      '        proxy_connect_timeout 10s;', '        proxy_read_timeout 60s;', '    }']), '}']), ''].join('\n');
  const tag = checked.generation.slice(0, 8) + 'v3', owner = `qpjoy-services:${profile.deploymentId}:${checked.generation}:v3`;
  const chains = ['IN', 'FW', 'PR', 'PO'].map(role => ({ name: `QPS${suffix}${role}${tag}`, table: ['PR', 'PO'].includes(role) ? 'nat' : 'filter', role, owner, rules: [] }));
  const [incoming, forward, prerouting, postrouting] = chains;
  incoming.rules = http.map(service => ['-p', 'tcp', '-m', 'tcp', '--dport', String(service.domesticPort), '-j', 'ACCEPT']);
  for (const service of checked.services.filter(item => item.enabled)) {
    const protocol = service.protocol === 'udp' ? 'udp' : 'tcp', port = String(service.internalPort), address = profile.network.internalAddress;
    forward.rules.push(['-i', iface, '-o', site, '-s', profile.network.clientSubnet, '-d', `${address}/32`, '-p', protocol, '-m', protocol, '--dport', port, '-j', 'ACCEPT'],
      ['-i', site, '-o', iface, '-s', `${address}/32`, '-d', profile.network.clientSubnet, '-p', protocol, '-m', protocol, '--sport', port, '-m', 'conntrack', '--ctstate', 'ESTABLISHED,RELATED', '-j', 'ACCEPT']);
  }
  prerouting.rules = [...new Set([iface, site])].map(device => ['-i', device, '-j', 'RETURN']);
  for (const service of published.filter(item => item.protocol !== 'http')) {
    const protocol = service.protocol, publicPort = String(service.domesticPort), internalPort = String(service.internalPort), address = profile.network.internalAddress;
    prerouting.rules.push(['-p', protocol, '-m', protocol, '--dport', publicPort, '-m', 'addrtype', '--dst-type', 'LOCAL', '-j', 'DNAT', '--to-destination', `${address}:${internalPort}`]);
    forward.rules.push(['-o', site, '-d', `${address}/32`, '-p', protocol, '-m', protocol, '--dport', internalPort, '-m', 'conntrack', '--ctstate', 'DNAT', '--ctorigdstport', publicPort, '--ctdir', 'ORIGINAL', '-j', 'ACCEPT']);
    forward.rules.push(['-i', site, '-s', `${address}/32`, '-p', protocol, '-m', protocol, '--sport', internalPort, '-m', 'conntrack', '--ctstate', 'ESTABLISHED,RELATED', '--ctorigdstport', publicPort, '--ctdir', 'REPLY', '-j', 'ACCEPT']);
    postrouting.rules.push(['-o', site, '-d', `${address}/32`, '-p', protocol, '-m', protocol, '--dport', internalPort, '-m', 'conntrack', '--ctstate', 'DNAT', '--ctorigdstport', publicPort, '--ctdir', 'ORIGINAL', '-j', 'SNAT', '--to-source', profile.network.domesticAddress]);
  }
  for (const chain of chains) chain.rules.push(['-m', 'comment', '--comment', owner, '-j', 'RETURN']);
  return { schemaVersion: 1, deploymentId: profile.deploymentId, generation: checked.generation, services: checked.services, nginx, firewall: { chains,
    hooks: [{ table: 'filter', base: 'INPUT', chain: incoming.name, position: 1 }, { table: 'filter', base: `QPL${suffix}DFW`, chain: forward.name, position: 2 },
      { table: 'nat', base: 'PREROUTING', chain: prerouting.name, position: profile.internal.ports.dns === 53 ? 1 : 2 }, { table: 'nat', base: 'POSTROUTING', chain: postrouting.name, position: 1 }],
    peerGate: { chain: `QPL${suffix}DG`, forward: `QPL${suffix}DFW` } },
    capabilities: { http: true, websocket: true, tcp: true, udp: true, publicIpv6: false, h2iDomesticListener: false } };
}
