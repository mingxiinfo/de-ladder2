import { createHash, createPrivateKey, createPublicKey, X509Certificate, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { lstat, readFile, writeFile, rename, unlink, open } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import { validateProfile } from '../../launcher-bootstrap/src/profile.mjs';
import { renderNetworkConfig } from '../../launcher-bootstrap/src/network-config.mjs';
import { buildSshInvocation, findTool } from '../../launcher-bootstrap/src/preflight.mjs';
import { renderDomesticPeerControl, validateControlPublicKey } from './domestic-peer-control.mjs';
import { renderOpenVpnSite } from './openvpn-site.mjs';
import { renderDomesticServicesControl } from './domestic-services-controller.mjs';
import { domesticCertificatePlan, publicCertificatePaths, certificateInstallScript } from './domestic-certificate.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const fail = (code, message) => Object.assign(new Error(message), { code });
const fileNames = ['wireguard.conf', 'nginx.conf', 'network-apply.sh', 'network-remove.sh', 'network-start.sh', 'network-stop.sh', 'network.service', 'server.crt', 'server.key', 'ca.crt'];

/** Contains private material. Never log, serialize into UI state, or send the full
 * release to Domestic: installDomesticRelease sends only the approved files. */
export function prepareDomesticRelease(input, materials) {
  const checked = validateProfile(input);
  if (!checked.valid) throw fail('INVALID_PROFILE', '部署 profile 无效。');
  const profile = checked.profile;
  if (new URL(profile.access.publicBaseUrl).hostname.startsWith('[') || isIP(profile.network.endpoint.host) === 6) {
    throw fail('UNSUPPORTED_PUBLIC_IPV6', '首期 Domestic 原生发布只支持公网 IPv4 或域名；IPv6 字面量入口尚未适配。');
  }
  if (profile.domestic.runtime !== 'native' || profile.internal.runtime !== 'native' || profile.network.lanCidrs.length) {
    throw fail('UNSUPPORTED_DEPLOYMENT', '首版 Domestic 发布仅支持无 LAN 转发的原生 1D1I。');
  }
  const network = materials?.network;
  if (!network || network.status !== 'ready' || network.deploymentId !== profile.deploymentId
      || JSON.stringify(network).length > 2 * 1024 * 1024) throw fail('INVALID_NETWORK', '必须提供本部署已渲染的网络材料。');
  const suffix = hash(profile.deploymentId).slice(0, 10), root = `/opt/qpjoy-launcher/${suffix}`;
  const current = `${root}/current`, hostname = new URL(profile.access.publicBaseUrl).hostname;
  const certificate = domesticCertificatePlan(profile);
  const identityServerName = `launcher.${profile.access.dns.zone}`;
  const { certPem, keyPem, caPem } = certificates(materials, hostname, identityServerName);
  const keys = { domestic: pairFromConfig(network.domestic?.wireguard), internal: pairFromConfig(network.internal?.wireguard) };
  const h2iPeers = [...network.domestic.wireguard.matchAll(/\n# H2I ([A-Za-z0-9][A-Za-z0-9._-]{0,62})\n\[Peer\]\nPublicKey = ([A-Za-z0-9+/]{43}=)\nAllowedIPs = ([0-9.]+)\/32(?=\n)/g)]
    .map(match => ({ id: match[1], publicKey: match[2], address: match[3] }));
  const rebuilt = renderNetworkConfig(profile, { keys, h2iPeers, interfaces: network.interfaces,
    tls: publicCertificatePaths(profile, root),
    upstreams: { identityProtocol: 'https', trustedCertificateFile: `${current}/ca.crt`, serverName: identityServerName } });
  for (const side of ['domestic', 'internal']) {
    if (network[side]?.wireguard !== rebuilt[side].wireguard) throw fail('INVALID_NETWORK', 'WireGuard 材料与 profile 或允许的 peer 模型不一致。');
  }
  for (const key of ['firewallApplyScript', 'firewallRemoveScript']) {
    if (network.domestic?.[key] !== rebuilt.domestic[key]) throw fail('INVALID_NETWORK', '不接受自定义防火墙命令。');
  }
  const iface = rebuilt.interfaces.domestic, unit = `qpjoy-${suffix}-network.service`;
  const openvpn = profile.network.site?.driver === 'openvpn'
    ? renderOpenVpnSite(profile, materials.openvpnPKI, { remoteDirectory: current }) : null;
  if (network.openvpn !== undefined && JSON.stringify(network.openvpn) !== JSON.stringify(openvpn)) {
    throw fail('INVALID_NETWORK', 'OpenVPN 材料与 profile 或本部署的 PKI 不一致。');
  }
  const siteUnit = `qpjoy-${suffix}-openvpn.service`;
  const siteDependency = openvpn ? ` ${siteUnit}` : '';
  const route = profile.network.clientSubnet;
  const networkStart = `#!/bin/sh\nset -eu\n/bin/sh '${current}/network-apply.sh'\nroute=$(ip -4 route show exact '${route}')\nif [ -n "$route" ]; then printf '%s\\n' "$route" | grep -Eq '^${route.replaceAll('.', '[.]')} dev ${iface}( |$)' || exit 1; fi\nip -4 route replace '${route}' dev '${iface}'\n`;
  const networkStop = `#!/bin/sh\nset -eu\nroute=$(ip -4 route show exact '${route}')\nif [ -n "$route" ]; then printf '%s\\n' "$route" | grep -Eq '^${route.replaceAll('.', '[.]')} dev ${iface}( |$)' || exit 1; ip -4 route del '${route}' dev '${iface}'; fi\n/bin/sh '${current}/network-remove.sh'\n`;
  const service = `[Unit]\nDescription=QPJoy ${suffix} owned relay firewall and route\nRequires=wg-quick@${iface}.service${siteDependency}\nAfter=network-online.target wg-quick@${iface}.service${siteDependency}\nBefore=nginx.service\n[Service]\nType=oneshot\nRemainAfterExit=yes\nExecStart=/bin/sh ${current}/network-start.sh\nExecStop=/bin/sh ${current}/network-stop.sh\nTimeoutStartSec=60\nTimeoutStopSec=60\n[Install]\nWantedBy=multi-user.target\n`;
  const contents = [rebuilt.domestic.wireguard, rebuilt.domestic.nginx + (certificate?.nginx ?? ''), rebuilt.domestic.firewallApplyScript,
    rebuilt.domestic.firewallRemoveScript, networkStart, networkStop, service, certPem, keyPem, caPem];
  const files = fileNames.map((name, index) => ({ name, content: contents[index], mode: name.endsWith('.sh') ? '0700' : '0600', sha256: hash(contents[index]) }));
  if (certificate) files.push(...certificate.files.map(file => ({ ...file, sha256: hash(file.content) })));
  if (openvpn) {
    const content = `[Unit]\nDescription=QPJoy ${suffix} OpenVPN Internal backhaul\nAfter=network-online.target\nWants=network-online.target\nBefore=${unit}\n[Service]\nType=simple\nUser=root\nExecStart=/usr/sbin/openvpn --config ${current}/openvpn-server.conf\nRestart=on-failure\nRestartSec=3\nTimeoutStopSec=20\nNoNewPrivileges=true\nProtectSystem=strict\nProtectHome=true\nPrivateTmp=true\nReadWritePaths=${root}\nCapabilityBoundingSet=CAP_NET_ADMIN CAP_NET_RAW\n[Install]\nWantedBy=multi-user.target\n`;
    files.push(...[...openvpn.serverFiles, { name: 'openvpn.service', content, mode: '0600' }].map(file => ({ ...file, sha256: hash(file.content) })));
  }
  const controlPublicKey = materials.controlPublicKey == null ? null : validateControlPublicKey(materials.controlPublicKey);
  if (controlPublicKey && h2iPeers.length) throw fail('INVALID_NETWORK', '初始网络不能包含 H2I 用户 peer；用户 peer 由实时授权快照添加。');
  const control = controlPublicKey ? renderDomesticPeerControl(profile, { root, iface, internalPublicKey: keys.internal.publicKey,
    domesticPublicKey: keys.domestic.publicKey, domesticPrivateKey: keys.domestic.privateKey, controlPublicKey }) : null;
  if (control) {
    const forward = `QPL${suffix}DFW`, { chain, comment } = control.gate;
    const jump = `-m comment --comment '${comment}' -j '${chain}'`;
    const firstRule = `-A ${forward} -m comment --comment ${comment} -j ${chain}`;
    const guard = `if ipt -t filter -S ${forward} >/dev/null 2>&1; then\n  first=$(ipt -t filter -S ${forward} | sed -n '2p' | tr -d '"')\n  if [ "$first" != '${firstRule}' ]; then ipt -t filter -I ${forward} 1 ${jump}; fi\nfi\n`;
    const applyFile = files.find(file => file.name === 'network-apply.sh');
    applyFile.content = applyFile.content.replace(`if ! ipt -t filter -S ${forward}`, guard + `if ! ipt -t filter -S ${forward}`)
      .replace(`  ipt -t filter -N ${forward}\n`, `  ipt -t filter -N ${forward}\n  ipt -t filter -A ${forward} ${jump}\n`);
    const start = files.find(file => file.name === 'network-start.sh');
    start.content = start.content.replace('set -eu\n', `set -eu\nPATH=/usr/sbin:/usr/bin:/sbin:/bin\nLC_ALL=C\nexport PATH LC_ALL\n/bin/sh '${current}/peer-gate-apply.sh'\n`)
      + `first=$(iptables -w 5 -t filter -S '${forward}' | sed -n '2p' | tr -d '"')\n[ "$first" = '${firstRule}' ] || exit 1\n`;
    const stop = files.find(file => file.name === 'network-stop.sh');
    stop.content = stop.content.replace('set -eu\n', `set -eu\nPATH=/usr/sbin:/usr/bin:/sbin:/bin\nLC_ALL=C\nexport PATH LC_ALL\n/bin/sh '${current}/peer-gate-close.sh'\n`);
    for (const file of [applyFile, start, stop]) file.sha256 = hash(file.content);
    const servicesControl = renderDomesticServicesControl(profile, control.files);
    start.content = start.content.replace(`/bin/sh '${current}/network-apply.sh'`, `${servicesControl.guardCommand}\n/bin/sh '${current}/network-apply.sh'`);
    stop.content = stop.content.replace('set -eu\n', `set -eu\n${servicesControl.blockCommand}\n`); stop.sha256 = hash(stop.content);
    start.content += servicesControl.restoreCommand + '\n'; start.sha256 = hash(start.content);
    files.push(...servicesControl.files.map(file => ({ ...file, sha256: hash(file.content) })));
  }
  const manifest = { schemaVersion: 1, deploymentId: profile.deploymentId, interface: iface,
    domesticAddress: profile.network.domesticAddress, clientSubnet: route,
    wireguardPort: profile.network.endpoint.port, publicPort: Number(new URL(profile.access.publicBaseUrl).port || 443), hostname,
    ...(certificate ? { publicCertificate: { mode: 'letsencrypt', ...publicCertificatePaths(profile, root), unit: certificate.unit, email: certificate.email } } : {}),
    domesticPublicKey: keys.domestic.publicKey, internalPublicKey: keys.internal.publicKey,
    ...(openvpn ? { siteBackhaul: { driver: 'openvpn', interface: openvpn.names.serverInterface, unit: siteUnit,
      port: profile.network.site.port, transport: profile.network.site.transport,
      subnet: profile.network.subnet, internalAddress: profile.network.internalAddress } } : {}),
    control: control ? { unit: control.unit, fingerprint: control.fingerprint, sshUser: profile.domestic.ssh.user } : null,
    files: files.map(({ name, sha256, mode }) => ({ name, sha256, mode })) };
  const manifestText = JSON.stringify(manifest, null, 2) + '\n';
  return { schemaVersion: 1, deploymentId: profile.deploymentId, releaseId: hash(manifestText), root, unit,
    manifest, manifestText, files, sensitive: true,
    // Rebuilding at execution rejects edits to files/scripts even after JSON serialization.
    source: { network: structuredClone(network), certPem, keyPem, caPem, ...(controlPublicKey ? { controlPublicKey } : {}),
      ...(openvpn ? { openvpnPKI: structuredClone(materials.openvpnPKI) } : {}) },
    capabilities: { stage: 'prepared', installationExecuted: false, h2iVerified: false, dynamicPeerController: Boolean(control), controlAuthenticationVerified: false },
  };
}

function pairFromConfig(config) {
  if (typeof config !== 'string' || config.length > 1024 * 1024) throw fail('INVALID_NETWORK', 'WireGuard 配置缺失或过大。');
  const matches = [...config.matchAll(/^PrivateKey = ([A-Za-z0-9+/]{43}=)$/gm)];
  if (matches.length !== 1) throw fail('INVALID_NETWORK', 'WireGuard 私钥字段无效。');
  const privateKey = matches[0][1];
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), Buffer.from(privateKey, 'base64')]), format: 'der', type: 'pkcs8' });
  return { privateKey, publicKey: Buffer.from(createPublicKey(key).export({ format: 'jwk' }).x, 'base64url').toString('base64') };
}

function certificates(materials, hostname, identityServerName) {
  try {
    for (const name of ['certPem', 'caPem']) if (typeof materials[name] !== 'string' || materials[name].length > 65536
        || !/^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/.test(materials[name])) throw new Error();
    if (typeof materials.keyPem !== 'string' || materials.keyPem.length > 65536) throw new Error();
    const cert = new X509Certificate(materials.certPem), ca = new X509Certificate(materials.caPem), key = createPrivateKey(materials.keyPem);
    if (!ca.ca || !cert.checkIssued(ca) || !cert.verify(ca.publicKey) || !cert.checkPrivateKey(key)
        || !(isIP(hostname) ? cert.checkIP(hostname) : cert.checkHost(hostname))
        || !cert.checkHost(identityServerName)) throw new Error();
    return { certPem: cert.toString(), keyPem: key.export({ format: 'pem', type: 'pkcs8' }).toString(), caPem: ca.toString() };
  } catch { throw fail('INVALID_TLS', 'TLS 证书、私钥、直接签发 CA、公网主机名或 Identity 回源名称不匹配；首版只支持单张直接签发证书。'); }
}

function verifyRelease(profile, release) {
  if (!release || JSON.stringify(release).length > 6 * 1024 * 1024) throw fail('INVALID_RELEASE', '发布材料缺失或过大。');
  const expected = prepareDomesticRelease(profile, release.source);
  if (JSON.stringify(expected) !== JSON.stringify(release)) throw fail('INVALID_RELEASE', '发布材料已更改；必须重新生成后执行。');
  return expected;
}

/** Builds the exact fixed-script SSH request. Private content exists only in stdin. */
export function buildDomesticInstallInvocation(profile, release, { sshPath = 'ssh', platform = process.platform } = {}) {
  const prepared = verifyRelease(profile, release);
  const invocation = buildSshInvocation(profile, { sshPath, platform });
  return { ...invocation, input: remoteScript(prepared), timeoutMs: 20 * 60 * 1000, maxOutputBytes: 65536 };
}

/** Executes only after a local durable pending receipt is written. It never treats
 * transport loss as proof of rollback; inspect the remote receipt before retrying. */
export async function installDomesticRelease(profile, release, { signal, sshPath, run, sshPassword } = {}) {
  const prepared = verifyRelease(profile, release);
  if (!prepared.manifest.control) throw fail('PEER_CONTROLLER_REQUIRED', '真实 Domestic 发布必须配置专用 peer 控制公钥和撤权 watchdog。无控制器的材料仅供预览。');
  const directory = profile.internal.dataDir;
  await assertReceiptDirectory(directory, profile.deploymentId);
  const receiptPath = path.join(directory, 'domestic-install-receipt.json');
  const lockPath = path.join(directory, 'domestic-install.lock');
  let lock;
  try { lock = await open(lockPath, 'wx', 0o600); }
  catch { throw fail('INSTALL_LOCKED', '此 Internal 上已有 Domestic 发布或未处理的发布锁；请先核对回执。'); }
  const base = { schemaVersion: 1, deploymentId: prepared.deploymentId, releaseId: prepared.releaseId,
    remoteReceipt: `${prepared.root}/receipt.json`, h2iVerified: false };
  try {
    if (signal?.aborted) {
      const result = { ...base, status: 'not-started', stage: 'cancelled-before-ssh' };
      await persistReceipt(receiptPath, result); return result;
    }
    const executable = sshPath ?? (run || sshPassword ? 'ssh' : await findTool('ssh'));
    if (!executable) throw fail('SSH_UNAVAILABLE', '未找到 OpenSSH；尚未执行远程发布。');
    if (/[\x00-\x1f\x7f]/.test(executable) || !/^ssh(?:\.exe)?$/i.test(path.win32.basename(executable))) throw fail('INVALID_SSH', 'SSH 程序路径无效。');
    const invocation = buildDomesticInstallInvocation(profile, prepared, { sshPath: executable });
    await persistReceipt(receiptPath, { ...base, status: 'pending', stage: 'ssh-starting' });
    let result;
    try {
      const runner = run ?? (sshPassword ? invocation => import('./ssh-transport.mjs').then(module => module.runPasswordSsh(profile, invocation, sshPassword)) : runDomesticSsh);
      result = await runner({ ...invocation, signal });
    }
    catch { result = { error: 'runner-error' }; }
    const final = parseResult(base, result);
    try { await persistReceipt(receiptPath, final); }
    catch { throw fail('RECEIPT_WRITE_FAILED', '远程发布已尝试，但最终本机回执无法写入。状态未知；请核对远端 receipt.json，不能自动重试。'); }
    return final;
  } finally { await lock.close(); await unlink(lockPath); }
}

async function assertReceiptDirectory(directory, deploymentId) {
  let current = path.resolve(directory);
  while (true) {
    const info = await lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink()) throw fail('UNSAFE_RECEIPT_PATH', '回执目录或其父目录不是普通目录。');
    const parent = path.dirname(current); if (parent === current) break; current = parent;
  }
  const markerPath = path.join(directory, 'runtime-owner.json'), info = await lstat(markerPath);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || JSON.parse(await readFile(markerPath, 'utf8')).deploymentId !== deploymentId) {
    throw fail('UNOWNED_RECEIPT_PATH', '本机运行目录缺少匹配的部署归属标记。');
  }
}

async function persistReceipt(file, receipt) {
  try { const info = await lstat(file); if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw fail('UNSAFE_RECEIPT_PATH', '回执不是独立普通文件。'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temporary = `${file}.${randomUUID()}.tmp`;
  try { await writeFile(temporary, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600, flag: 'wx' }); await rename(temporary, file); }
  finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

function parseResult(base, result) {
  const matches = String(result?.stdout ?? '').split(/\r?\n/).filter(line => line.startsWith('QPJOY_DOMESTIC_V1|'));
  const prefix = `QPJOY_DOMESTIC_V1|${base.releaseId}|`;
  const fields = matches.length === 1 && matches[0].startsWith(prefix) ? matches[0].slice(prefix.length).split('|') : [];
  const state = fields[0], reason = /^[a-z0-9-]{1,64}$/.test(fields[1] ?? '') ? fields[1] : undefined;
  const code = result?.exitCode ?? result?.code;
  if (!result?.error && !result?.timedOut && !result?.expired && !result?.aborted && !result?.outputLimited) {
    if (code === 0 && fields.length === 1 && ['network-installed', 'network-installed-reused'].includes(state)) return { ...base, status: 'installed', stage: 'network-installed', ...(state === 'network-installed-reused' ? { reused: true } : {}) };
    if (code !== 0 && Number.isInteger(code) && fields.length <= 2 && ['preflight-blocked', 'rolled-back', 'rollback-failed'].includes(state)) {
      return { ...base, status: 'failed', stage: state, ...(reason ? { reason } : {}), packagesReverted: false, globalForwardingRestored: false,
        diagnostics: parseDiagnostics(base, result.stdout) };
    }
  }
  return { ...base, status: 'unknown', stage: 'remote-outcome-unknown',
    reason: result?.aborted ? 'cancelled' : result?.timedOut || result?.expired ? 'timeout' : result?.outputLimited ? 'output-limit' : 'ssh-or-receipt-failure',
    retryRequiresRemoteReceipt: true };
}

const diagnosticMessages = {
  WG_APPARMOR_CONFIG_DENIED: ['failed', 'AppArmor 拒绝 WireGuard 读取配置；请使用 /etc/wireguard 内的受控配置文件。'],
  WG_CONFIG_ACCESS_DENIED: ['failed', 'WireGuard 无法读取配置，请检查配置路径及系统访问策略。'],
  WG_SERVICE_FAILED: ['failed', '本部署的 WireGuard 服务启动失败。'],
  WG_KERNEL_UNAVAILABLE: ['failed', '服务器未提供可用的 WireGuard 内核网络设备。'],
  NETWORK_SERVICE_FAILED: ['failed', '本部署的路由与防火墙服务启动失败。'],
  PEER_SERVICE_FAILED: ['failed', '本部署的客户端授权同步服务启动失败。'],
  OPENVPN_SERVICE_FAILED: ['failed', '本部署的 OpenVPN 回源服务启动失败。'],
  NGINX_CONFIG_INVALID: ['failed', 'Nginx 配置检查未通过。'],
  NGINX_CONFIG_VALID: ['passed', 'Nginx 配置检查通过。'],
  SERVICE_PORT_IN_USE: ['failed', '服务报告监听端口已被占用。'],
  DOMESTIC_DIAGNOSTICS_UNAVAILABLE: ['warning', '未取得完整的服务器诊断；请保留本次任务和远端日志。'],
};
const diagnosticStages = new Set(['activation', 'nginx-configuration', 'openvpn-start', 'wireguard-start', 'network-start', 'peer-controller-start', 'nginx-start', 'service-verification']);
function parseDiagnostics(base, stdout) {
  const prefix = `QPJOY_DOMESTIC_DIAGNOSTICS_V1|${base.releaseId}|`;
  const lines = String(stdout ?? '').split(/\r?\n/).filter(line => line.startsWith(prefix));
  let stage = 'activation', codes = [];
  if (lines.length === 1 && lines[0].length < 2048) {
    const fields = lines[0].slice(prefix.length).split('|');
    if (fields.length === 2 && diagnosticStages.has(fields[0])) { stage = fields[0]; codes = [...new Set(fields[1].split(','))].filter(code => Object.hasOwn(diagnosticMessages, code)).slice(0, 16); }
  }
  if (!codes.length) codes = ['DOMESTIC_DIAGNOSTICS_UNAVAILABLE'];
  const code = codes.includes('WG_APPARMOR_CONFIG_DENIED') ? 'WG_APPARMOR_CONFIG_DENIED' : codes.find(item => diagnosticMessages[item][0] === 'failed') ?? codes[0];
  return { code, message: diagnosticMessages[code][1], stage, at: new Date().toISOString(),
    checks: codes.map(code => ({ code, status: diagnosticMessages[code][0], message: diagnosticMessages[code][1], stage })) };
}

/** Read-only, bounded classifications. Raw command output never crosses SSH or enters task records. */
function failureDiagnosticsScript(release) {
  const suffix = hash(release.deploymentId).slice(0, 10);
  const settings = { root: release.root, releaseId: release.releaseId, units: {
    WG: `wg-quick@${release.manifest.interface}.service`, NETWORK: release.unit,
    PEER: release.manifest.control?.unit ?? `qpjoy-${suffix}-peers.service`,
    ...(release.manifest.siteBackhaul ? { OPENVPN: release.manifest.siteBackhaul.unit } : {}),
  } };
  return `collect_failure_diagnostics() {
  /usr/bin/python3 -I -B - "$diagnostic_since" "$diagnostic_stage" <<'QPJOY_FAILURE_DIAGNOSTICS'
import json, subprocess, selectors, os, time, sys, re
EXPECTED = json.loads(${JSON.stringify(JSON.stringify(settings))})
def query(args):
    process = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    output = bytearray(); deadline = time.monotonic() + 5
    selector = selectors.DefaultSelector(); selector.register(process.stdout, selectors.EVENT_READ)
    try:
        while time.monotonic() < deadline and len(output) < 32768:
            if not selector.select(max(0, deadline-time.monotonic())): break
            chunk = os.read(process.stdout.fileno(), min(4096,32768-len(output)))
            if not chunk: return process.wait(timeout=1), output.decode('utf-8','replace')
            output.extend(chunk)
        return -1, output.decode('utf-8','replace')
    finally:
        selector.close()
        if process.poll() is None: process.kill()
        process.wait(timeout=1); process.stdout.close()
def collect():
    codes = []; journals = []
    since = '@' + str(int(sys.argv[1]))
    for role, unit in EXPECTED['units'].items():
        _, state = query(['/bin/systemctl','show',unit,'--property=ActiveState,Result','--no-pager'])
        if 'ActiveState=failed' in state or re.search(r'^Result=(exit-code|timeout|signal|core-dump|resources)$',state,re.M): codes.append(role+'_SERVICE_FAILED')
        _, journal = query(['/bin/journalctl','--unit='+unit,'--since='+since,'--lines=40','--no-pager','--output=cat'])
        journals.append(journal)
        if role == 'WG':
            if 'Permission denied' in journal and 'wireguard.conf' in journal: codes.append('WG_CONFIG_ACCESS_DENIED')
            if re.search(r'Unknown device type|Protocol not supported|Operation not supported',journal,re.I): codes.append('WG_KERNEL_UNAVAILABLE')
    _, kernel = query(['/bin/journalctl','--dmesg','--since='+since,'--lines=120','--no-pager','--output=cat'])
    if any('apparmor="DENIED"' in line and 'profile="wg-quick"' in line and EXPECTED['root']+'/' in line and 'wireguard.conf' in line for line in kernel.splitlines()): codes.append('WG_APPARMOR_CONFIG_DENIED')
    code, nginx = query(['/usr/sbin/nginx','-t'])
    codes.append('NGINX_CONFIG_VALID' if code == 0 else 'DOMESTIC_DIAGNOSTICS_UNAVAILABLE' if code == -1 else 'NGINX_CONFIG_INVALID')
    if any('Address already in use' in output for output in journals+[nginx]): codes.append('SERVICE_PORT_IN_USE')
    return codes
try: codes = collect()
except Exception: codes = ['DOMESTIC_DIAGNOSTICS_UNAVAILABLE']
print('QPJOY_DOMESTIC_DIAGNOSTICS_V1|'+EXPECTED['releaseId']+'|'+sys.argv[2]+'|'+','.join(dict.fromkeys(codes)))
QPJOY_FAILURE_DIAGNOSTICS
}`;
}

export function runDomesticSsh({ command, args, input, timeoutMs, maxOutputBytes, signal }) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve({ aborted: true });
    let child, stdout = '', bytes = 0, timedOut = false, outputLimited = false, error;
    try { child = spawn(command, args, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch { return resolve({ error: 'spawn-failed' }); }
    const abort = () => child.kill();
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    const collect = keep => chunk => {
      const remaining = Math.max(0, maxOutputBytes - bytes); if (keep) stdout += chunk.subarray(0, remaining).toString('utf8');
      bytes += chunk.length; if (bytes > maxOutputBytes) { outputLimited = true; child.kill(); }
    };
    child.stdout.on('data', collect(true)); child.stderr.on('data', collect(false));
    child.on('error', () => { error = 'spawn-failed'; }); child.stdin.on('error', () => {});
    child.on('close', exitCode => { clearTimeout(timer); signal?.removeEventListener('abort', abort); resolve({ exitCode, stdout, timedOut, outputLimited, error, aborted: signal?.aborted ?? false }); });
    child.stdin.end(input);
  });
}

// Only read operations are permitted here. Existing peer modules are loaded with
// a non-main name after their bytes were compared with this exact release.
function renderReuseCheck(release) {
  const m = release.manifest;
  const apply = release.files.find(file => file.name === 'network-apply.sh').content;
  const chains = {};
  for (const [, table, chain, rule] of apply.matchAll(/^\s*ipt -t (\w+) -A (\w+) (.+)$/gm)) (chains[`${table}:${chain}`] ??= []).push(rule);
  const hooks = [...apply.matchAll(/^ipt -t (\w+) -C (\w+) (-m comment --comment '[^']+' -j \w+) 2>\/dev\/null/gm)].map(([, table, chain, rule]) => ({ table, chain, rule }));
  const expected = { root: release.root, deploymentId: release.deploymentId, releaseId: release.releaseId, manifest: m, unit: release.unit,
    policy: JSON.parse(release.files.find(file => file.name === 'peer-policy.json')?.content ?? 'null'),
    servicesPolicy: JSON.parse(release.files.find(file => file.name === 'services-policy.json')?.content ?? 'null'), chains, hooks,
    internalAddress: release.source.network.internal.wireguard.match(/^Address = (.+)\/32$/m)?.[1] };
  return `import base64, json, pathlib, pwd, runpy, shlex, socket, ssl, subprocess, sys
EXPECTED = json.loads(base64.b64decode('${Buffer.from(JSON.stringify(expected)).toString('base64')}'))

def command(args):
    result = subprocess.run(args, check=True, capture_output=True, text=True, timeout=5)
    if len(result.stdout) > 1048576: raise ValueError('oversized-state')
    return result.stdout.strip()

def normalized(rule):
    parts = shlex.split(rule) if isinstance(rule, str) else list(rule)
    result = {}; modules = []
    while parts:
        key = parts.pop(0)
        if not parts or key not in ['-s', '-d', '-i', '-o', '-p', '-j', '-m', '--dport', '--sport', '--comment', '--ctstate', '--to-destination']: raise ValueError('unknown-firewall-rule')
        value = parts.pop(0)
        if key == '-m': modules.append(value); continue
        if key in result: raise ValueError('duplicate-firewall-option')
        if key in ['-s', '-d'] and value.endswith('/32'): value = value[:-3]
        if key == '--ctstate': value = ','.join(sorted(value.split(',')))
        result[key] = value
    result['-m'] = sorted(item for item in modules if item not in ['tcp', 'udp'])
    return result

def rules(table, chain):
    result = command(['/usr/sbin/iptables', '-w', '5', '-t', table, '-S', chain])
    return [shlex.split(line)[2:] for line in result.splitlines() if line.startswith('-A ' + chain + ' ')]

def verify():
    e = EXPECTED; m = e['manifest']; root = pathlib.Path(e['root']); current = root / 'current'
    peer = runpy.run_path(str(current / ('peer-sync-base.py' if e['servicesPolicy'] else 'peer-sync.py')), run_name='qpjoy_reuse_peer')
    auth = runpy.run_path(str(current / 'peer-authorize.py'), run_name='qpjoy_reuse_auth')
    policy = json.loads(peer['read_owned'](current / 'peer-policy.json'))
    if policy != e['policy']: raise ValueError('changed-policy')
    peer['wireguard_directory'](policy)
    try: receipt = json.loads(peer['read_owned'](root / 'receipt.json'))
    except FileNotFoundError: receipt = None
    if receipt is not None:
        if receipt.get('schemaVersion') != 1 or receipt.get('deploymentId') != e['deploymentId'] or receipt.get('releaseId') != e['releaseId']: raise ValueError('foreign-receipt')
        if receipt.get('stage') not in ['network-installed', 'preflight-blocked', 'rolled-back', 'rollback-failed']: raise ValueError('unknown-receipt')
    account = pwd.getpwnam(policy['sshUser']); home = pathlib.Path(account.pw_dir)
    auth['safe_directory'](home / '.ssh', account.pw_uid)
    content, _ = auth['read_keys'](home / '.ssh' / 'authorized_keys', account.pw_uid)
    lines = content.splitlines(); wanted = policy['authorizedLine'].encode('ascii')
    blob = policy['publicKey'].split(' ')[1].encode('ascii'); marker = policy['authorizedMarker'].encode('ascii')
    if lines.count(wanted) != 1 or any((blob in line or marker in line) and line != wanted for line in lines): raise ValueError('changed-control-key')
    auth['check_sshd'](policy, sys.argv[1], home)
    units = {e['unit']: str(current / 'network.service'), policy['watchdogUnit']: str(current / 'peer-watchdog.service')}
    if m.get('siteBackhaul'): units[m['siteBackhaul']['unit']] = str(current / 'openvpn.service')
    if m.get('publicCertificate'): units[m['publicCertificate']['unit']+'.timer'] = str(current / 'certificate-renew.timer')
    for unit, target in units.items():
        fragment = command(['/usr/bin/systemctl', 'show', '-p', 'FragmentPath', '--value', unit])
        link = '/etc/systemd/system/' + unit
        allowed = [link, target, str(root / 'releases' / e['releaseId'] / pathlib.Path(target).name)]
        if fragment not in allowed or command(['/usr/bin/readlink', link]) != target: raise ValueError('foreign-unit')
    all_units = list(units) + ['wg-quick@' + m['interface'] + '.service', 'nginx.service']
    inactive = False
    for unit in all_units:
        if command(['/usr/bin/systemctl', 'show', '-p', 'DropInPaths', '--value', unit]): raise ValueError('unit-override')
        active = command(['/usr/bin/systemctl', 'show', '-p', 'ActiveState', '--value', unit])
        enabled = command(['/usr/bin/systemctl', 'show', '-p', 'UnitFileState', '--value', unit])
        if active not in ['active', 'inactive', 'failed'] or enabled not in ['enabled', 'disabled']: raise ValueError('unknown-unit-state')
        inactive = inactive or active != 'active' or enabled != 'enabled'
    if command(['/usr/sbin/sysctl', '-n', 'net.ipv4.ip_forward']) != '1': raise ValueError('forwarding-disabled')
    peer['gate_owner'](policy); peer['verify_gate'](policy)
    services_config = None
    if e['servicesPolicy']:
        services = runpy.run_path(str(current / 'services-sync.py'), run_name='qpjoy_reuse_services')
        services_policy = services['policy']()
        if services_policy != e['servicesPolicy']: raise ValueError('changed-services-policy')
        state = services['accept']({'schemaVersion': 1, 'kind': 'services.status', 'deploymentId': e['deploymentId'], 'profileHash': policy['profileHash'], 'requestId': 'installer-reuse'})
        if state.get('status') != 'status' or state.get('capability') != 'services-v1' or state.get('serviceAccess') != 'published-services' or state.get('rendererVersion') != 3: raise ValueError('unconfirmed-services-state')
        if state['revision']:
            services_config = services['render'](services_policy, state['services'], state['generation'])
            if inactive: raise ValueError('published-services-require-explicit-recovery')
    def baseline_rows(table, chain):
        actual = rules(table, chain)
        if e['servicesPolicy'] and table == 'filter' and chain == policy['forwardChain']:
            guard = services['access_jump'](services_policy)
            if actual.count(guard) != 1: raise ValueError('changed-service-access-guard')
            actual.remove(guard)
        if services_config:
            for hook in services_config['firewall']['hooks']:
                if hook['table'] == table and hook['base'] == chain:
                    owned = ['-m', 'comment', '--comment', 'qpjoy-services-hook', '-j', hook['chain']]
                    # accept(status) already verified exact position, singular hook and every owned rule.
                    if actual.count(owned) != 1: raise ValueError('changed-service-hook')
                    actual.remove(owned)
        return actual
    for key, expected in e['chains'].items():
        table, chain = key.split(':')
        if [normalized(row) for row in baseline_rows(table, chain)] != [normalized(row) for row in expected]: raise ValueError('changed-firewall')
    for hook in e['hooks']:
        actual = baseline_rows(hook['table'], hook['chain'])
        expected = normalized(hook['rule'])
        if not any(normalized(row) == expected for row in actual[:2 if hook['chain'] == 'FORWARD' else 1]): raise ValueError('changed-firewall-hook')
    # Repair is allowed only while the stopped service's ownership and existing
    # rules still match. Missing or altered rules require explicit investigation.
    if inactive: return 10
    iface = m['interface']
    if command(['/usr/bin/wg', 'show', iface, 'public-key']) != m['domesticPublicKey']: raise ValueError('changed-wireguard-key')
    if command(['/usr/bin/wg', 'show', iface, 'listen-port']) != str(m['wireguardPort']): raise ValueError('changed-wireguard-port')
    if m.get('siteBackhaul'):
        site = m['siteBackhaul']; address_interface = site['interface']
        if command(['/usr/sbin/ip', '-4', '-o', 'address', 'show', 'dev', iface]): raise ValueError('unexpected-wireguard-address')
        route = command(['/usr/sbin/ip', '-4', 'route', 'get', site['internalAddress']])
        if ' dev ' + site['interface'] + ' ' not in route + ' ': raise ValueError('changed-backhaul-route')
        pid = command(['/usr/bin/systemctl', 'show', '-p', 'MainPID', '--value', site['unit']])
        if not pid.isdecimal() or int(pid) < 2: raise ValueError('unknown-openvpn-pid')
        listener = command(['/usr/bin/ss', '-H', '-ln' + ('t' if site['transport'] == 'tcp' else 'u') + 'p', 'sport = :' + str(site['port'])])
        if not listener or any('"openvpn",pid=' + pid + ',' not in line for line in listener.splitlines()): raise ValueError('missing-openvpn-listener')
    else:
        address_interface = iface
        allowed = command(['/usr/bin/wg', 'show', iface, 'allowed-ips']).splitlines()
        if [m['internalPublicKey'], e['internalAddress'] + '/32'] not in [row.split() for row in allowed]: raise ValueError('changed-internal-peer')
    addresses = command(['/usr/sbin/ip', '-4', '-o', 'address', 'show', 'dev', address_interface])
    if ' ' + m['domesticAddress'] + '/' not in addresses: raise ValueError('missing-domestic-address')
    route = command(['/usr/sbin/ip', '-4', 'route', 'show', 'exact', m['clientSubnet']])
    if not (route + ' ').startswith(m['clientSubnet'] + ' dev ' + iface + ' '): raise ValueError('changed-client-route')
    command(['/usr/sbin/nginx', '-t'])
    config = command(['/usr/sbin/nginx', '-T'])
    vhost = '/etc/nginx/conf.d/qpjoy-' + e['root'].split('/')[-1] + '.conf'
    if '# configuration file ' + vhost + ':' not in config and '# configuration file ' + str(current / 'nginx.conf') + ':' not in config: raise ValueError('missing-nginx-include')
    context = ssl.create_default_context() if m.get('publicCertificate') else ssl.create_default_context(cadata=peer['read_owned'](current / 'ca.crt'))
    with socket.create_connection(('127.0.0.1', m['publicPort']), timeout=5) as connection:
        with context.wrap_socket(connection, server_hostname=m['hostname']) as tls:
            certificate = pathlib.Path(m['publicCertificate']['certificateFile']).resolve() if m.get('publicCertificate') else current / 'server.crt'
            # Public fullchain begins with the leaf and is validated against system roots above.
            expected_cert = ssl.PEM_cert_to_DER_cert(peer['read_owned'](certificate).split('-----END CERTIFICATE-----')[0]+'-----END CERTIFICATE-----')
            if tls.getpeercert(binary_form=True) != expected_cert: raise ValueError('stale-nginx-certificate')
    return 0

try: status = verify()
except Exception: status = 2
sys.exit(status)`;
}

function remoteScript(release) {
  const { root, releaseId, manifest: m, unit } = release;
  const site = m.siteBackhaul;
  const certificate = m.publicCertificate ? domesticCertificatePlan({ deploymentId: release.deploymentId, access: { publicBaseUrl: `https://${m.hostname}${m.publicPort === 443 ? '' : `:${m.publicPort}`}`, tls: { mode: 'letsencrypt', email: m.publicCertificate.email } } }) : null;
  const uploads = [...release.files, { name: 'manifest.json', content: release.manifestText, mode: '0600', sha256: hash(release.manifestText) }];
  const sums = uploads.map(file => `${file.sha256}  ${file.name}`).join('\n') + '\n';
  const uploadText = [...uploads, { name: 'SHA256SUMS', content: sums, mode: '0600', sha256: hash(sums) }].map(file => `base64 -d > "$stage/${file.name}" <<'QPJOY_DATA'\n${Buffer.from(file.content).toString('base64')}\nQPJOY_DATA\nchmod ${file.mode} "$stage/${file.name}"\nprintf '%s  %s\\n' '${file.sha256}' "$stage/${file.name}" | sha256sum -c - >/dev/null`).join('\n');
  const bootstrap = `set -eu\numask 077\nssh_connection=$(printenv SSH_CONNECTION || true)\nrun_root() { if [ "$(id -u)" = 0 ]; then sh -s -- "$ssh_connection"; elif sudo -n true; then sudo -n sh -s -- "$ssh_connection"; else printf 'QPJOY_DOMESTIC_V1|${releaseId}|preflight-blocked|sudo-n-required\\n'; return 2; fi; }\nrun_root <<'QPJOY_ROOT_SCRIPT'\n`;
  return bootstrap + `set -eu
umask 077
PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
export PATH LC_ALL
root='${root}'
release='${releaseId}'
deployment='${release.deploymentId}'
iface='${m.interface}'
unit='${unit}'
wgunit='wg-quick@${m.interface}.service'
${site ? `siteunit='${site.unit}'\nsiteiface='${site.interface}'\nsiteunitfile='/etc/systemd/system/${site.unit}'\nsite_was_active=0\nsite_was_enabled=0` : ''}
vhost='/etc/nginx/conf.d/qpjoy-${hash(release.deploymentId).slice(0, 10)}.conf'
${certificate ? `acme_vhost='/etc/nginx/conf.d/qpjoy-${hash(release.deploymentId).slice(0, 10)}-acme-bootstrap.conf'
acme_temporary=0
acme_firewall=0
acme_started_nginx=0
cert_timer='${certificate.unit}.timer'
cert_service='${certificate.unit}.service'
cert_timer_file='/etc/systemd/system/${certificate.unit}.timer'
cert_service_file='/etc/systemd/system/${certificate.unit}.service'
cert_timer_was_active=0
cert_timer_was_enabled=0` : ''}
wgfile='/etc/wireguard/${m.interface}.conf'
unitfile='/etc/systemd/system/${unit}'
control=${m.control ? 1 : 0}
controlunit='${m.control?.unit ?? `qpjoy-${hash(release.deploymentId).slice(0, 10)}-peers.service`}'
controlunitfile="/etc/systemd/system/$controlunit"
sudoersfile='/etc/sudoers.d/qpjoy-${hash(release.deploymentId).slice(0, 10)}-peers'
ssh_connection="$1"
stage=''
attempt=''
old=''
changed=0
nginx_was_active=0
nginx_was_enabled=0
wg_was_active=0
wg_was_enabled=0
fw_was_active=0
fw_was_enabled=0
control_was_active=0
control_was_enabled=0
control_authorization_attempted=0
packages_attempted=0
new_links=''
wg_previous_kind=absent
wg_backup=''
wg_temporary=''
wg_changed=0
diagnostic_since=$(date +%s)
diagnostic_stage=activation
phase=preflight
outcome=preflight-blocked
reason=host-preflight
early_failure() { status=$?; trap - 0 HUP INT TERM; if [ "$status" != 0 ]; then printf 'QPJOY_DOMESTIC_V1|%s|preflight-blocked|%s\\n' "$release" "$reason"; fi; exit "$status"; }
trap early_failure 0
receipt() {
  state="$1"
  printf '{"schemaVersion":1,"deploymentId":"%s","releaseId":"%s","stage":"%s","h2iVerified":false,"packagesReverted":false,"globalForwardingRestored":false}\\n' "$deployment" "$release" "$state" > "$root/receipt.tmp"
  chmod 600 "$root/receipt.tmp"
  mv -f "$root/receipt.tmp" "$root/receipt.json"
  if [ "$state" = network-installed ]; then printf 'QPJOY_DOMESTIC_V1|%s|%s\\n' "$release" "$state\${2:+-$2}"; else printf 'QPJOY_DOMESTIC_V1|%s|%s|%s\\n' "$release" "$state" "$reason"; fi
}
safe_dir() {
  [ -d "$1" ] && [ ! -L "$1" ] && [ "$(stat -c %u "$1")" = 0 ] || return 1
  [ $(( $(stat -c %a "$1") % 10 & 2 )) = 0 ] && [ $(( $(stat -c %a "$1") / 10 % 10 & 2 )) = 0 ]
}
safe_file() { [ -f "$1" ] && [ ! -L "$1" ] && [ "$(stat -c %u:%h "$1")" = '0:1' ]; }
same_link() { [ -L "$1" ] && [ "$(readlink "$1")" = "$2" ]; }
check_link() { if [ -e "$1" ] || [ -L "$1" ]; then [ -n "$old" ] && same_link "$1" "$2"; fi; }
publish_link() { if [ ! -L "$1" ]; then ln -s "$2" "$1"; new_links="$new_links $1"; fi; }
restore_enabled() { if [ "$2" = 1 ]; then systemctl enable "$1" >/dev/null 2>&1; else systemctl disable "$1" >/dev/null 2>&1; fi; }
${certificate ? `remove_acme_bootstrap() {
  if [ "$acme_firewall" = 1 ]; then iptables -w 5 -D INPUT -p tcp --dport 80 -m comment --comment "qpjoy-acme:$deployment" -j ACCEPT || return 1; acme_firewall=0; fi
  if [ "$acme_temporary" = 1 ]; then
    same_link "$acme_vhost" "$stage/acme-bootstrap.conf" || return 1
    rm -f "$acme_vhost" || return 1
    acme_temporary=0
    nginx -t && systemctl reload nginx.service || return 1
  fi
}` : ''}
${wireGuardPublicationScript}
${failureDiagnosticsScript(release)}
cleanup() {
  status=$?
  trap - 0 HUP INT TERM
  set +e
  if [ "$status" != 0 ]; then
    if [ "$phase" = activation ]; then collect_failure_diagnostics || true; fi
    ok=1
    ${certificate ? 'remove_acme_bootstrap || ok=0' : ':'}
    if [ "$changed" = 1 ]; then
      ${certificate ? 'systemctl stop "$cert_timer" >/dev/null 2>&1 || ok=0\n      systemctl disable "$cert_timer" >/dev/null 2>&1 || ok=0' : ':'}
      if [ "$control" = 1 ]; then
        systemctl stop "$controlunit" >/dev/null 2>&1
        systemctl disable "$controlunit" >/dev/null 2>&1
        if [ "$control_authorization_attempted" = 1 ]; then /usr/bin/python3 -I -B "$root/current/peer-authorize.py" rollback "$attempt" >/dev/null 2>&1 || ok=0; fi
      fi
      systemctl stop "$unit" >/dev/null 2>&1
      /bin/sh "$root/current/network-stop.sh" >/dev/null 2>&1 || ok=0
      systemctl stop "$wgunit" >/dev/null 2>&1 || ok=0
      ${site ? 'systemctl stop "$siteunit" >/dev/null 2>&1 || ok=0\n      systemctl disable "$siteunit" >/dev/null 2>&1' : ':'}
      if [ "$control" = 1 ] && [ -f "$root/current/peer-gate-remove.sh" ]; then /bin/sh "$root/current/peer-gate-remove.sh" >/dev/null 2>&1 || ok=0; fi
      if [ -n "$old" ]; then ln -s "$old" "$root/.restore-$release" && mv -Tf "$root/.restore-$release" "$root/current" || ok=0; else rm -f "$root/current" || ok=0; fi
      restore_wg_config || ok=0
      systemctl disable "$unit" >/dev/null 2>&1
      for link in $new_links; do case "$link" in "$vhost"|"$wgfile"|"$unitfile"|"$controlunitfile"|"$sudoersfile"${site ? '|"$siteunitfile"' : ''}${certificate ? '|"$cert_timer_file"|"$cert_service_file"' : ''}) rm -f "$link" || ok=0;; *) ok=0;; esac; done
      if [ -n "$old" ]; then
        publish_link "$unitfile" "$root/current/network.service" || ok=0
        if [ -f "$old/peer-watchdog.service" ]; then publish_link "$controlunitfile" "$root/current/peer-watchdog.service" || ok=0; fi
        ${site ? 'publish_link "$siteunitfile" "$root/current/openvpn.service" || ok=0' : ':'}
      fi
      systemctl daemon-reload >/dev/null 2>&1 || ok=0
      ${certificate ? 'if [ "$cert_timer_was_active" = 1 ]; then systemctl start "$cert_timer" >/dev/null 2>&1 || ok=0; fi\n      if [ -n "$old" ] && [ -f "$old/certificate-renew.timer" ]; then restore_enabled "$cert_timer" "$cert_timer_was_enabled" || ok=0; fi' : ':'}
      if [ "$wg_was_active" = 1 ]; then systemctl start "$wgunit" >/dev/null 2>&1 || ok=0; fi
      ${site ? 'if [ "$site_was_active" = 1 ]; then systemctl start "$siteunit" >/dev/null 2>&1 || ok=0; fi' : ':'}
      if [ "$fw_was_active" = 1 ]; then systemctl start "$unit" >/dev/null 2>&1 || ok=0; fi
      if [ "$control_was_active" = 1 ]; then systemctl start "$controlunit" >/dev/null 2>&1 || ok=0; fi
      restore_enabled "$wgunit" "$wg_was_enabled" || ok=0
      if [ -n "$old" ]; then
        restore_enabled "$unit" "$fw_was_enabled" || ok=0
        publish_link "$unitfile" "$root/current/network.service" || ok=0
        if [ -f "$old/peer-watchdog.service" ]; then restore_enabled "$controlunit" "$control_was_enabled" || ok=0; publish_link "$controlunitfile" "$root/current/peer-watchdog.service" || ok=0; fi
        ${site ? 'restore_enabled "$siteunit" "$site_was_enabled" || ok=0\n        publish_link "$siteunitfile" "$root/current/openvpn.service" || ok=0' : ':'}
      fi
      if [ "$nginx_was_active" = 1 ]; then nginx -t >/dev/null 2>&1 && systemctl reload nginx.service >/dev/null 2>&1 || ok=0; else systemctl stop nginx.service >/dev/null 2>&1 || ok=0; fi
      restore_enabled nginx.service "$nginx_was_enabled" || ok=0
      if [ "$ok" = 1 ]; then outcome=rolled-back; else outcome=rollback-failed; fi
    elif [ "$nginx_was_active" = 0 ] && { [ "$packages_attempted" = 1 ]${certificate ? ' || [ "$acme_started_nginx" = 1 ]' : ''}; }; then
      if command -v nginx >/dev/null 2>&1; then systemctl stop nginx.service >/dev/null 2>&1 || ok=0; restore_enabled nginx.service "$nginx_was_enabled" || ok=0; fi
      if [ "$ok" != 1 ]; then outcome=rollback-failed; fi
    fi
    if [ "$wg_changed" = 1 ]; then restore_wg_config || { ok=0; outcome=rollback-failed; }; fi
    if [ -n "$old" ] && [ "$changed" = 0 ]; then
      # A rejected preflight must not replace the receipt of the running release.
      printf 'QPJOY_DOMESTIC_V1|%s|%s|%s\\n' "$release" "$outcome" "$reason"
    else
      receipt "$outcome" || true
    fi
  fi
  cleanup_wg_temporary
  if [ "$wg_changed" = 0 ] || [ "$status" = 0 ]; then cleanup_wg_backup; fi
  case "$stage" in "$root"/.upload.*) rm -rf -- "$stage";; esac
  exit "$status"
}
[ "$(uname -s)" = Linux ] && [ "$(id -u)" = 0 ] || exit 2
[ -d /run/systemd/system ] && command -v systemctl >/dev/null || exit 2
[ -f /etc/os-release ] && [ ! -L /etc/os-release ] || [ -f /usr/lib/os-release ]
osfile=/etc/os-release
[ -f "$osfile" ] || osfile=/usr/lib/os-release
osid=$(sed -n 's/^ID=//p' "$osfile" | tr -d '"')
case "$osid" in debian|ubuntu) ;; *) reason=unsupported-os-debian-ubuntu-required; exit 2;; esac
for tool in apt-get base64 sha256sum stat flock mktemp awk sed grep ip ss; do command -v "$tool" >/dev/null; done
safe_dir /opt
if [ ! -e /opt/qpjoy-launcher ]; then mkdir -m 755 /opt/qpjoy-launcher; fi
safe_dir /opt/qpjoy-launcher
if [ ! -e "$root" ]; then mkdir -m 700 "$root"; printf 'QPJOY_DEPLOYMENT_V1:%s\\n' "$deployment" > "$root/owner"; fi
safe_dir "$root" && safe_file "$root/owner" && [ "$(cat "$root/owner")" = "QPJOY_DEPLOYMENT_V1:$deployment" ] || exit 2
for name in deploy.lock receipt.json receipt.tmp; do if [ -e "$root/$name" ] || [ -L "$root/$name" ]; then safe_file "$root/$name"; fi; done
exec 9>"$root/deploy.lock"
flock -n 9
trap cleanup 0
trap 'exit 130' HUP INT TERM
if [ -e "$root/releases" ] || [ -L "$root/releases" ]; then safe_dir "$root/releases"; fi
if [ -e "$root/current" ] || [ -L "$root/current" ]; then
  [ -L "$root/current" ]
  old=$(readlink "$root/current")
  case "$old" in "$root"/releases/*) ;; *) exit 2;; esac
  oldid=$(basename "$old")
  [ "$(printf '%s' "$oldid" | tr -cd 'a-f0-9')" = "$oldid" ] && [ "$(printf '%s' "$oldid" | wc -c)" = 64 ] || exit 2
  safe_dir "$old" && safe_file "$old/manifest.json" && safe_file "$old/SHA256SUMS" || exit 2
  [ "$(sha256sum "$old/manifest.json" | cut -d ' ' -f 1)" = "$oldid" ]
  (cd "$old" && sha256sum -c SHA256SUMS >/dev/null)
  # A protocol migration needs a separate explicit removal, never an implicit re-install.
  if [ ${site ? 1 : 0} = 1 ]; then [ -f "$old/openvpn.service" ] || { reason=backhaul-protocol-change-requires-removal; exit 2; }; else [ ! -f "$old/openvpn.service" ] || { reason=backhaul-protocol-change-requires-removal; exit 2; }; fi
fi
if [ -e "$root/services" ] || [ -L "$root/services" ]; then
  reason=foreign-or-unconfirmed-services-state
  safe_dir "$root/services" && safe_file "$root/services/owner" && [ "$(cat "$root/services/owner")" = "QPJOY_SERVICES_V1:$deployment" ] || exit 2
  [ ! -e "$root/services/pending.json" ] && [ ! -L "$root/services/pending.json" ] || exit 2
  if [ -e "$root/services/state.json" ] || [ -L "$root/services/state.json" ]; then
    safe_file "$root/services/state.json" || exit 2
    # Port changes use the constrained controller. A full replacement may stop
    # the tunnel and existing business traffic; never do that implicitly.
    [ "$old" = "$root/releases/$release" ] || { reason=published-services-require-controller-upgrade; exit 2; }
  fi
fi
check_link "$vhost" "$root/current/nginx.conf"
${certificate ? `check_link "$cert_timer_file" "$root/current/certificate-renew.timer"
check_link "$cert_service_file" "$root/current/certificate-renew.service"
for cert_unit in "$cert_timer" "$cert_service"; do
  fragment=$(systemctl show -p FragmentPath --value "$cert_unit" 2>/dev/null || true)
  [ -z "$fragment" ] || { [ -n "$old" ] && [ "$fragment" = "/etc/systemd/system/$cert_unit" ]; } || exit 2
  [ -z "$(systemctl show -p DropInPaths --value "$cert_unit" 2>/dev/null || true)" ] || exit 2
done
systemctl is-active --quiet "$cert_timer" && cert_timer_was_active=1 || true
systemctl is-enabled --quiet "$cert_timer" 2>/dev/null && cert_timer_was_enabled=1 || true` : ''}
check_wg_config
check_link "$unitfile" "$root/current/network.service"
${site ? `check_link "$siteunitfile" "$root/current/openvpn.service"
fragment=$(systemctl show -p FragmentPath --value "$siteunit" 2>/dev/null || true)
[ -z "$fragment" ] || { [ -n "$old" ] && [ "$fragment" = "$siteunitfile" ]; } || { reason=foreign-openvpn-service; exit 2; }
if ip link show dev "$siteiface" >/dev/null 2>&1; then [ -n "$old" ] && same_link "$siteunitfile" "$root/current/openvpn.service" || { reason=foreign-openvpn-interface; exit 2; }; fi
site_route=$(ip -4 route show exact '${site.subnet}')
if [ -n "$site_route" ]; then [ -n "$old" ] && ! printf '%s\\n' "$site_route" | grep -v -E '^${site.subnet.replaceAll('.', '[.]')} dev ${site.interface}( |$)' >/dev/null || { reason=foreign-openvpn-site-route; exit 2; }; fi
ip -4 -o address show | awk -v address='${m.domesticAddress}' -v owned="$siteiface" '{ split($4, a, "/"); if(a[1]==address && $2!=owned) exit 1 }' || { reason=foreign-openvpn-site-address; exit 2; }
if [ -n "$old" ]; then safe_dir "$old/openvpn-ccd"; ${release.files.filter(file => file.name.startsWith('openvpn')).map(file => `safe_file "$old/${file.name}"`).join('; ')}; fi` : ''}
if [ "$control" = 1 ]; then
  check_link "$controlunitfile" "$root/current/peer-watchdog.service"
  ${m.control?.sshUser !== 'root' ? 'check_link "$sudoersfile" "$root/current/peer-sudoers.conf"' : ':'}
else
  if [ -n "$old" ] && [ -f "$old/peer-policy.json" ]; then reason=peer-controller-removal-requires-explicit-action; exit 2; fi
fi
if ip link show dev "$iface" >/dev/null 2>&1; then [ -n "$old" ] && check_wg_config && [ "$wg_previous_kind" != absent ] || exit 2; fi
existing_route=$(ip -4 route show exact '${m.clientSubnet}')
if [ -n "$existing_route" ]; then [ -n "$old" ] && printf '%s\\n' "$existing_route" | grep -Eq '^${m.clientSubnet.replaceAll('.', '[.]')} dev ${m.interface}( |$)' || exit 2; fi
systemctl is-active --quiet nginx.service && nginx_was_active=1 || true
systemctl is-enabled --quiet nginx.service 2>/dev/null && nginx_was_enabled=1 || true
systemctl is-active --quiet "$wgunit" && wg_was_active=1 || true
systemctl is-enabled --quiet "$wgunit" 2>/dev/null && wg_was_enabled=1 || true
systemctl is-active --quiet "$unit" && fw_was_active=1 || true
systemctl is-enabled --quiet "$unit" 2>/dev/null && fw_was_enabled=1 || true
systemctl is-active --quiet "$controlunit" && control_was_active=1 || true
systemctl is-enabled --quiet "$controlunit" 2>/dev/null && control_was_enabled=1 || true
${site ? `systemctl is-active --quiet "$siteunit" && site_was_active=1 || true
systemctl is-enabled --quiet "$siteunit" 2>/dev/null && site_was_enabled=1 || true
if ip link show dev "$siteiface" >/dev/null 2>&1 && [ "$site_was_active" != 1 ]; then reason=openvpn-interface-not-owned-by-active-service; exit 2; fi` : ''}
if ip link show dev "$iface" >/dev/null 2>&1 && [ "$wg_was_active" != 1 ]; then reason=interface-not-owned-by-active-service; exit 2; fi
for service in nginx.service "$wgunit" "$unit" "$controlunit"${site ? ' "$siteunit"' : ''}; do case "$(systemctl is-enabled "$service" 2>/dev/null || true)" in masked|masked-runtime) exit 2;; esac; done
stage=$(mktemp -d "$root/.upload.XXXXXXXX")
attempt=$(basename "$stage")
${site ? 'mkdir -m 700 "$stage/openvpn-ccd"' : ''}
${uploadText}
check_ports() {
  ss -H -lntp 'sport = :${m.publicPort}' > "$stage/tcp-listeners"
  if [ -s "$stage/tcp-listeners" ]; then [ -n "$old" ] && [ "$nginx_was_active" = 1 ] && ! grep -v '"nginx"' "$stage/tcp-listeners" >/dev/null || return 1; fi
  ss -H -lnup 'sport = :${m.wireguardPort}' > "$stage/udp-listeners"
  if [ -s "$stage/udp-listeners" ]; then
    [ -n "$old" ] && [ "$wg_was_active" = 1 ] && [ "$(wg show "$iface" listen-port)" = '${m.wireguardPort}' ] || return 1
    ! grep 'users:' "$stage/udp-listeners" >/dev/null || return 1
    wg show all listen-port | awk -v owned="$iface" -v port='${m.wireguardPort}' '$2==port && $1!=owned { exit 1 }' || return 1
  fi
${site ? `  ss -H -ln${site.transport === 'tcp' ? 't' : 'u'}p 'sport = :${site.port}' > "$stage/openvpn-listeners"
  if [ -s "$stage/openvpn-listeners" ]; then
    [ -n "$old" ] && [ "$site_was_active" = 1 ] || return 1
    sitepid=$(systemctl show -p MainPID --value "$siteunit")
    case "$sitepid" in ''|0|1|*[!0-9]*) return 1;; esac
    ! grep -v -F "\\\"openvpn\\\",pid=$sitepid," "$stage/openvpn-listeners" >/dev/null || return 1
    ! grep -o 'pid=[0-9]*' "$stage/openvpn-listeners" | grep -v -x "pid=$sitepid" >/dev/null || return 1
  fi` : ''}
  if command -v nginx >/dev/null 2>&1; then
    nginx -T > "$stage/nginx-before" 2>&1
    awk -v own="$vhost" -v ownreal="$root/current/nginx.conf" -v port='${m.publicPort}' '
      /^# configuration file / { file=$0; sub(/^# configuration file /,"",file); sub(/:$/,"",file); text=""; next }
      file==own || file==ownreal { next }
      /^[[:space:]]*#/ { next }
      { line=$0; sub(/#.*/,"",line); text=text " " line; while(index(text,";")) { i=index(text,";"); item=substr(text,1,i-1); text=substr(text,i+1); gsub(/[{}]/," ",item); n=split(item,a,/[[:space:]]+/); for(j=1;j<=n;j++) if(a[j]=="listen") { value=a[j+1]; sub(/^.*:/,"",value); if(value !~ /^[0-9]+$/ || value==port) exit 1 } } }
    ' "$stage/nginx-before"
  else
    # A new nginx package installs a default port-80 site: refuse an occupied 80.
    [ -z "$(ss -H -lnt 'sport = :80')" ]
    if [ -d /etc/nginx ]; then [ -z "$(find /etc/nginx -type f -name '*.conf' -print -quit)" ]; fi
  fi
}
reason=port-or-nginx-configuration-conflict
check_ports
# A matching release is not an instruction to stop a live deployment. The
# read-only verifier also handles a crash after activation but before receipt.
if [ "$old" = "$root/releases/$release" ]; then
  reason=existing-release-state-conflict
  ${uploads.map(file => `safe_file "$old/${file.name}"\n  cmp "$stage/${file.name}" "$old/${file.name}" >/dev/null`).join('\n  ')}
  same_link "$vhost" "$root/current/nginx.conf"
  check_wg_config
  same_link "$unitfile" "$root/current/network.service"
  ${site ? 'same_link "$siteunitfile" "$root/current/openvpn.service"' : ':'}
  if [ "$control" = 1 ]; then
    same_link "$controlunitfile" "$root/current/peer-watchdog.service"
    ${m.control?.sshUser !== 'root' ? 'same_link "$sudoersfile" "$root/current/peer-sudoers.conf"' : ':'}
    reuse_status=0
    /usr/bin/python3 -I -B - "$ssh_connection" <<'QPJOY_REUSE_CHECK' || reuse_status=$?
${renderReuseCheck(release)}
QPJOY_REUSE_CHECK
    case "$reuse_status" in
      0) if [ "$wg_previous_kind" = link ]; then backup_wg_config; publish_wg_config; fi; receipt network-installed reused; exit 0;;
      10) : ;; # Verified ownership, but a known stopped unit needs repair.
      *) exit 2;;
    esac
  fi
fi
phase=packages
reason=package-installation-failed
missing=''
for package in nginx wireguard-tools iptables iproute2 openssl ca-certificates ${m.control ? 'python3 sudo ipset' : ''}${site ? ' openvpn' : ''}${certificate ? ' certbot python3' : ''}; do dpkg-query -W -f='\${Status}' "$package" 2>/dev/null | grep -q '^install ok installed$' || missing="$missing $package"; done
if [ -n "$missing" ]; then
  packages_attempted=1
  DEBIAN_FRONTEND=noninteractive apt-get -q update > "$stage/apt.log" 2>&1
  DEBIAN_FRONTEND=noninteractive apt-get -q -y --no-install-recommends -o Dpkg::Options::=--force-confold install $missing >> "$stage/apt.log" 2>&1
fi
for tool in wg wg-quick nginx iptables openssl${site ? ' openvpn' : ''}; do command -v "$tool" >/dev/null; done
check_ports
reason=tls-validation-failed
openssl verify -CAfile "$stage/ca.crt" -purpose sslserver ${isIP(m.hostname) ? '-verify_ip' : '-verify_hostname'} '${m.hostname}' "$stage/server.crt" >/dev/null 2>&1
for directory in /etc /etc/nginx /etc/nginx/conf.d /etc/wireguard /etc/systemd /etc/systemd/system; do safe_dir "$directory"; done
${certificateInstallScript(certificate)}
${m.control ? `sync_directory='/etc/wireguard/qpjoy-${hash(release.deploymentId).slice(0, 10)}'
if [ ! -e "$sync_directory" ] && [ ! -L "$sync_directory" ]; then
  mkdir -m 700 "$sync_directory"
  printf 'QPJOY_DEPLOYMENT_V1:%s\\n' "$deployment" > "$sync_directory/owner"
  chmod 600 "$sync_directory/owner"
fi
safe_dir "$sync_directory" && [ "$(stat -c %a "$sync_directory")" = 700 ]
safe_file "$sync_directory/owner" && [ "$(cat "$sync_directory/owner")" = "QPJOY_DEPLOYMENT_V1:$deployment" ]` : ''}
if [ ! -d "$root/releases" ]; then mkdir -m 700 "$root/releases"; fi
safe_dir "$root/releases"
if [ -e "$root/releases/$release" ]; then
  safe_dir "$root/releases/$release"
  (cd "$root/releases/$release" && sha256sum -c SHA256SUMS >/dev/null)
  cmp "$stage/manifest.json" "$root/releases/$release/manifest.json" >/dev/null
  ${site ? `safe_dir "$root/releases/$release/openvpn-ccd"
  ${release.files.filter(file => file.name.startsWith('openvpn')).map(file => `safe_file "$root/releases/$release/${file.name}"`).join('\n  ')}` : ':'}
else
  # Non-payload inspection output and package logs never enter a release.
  rm -f "$stage/tcp-listeners" "$stage/udp-listeners" "$stage/nginx-before" "$stage/apt.log"${site ? ' "$stage/openvpn-listeners"' : ''}
  mv "$stage" "$root/releases/$release"
  stage=''
fi
phase=activation
reason=service-activation-or-verification-failed
changed=1
# Removing prior owned rules uses the prior policy marker before switching current.
if [ "$control" = 1 ]; then
  if [ -n "$old" ] && [ -f "$old/peer-sync.py" ] && [ "$wg_was_active" = 1 ]; then /usr/bin/python3 -I -B "$old/peer-sync.py" --revoke; fi
  if [ "$control_was_active" = 1 ]; then systemctl stop "$controlunit"; fi
  if [ -e "$root/peer.lock" ] || [ -L "$root/peer.lock" ]; then safe_file "$root/peer.lock"; fi
  exec 8>"$root/peer.lock"
  flock -x 8
fi
if [ "$fw_was_active" = 1 ]; then systemctl stop "$unit"; fi
if [ "$wg_was_active" = 1 ]; then systemctl stop "$wgunit"; fi
${site ? 'if [ "$site_was_active" = 1 ]; then systemctl stop "$siteunit"; fi' : ''}
if [ "$control" = 1 ] && [ -n "$old" ] && [ -f "$old/peer-gate-remove.sh" ]; then /bin/sh "$old/peer-gate-remove.sh"; fi
backup_wg_config
ln -s "$root/releases/$release" "$root/.current-$release"
mv -Tf "$root/.current-$release" "$root/current"
publish_link "$vhost" "$root/current/nginx.conf"
publish_wg_config
publish_link "$unitfile" "$root/current/network.service"
${certificate ? 'publish_link "$cert_timer_file" "$root/current/certificate-renew.timer"\npublish_link "$cert_service_file" "$root/current/certificate-renew.service"' : ''}
${site ? 'publish_link "$siteunitfile" "$root/current/openvpn.service"' : ''}
if [ "$control" = 1 ]; then
  publish_link "$controlunitfile" "$root/current/peer-watchdog.service"
  ${m.control?.sshUser !== 'root' ? 'safe_dir /etc/sudoers.d\n  visudo -cf "$root/current/peer-sudoers.conf" >/dev/null 2>&1\n  publish_link "$sudoersfile" "$root/current/peer-sudoers.conf"\n  visudo -c >/dev/null 2>&1' : ':'}
  reason=peer-key-or-sshd-policy-conflict
  control_authorization_attempted=1
  /usr/bin/python3 -I -B "$root/current/peer-authorize.py" install "$ssh_connection" "$attempt" >/dev/null
  reason=service-activation-or-verification-failed
fi
diagnostic_stage=nginx-configuration
nginx -t >/dev/null 2>&1
systemctl daemon-reload
${site ? 'diagnostic_stage=openvpn-start\nsystemctl start "$siteunit"\nsystemctl enable "$siteunit" >/dev/null 2>&1' : ''}
diagnostic_stage=wireguard-start
systemctl start "$wgunit"
diagnostic_stage=network-start
systemctl start "$unit"
diagnostic_stage=peer-controller-start
if [ "$control" = 1 ]; then systemctl start "$controlunit"; systemctl enable "$controlunit" >/dev/null 2>&1; systemctl is-active --quiet "$controlunit"; fi
systemctl enable "$wgunit" "$unit" nginx.service >/dev/null 2>&1
diagnostic_stage=nginx-start
if systemctl is-active --quiet nginx.service; then systemctl reload nginx.service; else systemctl start nginx.service; fi
${certificate ? 'systemctl enable "$cert_timer" >/dev/null 2>&1\nsystemctl start "$cert_timer"\nsystemctl is-active --quiet "$cert_timer"' : ''}
diagnostic_stage=service-verification
systemctl is-active --quiet "$wgunit" && systemctl is-active --quiet "$unit" && systemctl is-active --quiet nginx.service || exit 2
[ "$(wg show "$iface" public-key)" = '${m.domesticPublicKey}' ]
[ "$(wg show "$iface" listen-port)" = '${m.wireguardPort}' ]
${site ? `[ -z "$(wg show "$iface" peers)" ]
[ -z "$(ip -4 -o address show dev "$iface")" ]
reason=openvpn-service-health-failed
tries=0
until systemctl is-active --quiet "$siteunit" && ip -4 -o address show dev "$siteiface" | grep -F ' ${m.domesticAddress}/' >/dev/null; do
  tries=$((tries + 1)); [ "$tries" -lt 30 ] || exit 2; sleep 1
done
sitepid=$(systemctl show -p MainPID --value "$siteunit")
case "$sitepid" in ''|0|1|*[!0-9]*) exit 2;; esac
ss -H -ln${site.transport === 'tcp' ? 't' : 'u'}p 'sport = :${site.port}' | grep -F "\\\"openvpn\\\",pid=$sitepid," >/dev/null
ip -4 route get '${site.internalAddress}' | grep -E ' dev ${site.interface}( |$)' >/dev/null
# The Internal client starts after Domestic; peer/H2I reachability is checked by the caller.
reason=service-activation-or-verification-failed` : `wg show "$iface" peers | grep -Fx '${m.internalPublicKey}' >/dev/null
ip -4 -o address show dev "$iface" | grep -F ' ${m.domesticAddress}/32 ' >/dev/null`}
ip -4 route show exact '${m.clientSubnet}' | grep -Eq '^${m.clientSubnet.replaceAll('.', '[.]')} dev ${m.interface}( |$)'
ss -H -lntp 'sport = :${m.publicPort}' | grep '"nginx"' >/dev/null
phase=complete
receipt network-installed
trap - 0 HUP INT TERM
cleanup_wg_temporary
cleanup_wg_backup
case "$stage" in "$root"/.upload.*) rm -rf -- "$stage";; esac
exit 0
QPJOY_ROOT_SCRIPT
`;
}

// wg-quick's AppArmor profile resolves symlinks and permits /etc/wireguard/**,
// not the private release tree in /opt. Keep its active config a regular file.
const wireGuardPublicationScript = String.raw`# QP_WIREGUARD_PUBLICATION_BEGIN
private_wg_file() { safe_file "$1" && [ "$(stat -c %u:%g:%a:%h "$1")" = '0:0:600:1' ]; }
check_wg_config() {
  wg_previous_kind=absent
  if [ -e "$wgfile" ] || [ -L "$wgfile" ]; then
    [ -n "$old" ] && safe_file "$old/wireguard.conf" || return 1
    if [ -L "$wgfile" ]; then
      same_link "$wgfile" "$root/current/wireguard.conf" || return 1
      cmp "$wgfile" "$old/wireguard.conf" >/dev/null || return 1
      wg_previous_kind=link
    else
      private_wg_file "$wgfile" && cmp "$wgfile" "$old/wireguard.conf" >/dev/null || return 1
      wg_previous_kind=file
    fi
  fi
}
backup_wg_config() {
  check_wg_config || return 1
  if [ "$wg_previous_kind" != absent ]; then
    wg_backup=$(mktemp "$root/.wireguard-backup.XXXXXX") || return 1
    cat "$wgfile" > "$wg_backup" && chmod 600 "$wg_backup" && private_wg_file "$wg_backup" && cmp "$wg_backup" "$old/wireguard.conf" >/dev/null || return 1
  fi
}
publish_wg_config() {
  if [ "$wg_previous_kind" = absent ]; then [ ! -e "$wgfile" ] && [ ! -L "$wgfile" ] || return 1
  elif [ "$wg_previous_kind" = link ]; then same_link "$wgfile" "$root/current/wireguard.conf" || return 1
  else private_wg_file "$wgfile" && cmp "$wgfile" "$wg_backup" >/dev/null || return 1; fi
  wg_temporary=$(mktemp "$wgfile.qpjoy.XXXXXX") || return 1
  cat "$root/current/wireguard.conf" > "$wg_temporary" && chmod 600 "$wg_temporary" && private_wg_file "$wg_temporary" && cmp "$wg_temporary" "$root/current/wireguard.conf" >/dev/null || return 1
  wg_changed=1
  mv -Tf "$wg_temporary" "$wgfile" || { wg_changed=0; return 1; }
  wg_temporary=''
}
restore_wg_config() {
  [ "$wg_changed" = 1 ] || return 0
  private_wg_file "$wgfile" && cmp "$wgfile" "$root/releases/$release/wireguard.conf" >/dev/null || return 1
  if [ "$wg_previous_kind" = absent ]; then rm -f "$wgfile" || return 1
  else
    private_wg_file "$wg_backup" || return 1
    wg_temporary=$(mktemp "$wgfile.qpjoy.XXXXXX") || return 1
    if [ "$wg_previous_kind" = link ]; then
      rm -f "$wg_temporary" && ln -s "$root/current/wireguard.conf" "$wg_temporary" || return 1
    else cat "$wg_backup" > "$wg_temporary" && chmod 600 "$wg_temporary" && private_wg_file "$wg_temporary" && cmp "$wg_temporary" "$wg_backup" >/dev/null || return 1; fi
    mv -Tf "$wg_temporary" "$wgfile" || return 1
    wg_temporary=''
  fi
  wg_changed=0
}
cleanup_wg_temporary() { case "$wg_temporary" in "$wgfile".qpjoy.*) rm -f "$wg_temporary";; esac; }
cleanup_wg_backup() { case "$wg_backup" in "$root"/.wireguard-backup.*) rm -f "$wg_backup";; esac; }
# QP_WIREGUARD_PUBLICATION_END`;
