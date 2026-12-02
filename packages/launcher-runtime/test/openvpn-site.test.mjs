import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { X509Certificate } from 'node:crypto';
import { createOpenVpnPki, validateOpenVpnPki, renderOpenVpnSite, inspectOpenVpnServerStatus, openVpnNames } from '../src/openvpn-site.mjs';

const profile = JSON.parse(await readFile(new URL('../../launcher-bootstrap/examples/windows-internal.example.json', import.meta.url)));
profile.network.site = { driver: 'openvpn', port: 1194, transport: 'udp' };
const material = await createOpenVpnPki(profile.deploymentId);

test('OpenVPN CA is deployment-specific and server/client certificates have separate roles and keys', async () => {
  assert.ok(validateOpenVpnPki(material, profile.deploymentId).fingerprint);
  assert.notEqual(material.server.keyPem, material.internal.keyPem);
  assert.notDeepEqual(new X509Certificate(material.server.certPem).keyUsage, new X509Certificate(material.internal.certPem).keyUsage);
  for (const changed of [
    { ...material, server: material.internal }, { ...material, internal: material.server },
    { ...material, server: { ...material.server, keyPem: material.internal.keyPem } },
    { ...material, tlsCryptKey: material.tlsCryptKey + 'route 0.0.0.0 0.0.0.0\n' }
  ]) assert.throws(() => validateOpenVpnPki(changed, profile.deploymentId), /证书/);
  assert.throws(() => validateOpenVpnPki(material, 'another-deployment'), /证书/);
  assert.throws(() => validateOpenVpnPki(material, profile.deploymentId, { now: Date.now() + 91 * 86400_000 }), /证书/);
});

test('server admits only the fixed Internal identity and never receives Internal or CA private keys', () => {
  const value = renderOpenVpnSite(profile, material);
  assert.match(value.serverConfig, /remote-cert-tls client\nverify-x509-name qpl-[a-f0-9]+-internal name/);
  assert.match(value.serverConfig, /ccd-exclusive\nmax-clients 1/);
  assert.match(value.ccd.content, new RegExp(`^ifconfig-push ${profile.network.internalAddress.replaceAll('.', '\\.')} 255.255.255.0\n$`));
  assert.doesNotMatch(value.serverConfig, /^(?:push |client-to-client|duplicate-cn|ifconfig-pool|plugin|up |down )/m);
  const files = JSON.stringify(value.serverFiles);
  assert.ok(!files.includes(JSON.stringify(material.internal.keyPem).slice(1, -1)));
  assert.ok(!files.includes(JSON.stringify(material.caKeyPem).slice(1, -1)));
});

test('Windows client pins server identity, disables pushed routes/DNS and adds only H2I return route', () => {
  const { clientConfig } = renderOpenVpnSite(profile, material);
  assert.match(clientConfig, /dev tun\ndev-node QPJoy-OVPN-[a-f0-9]+\nwindows-driver wintun/);
  assert.match(clientConfig, /route-nopull/);
  assert.match(clientConfig, /remote-cert-tls server\nverify-x509-name qpl-[a-f0-9]+-domestic name/);
  assert.equal(clientConfig.match(/^route /gm)?.length, 1);
  assert.match(clientConfig, /route 10\.204\.0\.0 255\.255\.255\.0 10\.203\.0\.1/);
  assert.doesNotMatch(clientConfig, /^(?:redirect-gateway|dhcp-option|plugin|up |down |management |script-security [2-9])/m);
  const linux = structuredClone(profile); linux.internal.os = 'linux'; linux.network.site.transport = 'tcp';
  const value = renderOpenVpnSite(linux, material);
  assert.match(value.serverConfig, /proto tcp-server/); assert.match(value.clientConfig, /proto tcp-client/);
  assert.doesNotMatch(value.clientConfig, /windows-driver/);
});

test('rendering rejects malformed endpoints, overlapping networks, non-owned paths and LAN forwarding', () => {
  for (const patch of [p => { p.network.endpoint.host = 'host\nup injected'; }, p => { p.network.site.port = 0; }, p => { p.network.clientSubnet = p.network.subnet; },
    p => { p.network.internalAddress = p.network.domesticAddress; }, p => { p.network.internalAddress = '192.168.1.2'; }, p => { p.network.lanCidrs = ['192.168.0.0/24']; }]) {
    const copy = structuredClone(profile); patch(copy); assert.throws(() => renderOpenVpnSite(copy, material));
  }
  assert.throws(() => renderOpenVpnSite(profile, material, { remoteDirectory: '/tmp/unowned' }), /固定远端目录/);
});

test('server status rejects stale, wrong-address, extra-client and truncated connection evidence', () => {
  const now = Math.floor(Date.now() / 1000) * 1000, names = openVpnNames(profile.deploymentId);
  const status = `TITLE\tOpenVPN 2.6\nTIME\tdate\t${now / 1000}\nHEADER\tCLIENT_LIST\tCommon Name\tReal Address\tVirtual Address\nCLIENT_LIST\t${names.internalCn}\t203.0.113.1:5000\t${profile.network.internalAddress}\nEND\n`;
  const options = { deploymentId: profile.deploymentId, internalAddress: profile.network.internalAddress, now };
  assert.equal(inspectOpenVpnServerStatus(status, options).connected, true);
  for (const changed of [status.replace(profile.network.internalAddress, '10.203.0.99'), status.replace('END', ''), status.replace('END', `CLIENT_LIST\tother\t203.0.113.2:5000\t10.203.0.3\nEND`)]) assert.throws(() => inspectOpenVpnServerStatus(changed, options));
  assert.throws(() => inspectOpenVpnServerStatus(status, { ...options, now: now + 20000 }), /过期/);
});
