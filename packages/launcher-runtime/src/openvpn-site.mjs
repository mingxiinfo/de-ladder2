import 'reflect-metadata';
import { createHash, createPrivateKey, randomBytes, webcrypto, X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import * as x509 from '@peculiar/x509';

const algorithm = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
const hash = value => createHash('sha256').update(value).digest('hex');
const serial = () => `01${randomBytes(15).toString('hex')}`;
const ipNumber = value => value.split('.').reduce((a, part) => a * 256 + Number(part), 0);
const ipText = value => [24, 16, 8, 0].map(shift => (value >>> shift) & 255).join('.');
const error = message => Object.assign(new Error(message), { code: 'SITE_NETWORK_PUBLIC' });

export function openVpnNames(deploymentId) {
  if (typeof deploymentId !== 'string' || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(deploymentId) || deploymentId.length > 63) throw error('OpenVPN 部署标识无效。');
  const suffix = hash(deploymentId).slice(0, 10);
  return { suffix, serverCn: `qpl-${suffix}-domestic`, internalCn: `qpl-${suffix}-internal`, serverInterface: `qpo-${suffix}`, windowsInterface: `QPJoy-OVPN-${suffix}`, serviceId: `QPJoyOpenVPN${suffix}` };
}

async function exportKey(key) {
  const bytes = Buffer.from(await webcrypto.subtle.exportKey('pkcs8', key));
  return createPrivateKey({ key: bytes, format: 'der', type: 'pkcs8' }).export({ format: 'pem', type: 'pkcs8' }).toString();
}

/** Secret material: retain only inside the protected Internal data directory. */
export async function createOpenVpnPki(deploymentId, { now = Date.now() } = {}) {
  const names = openVpnNames(deploymentId), notBefore = new Date(now - 60_000);
  const caKeys = await webcrypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
  const ca = await x509.X509CertificateGenerator.createSelfSigned({ name: `CN=qpl-${names.suffix}-openvpn-ca`, serialNumber: serial(), notBefore,
    notAfter: new Date(now + 5 * 365 * 86400_000), signingAlgorithm: algorithm, keys: caKeys,
    extensions: [new x509.BasicConstraintsExtension(true, 0, true), new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true)] }, webcrypto);
  async function leaf(cn, usage) {
    const keys = await webcrypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
    const cert = await x509.X509CertificateGenerator.create({ subject: `CN=${cn}`, issuer: ca.subject, serialNumber: serial(), notBefore,
      notAfter: new Date(now + 90 * 86400_000), publicKey: keys.publicKey, signingKey: caKeys.privateKey, signingAlgorithm: algorithm,
      extensions: [new x509.BasicConstraintsExtension(false, undefined, true), new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true), new x509.ExtendedKeyUsageExtension([usage])] }, webcrypto);
    return { certPem: cert.toString('pem'), keyPem: await exportKey(keys.privateKey) };
  }
  const materials = { schemaVersion: 1, deploymentId, caPem: ca.toString('pem'), caKeyPem: await exportKey(caKeys.privateKey),
    server: await leaf(names.serverCn, x509.ExtendedKeyUsage.serverAuth), internal: await leaf(names.internalCn, x509.ExtendedKeyUsage.clientAuth),
    tlsCryptKey: `-----BEGIN OpenVPN Static key V1-----\n${randomBytes(256).toString('hex').match(/.{32}/g).join('\n')}\n-----END OpenVPN Static key V1-----\n` };
  validateOpenVpnPki(materials, deploymentId, { now });
  return materials;
}

export function validateOpenVpnPki(materials, deploymentId, { now = Date.now() } = {}) {
  const names = openVpnNames(deploymentId);
  try {
    if (materials?.schemaVersion !== 1 || materials.deploymentId !== deploymentId) throw new Error();
    if (JSON.stringify(materials).length > 128 * 1024) throw new Error();
    const ca = new X509Certificate(materials.caPem);
    const caUsage = new x509.X509Certificate(ca.raw).getExtension(x509.KeyUsagesExtension)?.usages ?? 0;
    if (!ca.ca || !ca.verify(ca.publicKey) || !(caUsage & x509.KeyUsageFlags.keyCertSign) || !ca.checkPrivateKey(createPrivateKey(materials.caKeyPem))) throw new Error();
    for (const [role, cn, usage] of [['server', names.serverCn, x509.ExtendedKeyUsage.serverAuth], ['internal', names.internalCn, x509.ExtendedKeyUsage.clientAuth]]) {
      const cert = new X509Certificate(materials[role].certPem);
      if (cert.ca || cert.subject !== `CN=${cn}` || !cert.checkIssued(ca) || !cert.verify(ca.publicKey) || !cert.checkPrivateKey(createPrivateKey(materials[role].keyPem))
          || cert.keyUsage?.length !== 1 || cert.keyUsage[0] !== usage || [ca, cert].some(item => Date.parse(item.validFrom) > now || Date.parse(item.validTo) <= now)) throw new Error();
    }
    if (!/^-----BEGIN OpenVPN Static key V1-----\n(?:[a-f0-9]{32}\n){16}-----END OpenVPN Static key V1-----\n$/.test(materials.tlsCryptKey)) throw new Error();
    return { names, fingerprint: ca.fingerprint256 };
  } catch { throw error('OpenVPN 证书、角色、有效期或密钥不匹配；请核对原有部署材料。'); }
}

function subnet(value) {
  if (typeof value !== 'string') throw error('OpenVPN 网段无效。');
  const [address, bits, extra] = value.split('/'), prefix = Number(bits);
  if (extra || isIP(address) !== 4 || !/^\d+$/.test(bits ?? '') || prefix < 8 || prefix > 30) throw error('OpenVPN 网段必须为 IPv4 /8–/30。');
  const size = 2 ** (32 - prefix), start = ipNumber(address);
  if (start % size) throw error('OpenVPN 网段不是规范网络地址。');
  const mask = ipText((0xffffffff << (32 - prefix)) >>> 0);
  return { address, prefix, start, end: start + size - 1, mask };
}
function host(value) {
  if (typeof value !== 'string' || value.length > 253 || (!isIP(value) && (!value.includes('.') || !value.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part))))) throw error('OpenVPN 公网地址无效。');
  return value;
}
const inline = (name, content) => [`<${name}>`, content.trim(), `</${name}>`];

/** OpenVPN is the site backhaul only. H2I clients keep their WireGuard endpoint. */
export function renderOpenVpnSite(profile, materials, { remoteDirectory } = {}) {
  const { names } = validateOpenVpnPki(materials, profile?.deploymentId);
  const network = profile.network, site = network?.site;
  if (site?.driver !== 'openvpn' || !['udp', 'tcp'].includes(site.transport) || !Number.isInteger(site.port) || site.port < 1 || site.port > 65535) throw error('OpenVPN 站点端口或传输方式无效。');
  if (!['windows', 'linux', 'macos'].includes(profile.internal?.os) || network.lanCidrs?.length) throw error('OpenVPN 站点目前仅支持 Internal 本机服务。');
  const range = subnet(network.subnet), clients = subnet(network.clientSubnet);
  if (range.start <= clients.end && clients.start <= range.end) throw error('站点与客户端网段不能重叠。');
  for (const address of [network.domesticAddress, network.internalAddress]) if (isIP(address) !== 4 || ipNumber(address) <= range.start || ipNumber(address) >= range.end) throw error('OpenVPN 站点地址不在网段内。');
  if (network.domesticAddress === network.internalAddress) throw error('OpenVPN 两端地址不能相同。');
  const remoteHost = host(network.endpoint?.host);
  const remote = remoteDirectory ?? `/opt/qpjoy-launcher/${names.suffix}/current`;
  if (remote !== `/opt/qpjoy-launcher/${names.suffix}/current`) throw error('OpenVPN 只能使用本部署固定远端目录。');
  const common = ['tls-version-min 1.2', 'data-ciphers AES-256-GCM:AES-128-GCM', 'auth SHA256', 'allow-compression no', 'setenv opt disable-dco', 'persist-key', 'persist-tun', 'script-security 1', 'verb 3'];
  const serverConfig = ['# QPJoy managed OpenVPN site backhaul', `port ${site.port}`, `proto ${site.transport === 'tcp' ? 'tcp-server' : 'udp'}`,
    `dev ${names.serverInterface}`, 'dev-type tun', 'topology subnet', 'mode server', 'tls-server', `ifconfig ${network.domesticAddress} ${range.mask}`,
    `route ${range.address} ${range.mask}`, `client-config-dir "${remote}/openvpn-ccd"`, 'ccd-exclusive', 'max-clients 1', 'verify-client-cert require', 'remote-cert-tls client',
    `verify-x509-name ${names.internalCn} name`, 'dh none', 'keepalive 10 60', ...common,
    `ca "${remote}/openvpn-ca.crt"`, `cert "${remote}/openvpn-server.crt"`, `key "${remote}/openvpn-server.key"`, `tls-crypt "${remote}/openvpn-tls-crypt.key"`,
    `status /opt/qpjoy-launcher/${names.suffix}/openvpn-status.txt 2`, 'status-version 3', ''].join('\n');
  const dev = profile.internal.os === 'windows' ? ['dev tun', `dev-node ${names.windowsInterface}`, 'windows-driver wintun']
    : profile.internal.os === 'macos' ? ['dev tun', 'dev-node utun'] : [`dev ${names.serverInterface}`, 'dev-type tun'];
  const clientConfig = ['# QPJoy managed OpenVPN site client', 'client', `proto ${site.transport === 'tcp' ? 'tcp-client' : isIP(remoteHost) === 6 ? 'udp6' : 'udp'}`, `remote ${remoteHost} ${site.port}`,
    ...dev, 'topology subnet', 'nobind', 'resolv-retry infinite', 'connect-retry 2 30', 'route-nopull',
    ...['redirect-gateway', 'dhcp-option', 'route', 'route-ipv6', 'block-outside-dns', 'register-dns'].map(option => `pull-filter ignore "${option}"`),
    `route-gateway ${network.domesticAddress}`, `route ${clients.address} ${clients.mask} ${network.domesticAddress}`, 'remote-cert-tls server', `verify-x509-name ${names.serverCn} name`,
    ...common, ...inline('ca', materials.caPem), ...inline('cert', materials.internal.certPem), ...inline('key', materials.internal.keyPem), ...inline('tls-crypt', materials.tlsCryptKey), ''].join('\n');
  const ccd = { name: names.internalCn, content: `ifconfig-push ${network.internalAddress} ${range.mask}\n` };
  return { schemaVersion: 1, protocol: 'openvpn', names, serverConfig, clientConfig, ccd,
    serverFiles: [{ name: 'openvpn-server.conf', content: serverConfig }, { name: 'openvpn-ca.crt', content: materials.caPem }, { name: 'openvpn-server.crt', content: materials.server.certPem },
      { name: 'openvpn-server.key', content: materials.server.keyPem }, { name: 'openvpn-tls-crypt.key', content: materials.tlsCryptKey }, { name: `openvpn-ccd/${ccd.name}`, content: ccd.content }].map(file => ({ ...file, mode: '0600' })),
    endpoint: { host: remoteHost, port: site.port, transport: site.transport }, internalAddress: network.internalAddress, domesticAddress: network.domesticAddress,
    clientSubnet: network.clientSubnet, sensitive: true };
}

/** Server status proves the named peer has the assigned address, not application health. */
export function inspectOpenVpnServerStatus(text, { deploymentId, internalAddress, now = Date.now(), maxAgeMs = 10_000 } = {}) {
  const names = openVpnNames(deploymentId);
  if (typeof text !== 'string' || text.length > 128 * 1024 || isIP(internalAddress) !== 4) throw error('OpenVPN 状态输出无效。');
  const lines = text.trim().split(/\r?\n/).map(line => line.split('\t'));
  const times = lines.filter(line => line[0] === 'TIME'), headers = lines.filter(line => line[0] === 'HEADER' && line[1] === 'CLIENT_LIST');
  if (times.length !== 1 || headers.length !== 1 || lines.at(-1)?.[0] !== 'END') throw error('OpenVPN 状态输出不完整。');
  const timestamp = Number(times[0][2]) * 1000;
  if (!Number.isFinite(timestamp) || timestamp > now + 2000 || now - timestamp > maxAgeMs) throw error('OpenVPN 状态已过期。');
  const header = headers[0].slice(1), cn = header.indexOf('Common Name'), address = header.indexOf('Virtual Address');
  if (cn < 0 || address < 0) throw error('OpenVPN 状态格式不受支持。');
  const peers = lines.filter(line => line[0] === 'CLIENT_LIST');
  if (peers.length !== 1 || peers[0][cn] !== names.internalCn || peers[0][address] !== internalAddress) throw error('OpenVPN 尚未连接到本次部署的 Internal。');
  return { connected: true, commonName: names.internalCn, address: internalAddress, observedAt: new Date(timestamp).toISOString() };
}
