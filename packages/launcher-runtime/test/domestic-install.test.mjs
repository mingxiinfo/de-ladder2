import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, mkdir, rm, access, symlink } from 'node:fs/promises';
import path from 'node:path';
import { webcrypto, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as x509 from '@peculiar/x509';
import { renderNetworkConfig } from '../../launcher-bootstrap/src/network-config.mjs';
import { prepareDomesticRelease, buildDomesticInstallInvocation, installDomesticRelease } from '../src/domestic-install.mjs';
import { createOpenVpnPki } from '../src/openvpn-site.mjs';

const sample = JSON.parse(await readFile(new URL('../../launcher-bootstrap/examples/windows-internal.example.json', import.meta.url), 'utf8'));
function pair(byte) {
  const raw = Buffer.alloc(32, byte), key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), raw]), format: 'der', type: 'pkcs8' });
  return { privateKey: raw.toString('base64'), publicKey: Buffer.from(createPublicKey(key).export({ format: 'jwk' }).x, 'base64url').toString('base64') };
}
const algorithm = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
const caKeys = await webcrypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
const leafKeys = await webcrypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
const ca = await x509.X509CertificateGenerator.createSelfSigned({ name: 'CN=Test CA', serialNumber: '01', keys: caKeys, signingAlgorithm: algorithm,
  notBefore: new Date('2025-01-01'), notAfter: new Date('2035-01-01'), extensions: [new x509.BasicConstraintsExtension(true, 0, true), new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign, true)] }, webcrypto);
const cert = await x509.X509CertificateGenerator.create({ subject: 'CN=Test Domestic', issuer: ca.subject, serialNumber: '02', publicKey: leafKeys.publicKey,
  signingKey: caKeys.privateKey, signingAlgorithm: algorithm, notBefore: new Date('2025-01-01'), notAfter: new Date('2035-01-01'),
  extensions: [new x509.BasicConstraintsExtension(false), new x509.SubjectAlternativeNameExtension([{ type: 'ip', value: '203.0.113.10' }, { type: 'dns', value: 'tunnel.example.com' }, { type: 'dns', value: `launcher.${sample.access.dns.zone}` }]),
    new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth])] }, webcrypto);
const keyPem = createPrivateKey({ key: Buffer.from(await webcrypto.subtle.exportKey('pkcs8', leafKeys.privateKey)), format: 'der', type: 'pkcs8' }).export({ format: 'pem', type: 'pkcs8' }).toString();
const controlJwk = generateKeyPairSync('rsa', { modulusLength: 3072 }).publicKey.export({ format: 'jwk' });
const sshField = value => { const size = Buffer.alloc(4); size.writeUInt32BE(value.length); return Buffer.concat([size, value]); };
const controlPublicKey = 'ssh-rsa ' + Buffer.concat([sshField(Buffer.from('ssh-rsa')), sshField(Buffer.from(controlJwk.e, 'base64url')),
  sshField(Buffer.concat([Buffer.from([0]), Buffer.from(controlJwk.n, 'base64url')]))]).toString('base64');
function materials(p = sample) {
  return { network: renderNetworkConfig(p, { keys: { domestic: pair(1), internal: pair(2) },
    tls: { certificateFile: '/old/server.crt', privateKeyFile: '/old/server.key' },
    upstreams: { identityProtocol: 'https', trustedCertificateFile: '/old/ca.crt', serverName: `launcher.${p.access.dns.zone}` } }),
    certPem: cert.toString('pem'), keyPem, caPem: ca.toString('pem'), controlPublicKey };
}
async function localProfile(t) {
  const parent = path.resolve('.state'); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(path.join(parent, 'launcher-domestic-test-'));
  t.after(async () => { assert.ok(path.resolve(directory).startsWith(parent + path.sep + 'launcher-domestic-test-')); await rm(directory, { recursive: true, force: true }); });
  const p = structuredClone(sample); p.internal.dataDir = directory;
  if (process.platform !== 'win32') p.internal.os = process.platform === 'darwin' ? 'macos' : 'linux';
  await writeFile(path.join(directory, 'runtime-owner.json'), JSON.stringify({ schemaVersion: 1, deploymentId: p.deploymentId }));
  return p;
}

test('prepare regenerates owned paths and sends only Domestic files without Internal key', () => {
  const input = materials(), before = JSON.stringify(input), release = prepareDomesticRelease(sample, input);
  assert.equal(JSON.stringify(input), before);
  assert.deepEqual(prepareDomesticRelease(sample, input), release);
  assert.match(release.root, /^\/opt\/qpjoy-launcher\/[a-f0-9]{10}$/);
  assert.match(release.releaseId, /^[a-f0-9]{64}$/);
  assert.equal(release.capabilities.h2iVerified, false);
  const nginx = release.files.find(file => file.name === 'nginx.conf').content;
  assert.ok(nginx.includes(`ssl_certificate "${release.root}/current/server.crt";`));
  assert.ok(nginx.includes(`proxy_ssl_trusted_certificate "${release.root}/current/ca.crt";`));
  assert.ok(nginx.includes(`proxy_ssl_name "launcher.${sample.access.dns.zone}";`));
  assert.ok(nginx.includes(`proxy_pass https://${sample.network.internalAddress}:${sample.internal.ports.identity};`));
  assert.ok(nginx.includes(`proxy_set_header Host "${new URL(sample.access.publicBaseUrl).host}";`));
  assert.match(nginx, /proxy_ssl_verify on;/);
  assert.match(nginx, /location = \/ \{ return 302 \/admin\/; \}/);
  assert.doesNotMatch(nginx, /\/old\//);
  assert.ok(release.files.every(file => !file.content.includes(pair(2).privateKey)));
  assert.match(release.files.find(file => file.name === 'network-start.sh').content, /ip -4 route replace '10\.204\.0\.0\/24' dev 'qpl-/);
  assert.match(release.files.find(file => file.name === 'network.service').content, /WantedBy=multi-user\.target/);
});

test('forged commands, WG hooks, profile changes and incompatible TLS are rejected before execution', () => {
  const shell = materials(); shell.network.domestic.firewallApplyScript += '\nrm -rf /\n';
  assert.throws(() => prepareDomesticRelease(sample, shell), { code: 'INVALID_NETWORK' });
  const hook = materials(); hook.network.domestic.wireguard += '\nPostUp = bad\n';
  assert.throws(() => prepareDomesticRelease(sample, hook), { code: 'INVALID_NETWORK' });
  const other = structuredClone(sample); other.network.internalAddress = '10.203.0.9'; other.access.dns.server = '10.203.0.9';
  assert.throws(() => prepareDomesticRelease(other, materials()), { code: 'INVALID_NETWORK' });
  assert.throws(() => prepareDomesticRelease(sample, { ...materials(), keyPem: 'not a key' }), { code: 'INVALID_TLS' });
  const wrongHost = structuredClone(sample); wrongHost.access.publicBaseUrl = 'https://wrong.example'; wrongHost.access.issuer = 'https://wrong.example/identity';
  assert.throws(() => prepareDomesticRelease(wrongHost, materials(wrongHost)), { code: 'INVALID_TLS' });
  const release = prepareDomesticRelease(sample, materials()); release.files[0].content += '\nPostUp = bad\n';
  assert.throws(() => buildDomesticInstallInvocation(sample, release), { code: 'INVALID_RELEASE' });
});

test('ACME release keeps Internal CA, issues before tunnel activation and schedules isolated renewal', () => {
  const p = structuredClone(sample);
  p.access.publicBaseUrl = 'https://tunnel.example.com'; p.access.issuer = `${p.access.publicBaseUrl}/identity`;
  p.access.tls = { mode: 'letsencrypt', email: 'admin@example.com', agreeToTerms: true };
  const release = prepareDomesticRelease(p, materials(p)), nginx = release.files.find(file => file.name === 'nginx.conf').content;
  assert.match(nginx, /acme\/config\/live\/qp-tunnel\/fullchain\.pem/);
  assert.match(nginx, /proxy_ssl_trusted_certificate .*current\/ca\.crt/);
  assert.match(nginx, /listen 80;/); assert.match(nginx, /\.well-known\/acme-challenge/);
  assert.match(nginx, /return 308 https:\/\/tunnel\.example\.com\$request_uri/);
  const script = buildDomesticInstallInvocation(p, release).input;
  assert.ok(script.indexOf('certbot certonly ') < script.indexOf('phase=activation\n'));
  assert.match(script, /--webroot .*--agree-tos .*--keep-until-expiring/);
  assert.match(script, /remove_acme_bootstrap \|\| ok=0/);
  assert.match(script, /systemctl enable "\$cert_timer"/);
  const renew = release.files.find(file => file.name === 'certificate-renew.sh').content;
  assert.match(renew, /flock -n 9/); assert.match(renew, /certbot renew .*--cert-name qp-tunnel/);
  assert.match(renew, /--deploy-hook .*nginx -t && .*systemctl reload nginx\.service/);
  assert.doesNotMatch(renew, /stop|restart|--force-renewal/);
  const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
  for (const input of [script, renew]) assert.equal(spawnSync(bash, ['-n'], { input, encoding: 'utf8', windowsHide: true }).status, 0);
});

test('a certificate covering only the public IP cannot be published for the required DNS upstream identity', async () => {
  const ipOnly = await x509.X509CertificateGenerator.create({ subject: 'CN=Test IP only', issuer: ca.subject, serialNumber: '03', publicKey: leafKeys.publicKey,
    signingKey: caKeys.privateKey, signingAlgorithm: algorithm, notBefore: new Date('2025-01-01'), notAfter: new Date('2035-01-01'),
    extensions: [new x509.BasicConstraintsExtension(false), new x509.SubjectAlternativeNameExtension([{ type: 'ip', value: '203.0.113.10' }]),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth])] }, webcrypto);
  assert.throws(() => prepareDomesticRelease(sample, { ...materials(), certPem: ipOnly.toString('pem') }), { code: 'INVALID_TLS' });
});

test('SSH retains strict transport and puts encoded secret material only on stdin', () => {
  const release = prepareDomesticRelease(sample, materials());
  const invocation = buildDomesticInstallInvocation(sample, release, { sshPath: 'C:\\Program Files\\Git\\usr\\bin\\ssh.exe', platform: 'win32' });
  assert.equal(invocation.shell, false);
  assert.deepEqual(invocation.args.slice(0, 2), ['-F', '/dev/null']);
  for (const option of ['StrictHostKeyChecking=yes', 'UpdateHostKeys=no', 'BatchMode=yes', 'ProxyCommand=none', 'ControlMaster=no', 'PermitLocalCommand=no']) assert.ok(invocation.args.includes(option));
  assert.deepEqual(invocation.args.slice(-2), ['sh', '-s']);
  assert.ok(!invocation.args.join(' ').includes('PRIVATE KEY'));
  assert.ok(!invocation.input.includes('BEGIN PRIVATE KEY'));
  assert.ok(invocation.input.includes(Buffer.from(release.files.find(file => file.name === 'server.key').content).toString('base64')));
  assert.ok(!invocation.input.includes(Buffer.from(pair(2).privateKey).toString('base64')));
  assert.match(invocation.input, /sudo -n sh -s/);
});

test('success requires matching remote receipt and saves a safe durable local result', async t => {
  const p = await localProfile(t), release = prepareDomesticRelease(p, materials(p));
  let calls = 0;
  const result = await installDomesticRelease(p, release, { run: async invocation => {
    calls++;
    const pending = JSON.parse(await readFile(path.join(p.internal.dataDir, 'domestic-install-receipt.json'), 'utf8'));
    assert.equal(pending.status, 'pending');
    assert.equal(invocation.shell, false);
    return { exitCode: 0, stdout: `QPJOY_DOMESTIC_V1|${release.releaseId}|network-installed\n`, stderr: keyPem };
  } });
  assert.equal(calls, 1); assert.equal(result.status, 'installed'); assert.equal(result.stage, 'network-installed'); assert.equal(result.h2iVerified, false);
  assert.equal(JSON.stringify(result).includes('PRIVATE KEY'), false);
  assert.deepEqual(JSON.parse(await readFile(path.join(p.internal.dataDir, 'domestic-install-receipt.json'), 'utf8')), result);
  await assert.rejects(access(path.join(p.internal.dataDir, 'domestic-install.lock')), { code: 'ENOENT' });
});

test('lost connection, timeout, forged success and limited output persist unknown instead of claiming rollback', async t => {
  const p = await localProfile(t), release = prepareDomesticRelease(p, materials(p));
  for (const response of [
    { exitCode: 255, stdout: '' }, { exitCode: 0, stdout: '' }, { exitCode: 0, stdout: 'QPJOY_DOMESTIC_V1|wrong|network-installed' },
    { exitCode: 0, stdout: `QPJOY_DOMESTIC_V1|${release.releaseId}|network-installed`, timedOut: true },
    { exitCode: 1, stdout: '', outputLimited: true }, { exitCode: 1, stdout: '', aborted: true },
  ]) {
    const result = await installDomesticRelease(p, release, { run: async () => response });
    assert.equal(result.status, 'unknown'); assert.equal(result.retryRequiresRemoteReceipt, true);
    assert.equal(JSON.parse(await readFile(path.join(p.internal.dataDir, 'domestic-install-receipt.json'), 'utf8')).status, 'unknown');
  }
  const thrown = await installDomesticRelease(p, release, { run: async () => { throw new Error(keyPem); } });
  assert.equal(thrown.status, 'unknown'); assert.equal(JSON.stringify(thrown).includes('PRIVATE KEY'), false);
});

test('remote known rollback and explicit unsupported host are failures, never H2I success', async t => {
  const p = await localProfile(t), release = prepareDomesticRelease(p, materials(p));
  for (const stage of ['rolled-back', 'rollback-failed', 'preflight-blocked']) {
    const result = await installDomesticRelease(p, release, { run: async () => ({ exitCode: 2, stdout: `QPJOY_DOMESTIC_V1|${release.releaseId}|${stage}|unsupported-os-debian-ubuntu-required\n` }) });
    assert.equal(result.status, 'failed'); assert.equal(result.stage, stage); assert.equal(result.reason, 'unsupported-os-debian-ubuntu-required');
    assert.equal(result.packagesReverted, false); assert.equal(result.globalForwardingRestored, false);
  }
});

test('cancel before SSH and unowned local directory cannot invoke runner', async t => {
  const p = await localProfile(t), release = prepareDomesticRelease(p, materials(p));
  let calls = 0; const run = async () => { calls++; throw new Error('not permitted'); };
  const controller = new AbortController(); controller.abort();
  const result = await installDomesticRelease(p, release, { run, signal: controller.signal });
  assert.equal(result.status, 'not-started'); assert.equal(calls, 0);
  await writeFile(path.join(p.internal.dataDir, 'runtime-owner.json'), '{"deploymentId":"someone-else"}');
  await assert.rejects(installDomesticRelease(p, release, { run }), { code: 'UNOWNED_RECEIPT_PATH' });
  assert.equal(calls, 0);
});

test('real execution requires the independent peer controller and unsupported IPv6 is rejected before SSH', async t => {
  const p = await localProfile(t), withoutControl = materials(p); delete withoutControl.controlPublicKey;
  const preview = prepareDomesticRelease(p, withoutControl);
  assert.equal(preview.capabilities.dynamicPeerController, false);
  let calls = 0;
  await assert.rejects(installDomesticRelease(p, preview, { run: async () => { calls++; } }), { code: 'PEER_CONTROLLER_REQUIRED' });
  assert.equal(calls, 0);
  const ipv6 = structuredClone(p); ipv6.access.publicBaseUrl = 'https://[2001:db8::1]'; ipv6.access.issuer = ipv6.access.publicBaseUrl + '/identity';
  assert.throws(() => prepareDomesticRelease(ipv6, materials(p)), { code: 'UNSUPPORTED_PUBLIC_IPV6' });
});

test('fixed remote and generated service scripts parse, preserve foreign state and verify before success', () => {
  const release = prepareDomesticRelease(sample, materials());
  const script = buildDomesticInstallInvocation(sample, release).input;
  const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
  for (const source of [script, ...release.files.filter(file => file.name.endsWith('.sh')).map(file => file.content)]) {
    const result = spawnSync(bash, ['-n'], { input: source, encoding: 'utf8', shell: false, windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
  }
  assert.match(script, /flock -n 9/);
  assert.match(script, /sha256sum -c/);
  assert.match(script, /check_link "\$vhost"/);
  assert.match(script, /mv -Tf "\$root\/\.current-\$release" "\$root\/current"/);
  assert.match(script, /outcome=rollback-failed/);
  assert.doesNotMatch(script, /iptables -F|iptables -P|systemctl stop ssh|StrictHostKeyChecking=no|accept-new/);
  assert.ok(script.indexOf('nginx -t >/dev/null 2>&1\nsystemctl daemon-reload') < script.indexOf('diagnostic_stage=wireguard-start\nsystemctl start "$wgunit"'));
  assert.ok(script.lastIndexOf('wg show "$iface" public-key') < script.lastIndexOf('receipt network-installed'));
});

test('dedicated peer key publishes fixed controller, constrained authorization and isolated watchdog locking', () => {
  const jwk = generateKeyPairSync('rsa', { modulusLength: 3072 }).publicKey.export({ format: 'jwk' });
  const field = value => { const size = Buffer.alloc(4); size.writeUInt32BE(value.length); return Buffer.concat([size, value]); };
  const controlPublicKey = 'ssh-rsa ' + Buffer.concat([field(Buffer.from('ssh-rsa')), field(Buffer.from(jwk.e, 'base64url')),
    field(Buffer.concat([Buffer.from([0]), Buffer.from(jwk.n, 'base64url')]))]).toString('base64');
  const release = prepareDomesticRelease(sample, { ...materials(), controlPublicKey });
  assert.equal(release.capabilities.dynamicPeerController, true);
  assert.equal(release.capabilities.controlAuthenticationVerified, false);
  const policy = JSON.parse(release.files.find(file => file.name === 'peer-policy.json').content);
  assert.match(policy.authorizedLine, /^restrict,command=/);
  assert.equal(release.files.filter(file => file.name === 'peer-watchdog.service').length, 1);
  const script = buildDomesticInstallInvocation(sample, release).input;
  assert.match(script, /python3 sudo ipset/);
  assert.match(script, /visudo -cf/);
  assert.match(script, /peer-authorize\.py" install "\$ssh_connection"/);
  assert.match(script, /peer-authorize\.py" rollback/);
  assert.match(script, /--revoke; fi/);
  assert.match(script, /exec 8>"\$root\/peer\.lock"/);
  assert.ok(script.indexOf('"$old/peer-sync.py" --revoke') < script.indexOf('flock -x 8'));
  assert.ok(script.includes('sh -s -- "$ssh_connection"'));
  const apply = release.files.find(file => file.name === 'network-apply.sh').content;
  const forward = 'QPL' + release.root.split('/').at(-1) + 'DFW';
  assert.ok(apply.indexOf(`ipt -t filter -A ${forward} -m comment`) < apply.indexOf(`ipt -t filter -A ${forward} -i `));
  const start = release.files.find(file => file.name === 'network-start.sh').content;
  assert.ok(start.indexOf('peer-gate-apply.sh') < start.indexOf('network-apply.sh'));
  assert.match(start, /\[ "\$first" = '-A QPL.+DFW -m comment --comment qpjoy:.+ -j QPL.+DG' \] \|\| exit 1/);
  const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
  const parsed = spawnSync(bash, ['-n'], { input: script, encoding: 'utf8', shell: false, windowsHide: true });
  assert.equal(parsed.status, 0, parsed.stderr);
});

test('actual shell port guard rejects foreign TCP/UDP and multiline Nginx listeners before installation', () => {
  const release = prepareDomesticRelease(sample, materials());
  const script = buildDomesticInstallInvocation(sample, release).input;
  const guard = script.match(/check_ports\(\) \{\n[\s\S]+?\n\}\nreason=port-or-nginx-configuration-conflict/)[0].replace(/\nreason=port-or-nginx-configuration-conflict$/, '');
  const fixture = `set -eu
stage=$(mktemp -d)
trap 'rm -f "$stage/tcp-listeners" "$stage/udp-listeners" "$stage/nginx-before"; rmdir "$stage"' EXIT
old=''
nginx_was_active=0
wg_was_active=0
iface=qpl-test-d
root=/opt/qpjoy-launcher/fixture
vhost=/etc/nginx/conf.d/qpjoy-fixture.conf
ss() { case "$*" in *-lntp*) printf '%s' "$MOCK_TCP";; *-lnup*) printf '%s' "$MOCK_UDP";; esac; }
nginx() { printf '%s\\n' "$MOCK_NGINX"; }
wg() { printf '' ; }
${guard}
check_ports
printf 'allowed'
`;
  const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
  const normal = '# configuration file /etc/nginx/nginx.conf:\nevents {}\nhttp { server { listen 80; } }';
  for (const [tcp, udp, config, allowed] of [
    ['', '', normal, true],
    ['LISTEN 0 511 0.0.0.0:443 0.0.0.0:* users:(("other",pid=1))\n', '', normal, false],
    ['', 'UNCONN 0 0 0.0.0.0:51828 0.0.0.0:*\n', normal, false],
    ['', '', '# configuration file /etc/nginx/foreign.conf:\nserver {\nlisten\n[::]:443 ssl;\n}', false],
    ['', '', '# configuration file /etc/nginx/foreign.conf:\nserver { listen https ssl; }', false],
    ['', '', normal + '\n# configuration file /etc/nginx/conf.d/qpjoy-fixture.conf:\nserver { listen 443 ssl; }', true],
  ]) {
    const result = spawnSync(bash, ['-s'], { input: fixture, encoding: 'utf8', shell: false, windowsHide: true,
      env: { ...process.env, MOCK_TCP: tcp, MOCK_UDP: udp, MOCK_NGINX: config } });
    assert.equal(result.status === 0, allowed, `port guard case ${JSON.stringify({ tcp, udp, config })}: ${result.stderr}`);
  }
});

test('OpenVPN Domestic release installs an isolated service and verifies server-only materials before success', async () => {
  const p = structuredClone(sample); p.network.site = { driver: 'openvpn', port: 1194, transport: 'udp' };
  const openvpnPKI = await createOpenVpnPki(p.deploymentId), input = { ...materials(p), openvpnPKI };
  const release = prepareDomesticRelease(p, input), site = release.manifest.siteBackhaul;
  const content = name => release.files.find(file => file.name === name).content;
  assert.equal(site.driver, 'openvpn');
  assert.match(site.unit, /^qpjoy-[a-f0-9]{10}-openvpn\.service$/);
  assert.ok(content('network.service').includes(`Requires=wg-quick@${release.manifest.interface}.service ${site.unit}`));
  assert.ok(content('openvpn.service').includes(`ExecStart=/usr/sbin/openvpn --config ${release.root}/current/openvpn-server.conf`));
  assert.match(content('openvpn-server.conf'), /remote-cert-tls client/);
  assert.match(content('openvpn-server.conf'), /ccd-exclusive/);
  assert.match(content('openvpn-server.conf'), /ifconfig 10\.203\.0\.1 255\.255\.255\.0/);
  assert.match(release.files.find(file => file.name.startsWith('openvpn-ccd/')).content, /ifconfig-push 10\.203\.0\.2 255\.255\.255\.0/);
  for (const file of release.files) for (const secret of [openvpnPKI.caKeyPem, openvpnPKI.internal.keyPem, pair(2).privateKey]) assert.ok(!file.content.includes(secret));
  assert.doesNotMatch(content('wireguard.conf'), /Address =|\[Peer\]/);
  assert.doesNotMatch(content('peer-base.conf'), /\[Peer\]/);
  assert.match(content('peer-gate-apply.sh'), /hash:ip family inet timeout 15/);
  const script = buildDomesticInstallInvocation(p, release).input;
  for (const secret of [openvpnPKI.caKeyPem, openvpnPKI.internal.keyPem]) assert.ok(!script.includes(Buffer.from(secret).toString('base64')));
  assert.match(script, /python3 sudo ipset openvpn/);
  assert.match(script, /mkdir -m 700 "\$stage\/openvpn-ccd"/);
  assert.match(script, /safe_dir "\$old\/openvpn-ccd"/);
  assert.match(script, /foreign-openvpn-interface/);
  assert.match(script, /foreign-openvpn-site-route/);
  assert.match(script, /foreign-openvpn-site-address/);
  assert.ok(script.includes(`ip -4 route get '${p.network.internalAddress}' | grep -E ' dev ${site.interface}( |$)'`));
  assert.match(script, /systemctl stop "\$siteunit".*\|\| ok=0/);
  assert.match(script, /restore_enabled "\$siteunit" "\$site_was_enabled"/);
  assert.match(script, /backhaul-protocol-change-requires-removal/);
  assert.match(script, /reason=openvpn-service-health-failed/);
  assert.ok(script.indexOf('reason=openvpn-service-health-failed') < script.lastIndexOf('receipt network-installed'));
  assert.doesNotMatch(script, /systemctl (?:stop|restart) openvpn(?:\.service)?\b/);
  const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
  for (const source of [script, ...release.files.filter(file => file.name.endsWith('.sh')).map(file => file.content)]) {
    const parsed = spawnSync(bash, ['-n'], { input: source, encoding: 'utf8', shell: false, windowsHide: true });
    assert.equal(parsed.status, 0, parsed.stderr);
  }
  const tampered = structuredClone(release); tampered.files.find(file => file.name === 'openvpn-server.conf').content += '\nup /bin/sh\n';
  assert.throws(() => buildDomesticInstallInvocation(p, tampered), { code: 'INVALID_RELEASE' });
  const invalid = structuredClone(input); invalid.openvpnPKI.server.keyPem = openvpnPKI.internal.keyPem;
  assert.throws(() => prepareDomesticRelease(p, invalid));
});

test('actual OpenVPN port guard rejects unrelated TCP/UDP listeners and accepts only its active service PID', async () => {
  const openvpnPKI = await createOpenVpnPki(sample.deploymentId);
  const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
  for (const transport of ['udp', 'tcp']) {
    const p = structuredClone(sample); p.network.site = { driver: 'openvpn', port: 1194, transport };
    const release = prepareDomesticRelease(p, { ...materials(p), openvpnPKI });
    const script = buildDomesticInstallInvocation(p, release).input;
    const guard = script.match(/check_ports\(\) \{\n[\s\S]+?\n\}\nreason=port-or-nginx-configuration-conflict/)[0].replace(/\nreason=port-or-nginx-configuration-conflict$/, '');
    const fixture = `set -eu
stage=$(mktemp -d)
trap 'rm -f "$stage/tcp-listeners" "$stage/udp-listeners" "$stage/openvpn-listeners" "$stage/nginx-before"; rmdir "$stage"' EXIT
old="$MOCK_OLD"
nginx_was_active=0
wg_was_active=0
site_was_active="$MOCK_ACTIVE"
siteunit=owned.service
iface=qpl-test-d
root=/opt/qpjoy-launcher/fixture
vhost=/etc/nginx/conf.d/qpjoy-fixture.conf
ss() { case "$*" in *1194*) printf '%s' "$MOCK_LISTENER";; esac; }
nginx() { printf '%s\\n' '# configuration file /etc/nginx/nginx.conf:' 'events {}' 'http { server { listen 80; } }'; }
systemctl() { printf '%s\\n' 123; }
wg() { printf ''; }
${guard}
check_ports
`;
    const listener = pid => `UNCONN 0 0 0.0.0.0:1194 0.0.0.0:* users:(("openvpn",pid=${pid},fd=5))\n`;
    for (const [value, old, active, allowed] of [['', '', '0', true], [listener(123), '', '0', false],
      [listener(123), '/owned', '0', false], [listener(444), '/owned', '1', false], [listener(123), '/owned', '1', true],
      [listener(123) + listener(444), '/owned', '1', false]]) {
      const result = spawnSync(bash, ['-s'], { input: fixture, encoding: 'utf8', shell: false, windowsHide: true,
        env: { ...process.env, MOCK_LISTENER: value, MOCK_OLD: old, MOCK_ACTIVE: active } });
      assert.equal(result.status === 0, allowed, `${transport} ${JSON.stringify({ value, old, active })}: ${result.stderr}`);
    }
  }
});

test('verified matching release reuse is recorded without claiming H2I verification', async t => {
  const p = await localProfile(t), release = prepareDomesticRelease(p, materials(p));
  const result = await installDomesticRelease(p, release, { run: async () => ({ exitCode: 0, stdout: `QPJOY_DOMESTIC_V1|${release.releaseId}|network-installed-reused\n` }) });
  assert.equal(result.status, 'installed'); assert.equal(result.reused, true); assert.equal(result.h2iVerified, false);
  assert.deepEqual(JSON.parse(await readFile(path.join(p.internal.dataDir, 'domestic-install-receipt.json'), 'utf8')), result);
});

test('actual same-release shell guard exits before activation on healthy reuse and fails closed on unknown state', () => {
  const release = prepareDomesticRelease(sample, materials());
  const script = buildDomesticInstallInvocation(sample, release).input;
  const guard = script.slice(script.indexOf('if [ "$old" = "$root/releases/$release" ]; then'), script.indexOf('\nphase=packages'))
    .replace(/    \/usr\/bin\/python3 -I -B - "\$ssh_connection" <<'QPJOY_REUSE_CHECK' \|\| reuse_status=\$\?\n[\s\S]+?\nQPJOY_REUSE_CHECK/, '    reuse_check || reuse_status=$?');
  const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
  const harness = `set -eu
root=/fixture; release=known; old=/fixture/releases/known; stage=/fixture/upload
vhost=vhost; wgfile=wg; unitfile=unit; controlunitfile=peers; sudoersfile=sudoers; control=1
safe_file() { return 0; }; same_link() { return 0; }; cmp() { return 0; }
check_wg_config() { wg_previous_kind=file; }
reuse_check() { return "$MOCK_STATUS"; }
receipt() { printf 'receipt:%s:%s\\n' "$1" "$2"; }
${guard}
printf 'activation-required'
`;
  for (const [status, code, output] of [['0', 0, 'receipt:network-installed:reused\n'], ['10', 0, 'activation-required'], ['2', 2, '']]) {
    const result = spawnSync(bash, ['-s'], { input: harness, encoding: 'utf8', shell: false, windowsHide: true, env: { ...process.env, MOCK_STATUS: status } });
    assert.equal(result.status, code, result.stderr); assert.equal(result.stdout, output);
  }
});

test('published service state blocks implicit full replacement and pending state before package or activation writes', async t => {
  const p = await localProfile(t), release = prepareDomesticRelease(p, materials(p));
  const script = buildDomesticInstallInvocation(p, release).input;
  const start = script.indexOf('if [ -e "$root/services" ] || [ -L "$root/services" ]; then');
  const guard = script.slice(start, script.indexOf('\ncheck_link "$vhost"', start));
  assert.ok(start > 0 && start < script.indexOf('phase=packages'));
  const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
  for (const [scenario, code] of [['absent',0], ['same',0], ['changed',2], ['pending',2], ['foreign',2]]) {
    const directory = path.join(p.internal.dataDir,scenario);await mkdir(directory);
    if (scenario !== 'absent') {
      await mkdir(path.join(directory,'services'));
      await writeFile(path.join(directory,'services','owner'),`QPJOY_SERVICES_V1:${scenario==='foreign'?'other':p.deploymentId}\n`);
      await writeFile(path.join(directory,'services','state.json'),'{}');
      if (scenario==='pending')await writeFile(path.join(directory,'services','pending.json'),'{}');
    }
    const harness = `set -eu\nroot=${process.platform==='win32'?'$(cygpath -u "$MOCK_ROOT")':'"$MOCK_ROOT"'}\nrelease=known; old="$root/releases/${scenario==='changed'?'different':'known'}"; deployment='${p.deploymentId}'\nsafe_dir() { [ -d "$1" ] && [ ! -L "$1" ]; }; safe_file() { [ -f "$1" ] && [ ! -L "$1" ]; }\n${guard}\nprintf passed`;
    const result = spawnSync(bash,['-s'],{input:harness,encoding:'utf8',windowsHide:true,env:{...process.env,MOCK_ROOT:directory}});
    assert.equal(result.status,code,result.stderr);assert.equal(result.stdout,code===0?'passed':'');
  }
  assert.match(script,/if \[ -n "\$old" \] && \[ "\$changed" = 0 \]; then[\s\S]*?else\n\s+receipt "\$outcome"/);
});

test('failed activation retains only allowlisted diagnostic classifications and never remote log content', async t => {
  const p = await localProfile(t), release = prepareDomesticRelease(p, materials(p));
  const marker = `QPJOY_DOMESTIC_DIAGNOSTICS_V1|${release.releaseId}|wireguard-start|WG_SERVICE_FAILED,WG_APPARMOR_CONFIG_DENIED,NGINX_CONFIG_VALID,PRIVATE_KEY_VALUE`;
  const result = await installDomesticRelease(p, release, { run: async () => ({ exitCode: 2,
    stdout: `${keyPem}\n${marker}\nQPJOY_DOMESTIC_V1|${release.releaseId}|rolled-back|service-activation-or-verification-failed\n`, stderr: 'password=never-public' }) });
  assert.equal(result.diagnostics.code, 'WG_APPARMOR_CONFIG_DENIED'); assert.equal(result.diagnostics.stage, 'wireguard-start');
  assert.deepEqual(result.diagnostics.checks.map(check => check.code), ['WG_SERVICE_FAILED', 'WG_APPARMOR_CONFIG_DENIED', 'NGINX_CONFIG_VALID']);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE KEY|PRIVATE_KEY_VALUE|never-public/);
  assert.deepEqual(JSON.parse(await readFile(path.join(p.internal.dataDir, 'domestic-install-receipt.json'), 'utf8')).diagnostics, result.diagnostics);
  const wrong = await installDomesticRelease(p, release, { run: async () => ({ exitCode: 2,
    stdout: `${marker.replace(release.releaseId, '0'.repeat(64))}\nQPJOY_DOMESTIC_V1|${release.releaseId}|rolled-back|service-activation-or-verification-failed\n` }) });
  assert.equal(wrong.diagnostics.code, 'DOMESTIC_DIAGNOSTICS_UNAVAILABLE');
});

test('WireGuard active configuration publishes atomically as a private regular file and restores only owned bytes', async t => {
  const p = await localProfile(t), release = prepareDomesticRelease(p, materials(p));
  const script = buildDomesticInstallInvocation(p, release).input;
  const helpers = script.match(/# QP_WIREGUARD_PUBLICATION_BEGIN[\s\S]+?# QP_WIREGUARD_PUBLICATION_END/)[0];
  const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
  for (const scenario of ['absent', 'existing', 'foreign', 'changed-after-backup', 'changed-after-publish', 'weak-mode']) {
    const directory = path.join(p.internal.dataDir, scenario); await mkdir(directory);
    const harness = `set -eu
umask 077
root="$PWD/deploy"; wgfile="$PWD/etc/owned.conf"; old="$root/releases/old"; release=new
wg_previous_kind=absent; wg_backup=''; wg_temporary=''; wg_changed=0
mkdir -p "$old" "$root/releases/new" "$root/current" "$PWD/etc"
printf old > "$old/wireguard.conf"; printf new > "$root/releases/new/wireguard.conf"; printf old > "$root/current/wireguard.conf"
safe_file() { [ -f "$1" ] && [ ! -L "$1" ]; }
same_link() { [ -L "$1" ] && [ "$(readlink "$1")" = "$2" ]; }
# The Windows fixture does not impersonate root. Only UID/mode observations are modeled.
stat() { printf '0:0:600:1'; }
${helpers}
if [ '${scenario}' != absent ]; then printf old > "$wgfile"; fi
if [ '${scenario}' = foreign ]; then printf foreign > "$wgfile"; if check_wg_config; then exit 41; fi; [ "$(cat "$wgfile")" = foreign ]; exit 0; fi
if [ '${scenario}' = weak-mode ]; then stat() { printf '0:0:644:1'; }; if check_wg_config; then exit 42; fi; exit 0; fi
backup_wg_config
if [ '${scenario}' = changed-after-backup ]; then printf foreign > "$wgfile"; if publish_wg_config; then exit 43; fi; [ "$(cat "$wgfile")" = foreign ]; cleanup_wg_backup; exit 0; fi
printf new > "$root/current/wireguard.conf"
publish_wg_config
[ ! -L "$wgfile" ]; cmp "$wgfile" "$root/releases/new/wireguard.conf"
if [ '${scenario}' = changed-after-publish ]; then printf foreign > "$wgfile"; if restore_wg_config; then exit 44; fi; [ "$(cat "$wgfile")" = foreign ]; [ -f "$wg_backup" ]; exit 0; fi
printf old > "$root/current/wireguard.conf"
restore_wg_config
if [ '${scenario}' = absent ]; then [ ! -e "$wgfile" ]; else cmp "$wgfile" "$old/wireguard.conf"; fi
cleanup_wg_temporary; cleanup_wg_backup
`;
    const result = spawnSync(bash, ['-s'], { input: harness, cwd: directory, encoding: 'utf8', shell: false, windowsHide: true });
    assert.equal(result.status, 0, `${scenario}: ${result.stderr}`);
  }
});

test('active WireGuard preflight accepts the verified regular config and rejects missing, foreign or insecure files', async t => {
  const p = await localProfile(t), release = prepareDomesticRelease(p, materials(p));
  const script = buildDomesticInstallInvocation(p, release).input;
  const helpers = script.match(/# QP_WIREGUARD_PUBLICATION_BEGIN[\s\S]+?# QP_WIREGUARD_PUBLICATION_END/)[0];
  const guard = script.match(/^if ip link show dev "\$iface"[^\n]+$/m)[0];
  const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
  for (const scenario of ['owned', 'changed', 'missing', 'unowned', 'weak-mode', 'foreign-owner', 'hardlinked']) {
    const directory = path.join(p.internal.dataDir, `active-${scenario}`); await mkdir(directory);
    const harness = `set -eu
root="$PWD/deploy"; wgfile="$PWD/active.conf"; old="$root/releases/old"; iface=qpl-fixture-d
mkdir -p "$old"; printf 'verified-release-bytes' > "$old/wireguard.conf"; cp "$old/wireguard.conf" "$wgfile"
safe_file() { [ -f "$1" ] && [ ! -L "$1" ]; }
same_link() { [ -L "$1" ] && [ "$(readlink "$1")" = "$2" ]; }
stat() { printf '0:0:600:1'; }
ip() { [ "$*" = 'link show dev qpl-fixture-d' ]; }
${helpers}
case '${scenario}' in
  changed) printf foreign > "$wgfile";;
  missing) rm "$wgfile";;
  unowned) old='';;
  weak-mode) stat() { printf '0:0:644:1'; };;
  foreign-owner) stat() { printf '1000:0:600:1'; };;
  hardlinked) stat() { printf '0:0:600:2'; };;
esac
${guard}
[ "$wg_previous_kind" = file ]
printf accepted
`;
    const result = spawnSync(bash, ['-s'], { input: harness, cwd: directory, encoding: 'utf8', shell: false, windowsHide: true });
    assert.equal(result.status, scenario === 'owned' ? 0 : 2, `${scenario}: ${result.stderr}`);
    assert.equal(result.stdout, scenario === 'owned' ? 'accepted' : '');
    if (scenario === 'changed') assert.equal(await readFile(path.join(directory, 'active.conf'), 'utf8'), 'foreign');
  }
});

test('legacy WireGuard symlink is migrated only for the exact owned target and rollback restores it', async t => {
  const p = await localProfile(t), release = prepareDomesticRelease(p, materials(p));
  const directory = path.join(p.internal.dataDir, 'symlink'); await mkdir(directory);
  const target = path.join(directory, 'target'); await writeFile(target, 'old');
  try { await symlink(target, path.join(directory, 'probe')); }
  catch (error) { if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) { t.skip('Windows fixture lacks file symlink privilege; Linux executes this regression.'); return; } throw error; }
  const helpers = buildDomesticInstallInvocation(p, release).input.match(/# QP_WIREGUARD_PUBLICATION_BEGIN[\s\S]+?# QP_WIREGUARD_PUBLICATION_END/)[0];
  const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
  const harness = `set -eu
umask 077
root="$PWD/deploy"; wgfile="$PWD/etc/owned.conf"; old="$root/releases/old"; release=new
wg_previous_kind=absent; wg_backup=''; wg_temporary=''; wg_changed=0
mkdir -p "$old" "$root/releases/new" "$root/current" "$PWD/etc"
printf old > "$old/wireguard.conf"; printf new > "$root/releases/new/wireguard.conf"; printf old > "$root/current/wireguard.conf"
safe_file() { [ -f "$1" ] && [ ! -L "$1" ]; }; stat() { printf '0:0:600:1'; }
same_link() { [ -L "$1" ] && [ "$(readlink "$1")" = "$2" ]; }
${helpers}
ln -s "$PWD/target" "$wgfile"; if check_wg_config; then exit 45; fi; rm "$wgfile"
ln -s "$root/current/wireguard.conf" "$wgfile"; backup_wg_config; [ "$wg_previous_kind" = link ]
printf new > "$root/current/wireguard.conf"; publish_wg_config; [ ! -L "$wgfile" ]; cmp "$wgfile" "$root/releases/new/wireguard.conf"
printf old > "$root/current/wireguard.conf"; restore_wg_config; same_link "$wgfile" "$root/current/wireguard.conf"; cmp "$wgfile" "$old/wireguard.conf"
cleanup_wg_temporary; cleanup_wg_backup
`;
  const result = spawnSync(bash, ['-s'], { input: harness, cwd: directory, encoding: 'utf8', shell: false, windowsHide: true,
    env: { ...process.env, MSYS: 'winsymlinks:nativestrict' } });
  assert.equal(result.status, 0, result.stderr);
});

const reusePython = process.env.PEER_TEST_PYTHON ?? (process.platform === 'win32' ? path.resolve('.state/tools/python-3.13.11/runtime/python.exe') : 'python3');
let reusePythonAvailable = true; try { if (path.isAbsolute(reusePython)) await access(reusePython); } catch { reusePythonAvailable = false; }
test('the actual failure collector classifies AppArmor for both site protocols using only bounded read operations', { skip: !reusePythonAvailable }, async () => {
  const openvpnPKI = await createOpenVpnPki(sample.deploymentId), programs = [];
  for (const driver of ['wireguard', 'openvpn']) {
    const p = structuredClone(sample); if (driver === 'openvpn') p.network.site = { driver, port: 1194, transport: 'udp' };
    const release = prepareDomesticRelease(p, { ...materials(p), ...(driver === 'openvpn' ? { openvpnPKI } : {}) });
    const script = buildDomesticInstallInvocation(p, release).input;
    assert.match(script, /publish_wg_config\npublish_link "\$unitfile"/);
    assert.doesNotMatch(script, /publish_link "\$wgfile"/);
    assert.ok(script.indexOf('collect_failure_diagnostics || true') < script.indexOf('systemctl stop "$controlunit" >/dev/null'));
    const source = script.match(/<<'QPJOY_FAILURE_DIAGNOSTICS'\n([\s\S]+?)\nQPJOY_FAILURE_DIAGNOSTICS/)[1];
    assert.match(source, /len\(output\) < 32768/); assert.match(source, /deadline = time.monotonic\(\) \+ 5/);
    programs.push(source);
  }
  const harness = String.raw`
import sys,json,pathlib
programs=json.loads(sys.stdin.read())
for source in programs:
    compile(source,'diagnostics','exec')
    namespace={};exec(source[:source.index('\ntry: codes = collect()')],namespace)
    expected=namespace['EXPECTED'];calls=[]
    def query(args):
        calls.append(args);tool=pathlib.Path(args[0]).name
        assert not any(x in ['start','stop','restart','reload','daemon-reload','enable','disable','-T'] for x in args)
        if tool=='systemctl':
            assert args[1]=='show' and args[2] in expected['units'].values()
            return 0,'ActiveState=failed\nResult=exit-code\n'
        if tool=='journalctl':
            assert '--lines=40' in args or '--lines=120' in args
            if '--dmesg' in args:
                return 0,'apparmor="DENIED" profile="wg-quick" name="'+expected['root']+'/releases/xxx/wireguard.conf" requested_mask="r"'
            assert any(x=='--unit='+unit for x in args for unit in expected['units'].values())
            return 0,'wg-quick: wireguard.conf: Permission denied\npassword=do-not-return-this\n-----BEGIN PRIVATE KEY-----'
        if tool=='nginx':assert args[1:]==['-t'];return 0,'configuration test is successful'
        raise AssertionError(args)
    namespace['query']=query;sys.argv=['diagnostics','1796210000','wireguard-start']
    codes=namespace['collect']()
    assert 'WG_APPARMOR_CONFIG_DENIED' in codes and 'NGINX_CONFIG_VALID' in codes
    assert ('OPENVPN_SERVICE_FAILED' in codes)==('OPENVPN' in expected['units'])
    assert all('PRIVATE' not in code and 'password' not in code for code in codes)
    assert len(calls)==2*len(expected['units'])+2
print('passed')
`;
  const result = spawnSync(reusePython, ['-I', '-B', '-c', harness], { input: JSON.stringify(programs), encoding: 'utf8', shell: false, windowsHide: true, timeout: 10000 });
  assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout.trim(), 'passed');
});
test('actual read-only reuse checker verifies WG/OpenVPN receipts, ownership, policy, firewall, SSH and live TLS', { skip: !reusePythonAvailable }, async () => {
  const openvpnPKI = await createOpenVpnPki(sample.deploymentId);
  const programs = [];
  for (const driver of ['wireguard', 'openvpn']) {
    const p = structuredClone(sample); if (driver === 'openvpn') p.network.site = { driver, port: 1194, transport: 'udp' };
    p.internal.ports.dns = 15353;
    const release = prepareDomesticRelease(p, { ...materials(p), ...(driver === 'openvpn' ? { openvpnPKI } : {}) });
    const script = buildDomesticInstallInvocation(p, release).input;
    programs.push(script.match(/<<'QPJOY_REUSE_CHECK'[^\n]*\n([\s\S]+?)\nQPJOY_REUSE_CHECK/)[1]);
  }
  const harness = String.raw`
import sys,json,types,copy,pathlib,runpy,subprocess,socket,ssl
programs=json.load(sys.stdin)
pathlib.Path=pathlib.PurePosixPath
sys.modules['pwd']=types.SimpleNamespace(getpwnam=lambda name: types.SimpleNamespace(pw_dir='/home/deploy',pw_uid=1000))
def check_program(program):
    global expected, scenario, calls
    namespace={'__name__':'reuse_test'}
    exec(program[:program.index('\ntry: status = verify()')], namespace)
    expected=namespace['EXPECTED']; m=expected['manifest']; policy=expected['policy']; root=expected['root']
    assert len(expected['chains'])==3 and len(expected['hooks'])==3
    assert len(expected['chains']['filter:'+policy['forwardChain']]) >= 4
    def read_owned(file):
        name=pathlib.Path(file).name
        if name=='peer-policy.json':
            value=copy.deepcopy(policy)
            if scenario=='policy': value['profileHash']='changed'
            return json.dumps(value)
        if name=='receipt.json':
            if scenario=='missing-receipt': raise FileNotFoundError()
            return json.dumps({'schemaVersion':1,'deploymentId':expected['deploymentId'],'releaseId':'foreign' if scenario=='receipt' else expected['releaseId'],'stage':'network-installed'})
        if name in ['ca.crt','server.crt']: return 'certificate'
        raise AssertionError(name)
    peer={'read_owned':read_owned,'gate_owner':lambda p:None,'verify_gate':lambda p:None,'wireguard_directory':lambda p:None}
    auth={'safe_directory':lambda *args:None,'read_keys':lambda *args: ((policy['authorizedLine']+'\n').encode() if scenario!='ssh-key' else b'',None),'check_sshd':lambda *args:None}
    service_hooks=[{'table':'filter','base':policy['forwardChain'],'chain':'QPSfixtureFW','position':2},
        {'table':'filter','base':'INPUT','chain':'QPSfixtureIN','position':1},
        {'table':'nat','base':'PREROUTING','chain':'QPSfixturePR','position':2},
        {'table':'nat','base':'POSTROUTING','chain':'QPSfixturePO','position':1}]
    services={'policy':lambda:expected['servicesPolicy'],
        'accept':lambda data:{'status':'unknown' if scenario=='services-pending' else 'status','capability':'services-v1','serviceAccess':'published-services','rendererVersion':3,'revision':1 if 'services' in scenario else 0,'services':[],'generation':'fixture'},
        'access_jump':lambda p:['-m','comment','--comment','qpjoy-service-access','-j','QPAfixtureD'],
        'render':lambda *args:{'firewall':{'hooks':service_hooks}}}
    runpy.run_path=lambda file,run_name: peer if file.endswith(('peer-sync.py','peer-sync-base.py')) else services if file.endswith('services-sync.py') else auth
    def run(args,**kwargs):
        calls.append(args)
        tool=pathlib.Path(args[0]).name; values=args[1:]; output=''
        assert tool not in ['apt-get','wg-quick'], args
        assert not any(value in ['stop','start','restart','reload','daemon-reload','enable','disable','syncconf','--revoke','flush','-A','-D','-I','-F'] for value in values),args
        if tool=='systemctl':
            prop=values[values.index('-p')+1]; unit=values[-1]
            if prop=='FragmentPath': output='/etc/systemd/system/'+unit
            elif prop=='DropInPaths': output='/foreign/override.conf' if scenario=='override' else ''
            elif prop=='ActiveState': output='inactive' if scenario.startswith('inactive') else 'active'
            elif prop=='UnitFileState': output='enabled'
            elif prop=='MainPID': output='123'
            else: raise AssertionError(args)
        elif tool=='readlink':
            unit=pathlib.Path(values[0]).name
            output=root+'/current/'+('network.service' if unit==expected['unit'] else 'openvpn.service' if 'openvpn' in unit else 'peer-watchdog.service')
        elif tool=='sysctl': output='0' if scenario=='forwarding' else '1'
        elif tool=='iptables':
            table=values[values.index('-t')+1]; chain=values[-1]; key=table+':'+chain
            rows=expected['chains'].get(key)
            if rows is None: rows=[hook['rule'] for hook in expected['hooks'] if hook['table']==table and hook['chain']==chain]
            rows=list(rows)
            if table=='filter' and chain==policy['forwardChain']: rows.insert(1,'-m comment --comment qpjoy-service-access -j QPAfixtureD')
            if 'services' in scenario:
                for hook in service_hooks:
                    if hook['table']==table and hook['base']==chain:
                        rows.insert(hook['position']-1,'-m comment --comment qpjoy-services-hook -j '+('FOREIGN' if scenario=='services-foreign' else hook['chain']))
            if scenario in ['firewall','inactive-firewall']: rows=list(reversed(rows))+['-j ACCEPT']
            output='\n'.join('-A '+chain+' '+row for row in rows)
        elif tool=='wg':
            field=values[-1]
            if field=='public-key': output=m['domesticPublicKey']
            elif field=='listen-port': output=str(m['wireguardPort'])
            elif field=='allowed-ips': output=m['internalPublicKey']+'\t'+expected['internalAddress']+'/32\nclient-key\t10.204.0.9/32'
            else: raise AssertionError(args)
        elif tool=='ip':
            if 'address' in values:
                output='' if m.get('siteBackhaul') and values[-1]==m['interface'] else '3: iface inet '+m['domesticAddress']+'/32 scope global iface'
            elif 'exact' in values: output=m['clientSubnet']+' dev '+('foreign' if scenario=='route' else m['interface'])+' scope link'
            elif 'get' in values: output=m['siteBackhaul']['internalAddress']+' dev '+m['siteBackhaul']['interface']+' src '+m['domesticAddress']
            else: raise AssertionError(args)
        elif tool=='ss': output='users:(("openvpn",pid='+('999' if scenario=='openvpn-pid' else '123')+',fd=3))'
        elif tool=='nginx': output='# configuration file '+root+'/current/nginx.conf:'
        else: raise AssertionError(args)
        return types.SimpleNamespace(stdout=output)
    subprocess.run=run
    class Socket:
        def __enter__(self): return self
        def __exit__(self,*args): pass
        def getpeercert(self,**kwargs): return b'wrong' if scenario=='tls' else b'certificate'
    class Context:
        def wrap_socket(self,*args,**kwargs): return Socket()
    socket.create_connection=lambda *args,**kwargs: Socket()
    ssl.create_default_context=lambda **kwargs: Context()
    ssl.PEM_cert_to_DER_cert=lambda value:b'certificate'
    sys.argv=['reuse','203.0.113.20 2000 203.0.113.10 22']
    cases=[('healthy',0),('missing-receipt',0),('receipt',2),('policy',2),('ssh-key',2),('override',2),('inactive',10),('inactive-firewall',2),('forwarding',2),('firewall',2),('route',2),('tls',2),('services',0),('services-foreign',2),('services-pending',2),('inactive-services',2)]
    if m.get('siteBackhaul'): cases.append(('openvpn-pid',2))
    for scenario, wanted in cases:
        calls=[]
        try: actual=namespace['verify']()
        except Exception as error:
            if wanted==0: raise
            actual=2
        assert actual==wanted,(scenario,actual,wanted)
    return len(cases)
print(sum(check_program(program) for program in programs))
`;
  const result = spawnSync(reusePython, ['-I', '-B', '-c', harness], { input: JSON.stringify(programs), encoding: 'utf8', shell: false, windowsHide: true, timeout: 10000 });
  assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout.trim(), '33');
});
