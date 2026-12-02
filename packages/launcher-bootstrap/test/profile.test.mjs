import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateProfile } from '../src/profile.mjs';

const example = JSON.parse(readFileSync(new URL('../examples/windows-internal.example.json', import.meta.url), 'utf8'));
const profile = () => structuredClone(example);
test('Windows native storage reports the PostgreSQL path limitation at configuration time',()=>{
  const input=profile();input.internal.dataDir='C:\\ProgramData\\服务数据';
  assert.ok(validateProfile(input).errors.some(error=>error.path==='internal.dataDir'&&error.message.includes('ASCII')));
  input.internal.dataDir='C:\\ProgramData\\Launcher data';assert.equal(validateProfile(input).valid,true);
});
function invalid(change, field) {
  const input = profile();
  change(input);
  const result = validateProfile(input);
  assert.equal(result.valid, false);
  assert.equal(Object.hasOwn(result, 'profile'), false);
  assert.ok(result.errors.some(error => error.path === field), JSON.stringify(result.errors));
  return result;
}

test('Windows documentation example is valid without resolving paths or connecting to its reserved IP', () => {
  const input = profile();
  const before = structuredClone(input);
  const result = validateProfile(input);
  assert.equal(result.valid, true, JSON.stringify(result.errors));
  assert.deepEqual(result.profile, input);
  assert.deepEqual(input, before);
  assert.notEqual(result.profile, input);
});

test('missing fields, wrong types, unknown nested fields and plaintext secrets are rejected', () => {
  invalid(value => { delete value.internal.ports.api; }, 'internal.ports.api');
  invalid(value => { value.network.lanCidrs = '192.168.0.0/24'; }, 'network.lanCidrs');
  invalid(value => { value.internal.extra = true; }, 'internal.extra');
  const result = invalid(value => { value.domestic.ssh.password = 'must-never-echo-this'; }, 'domestic.ssh.password');
  assert.equal(JSON.stringify(result).includes('must-never-echo-this'), false);
  for (const value of [null, [], 'text', 42]) assert.equal(validateProfile(value).valid, false);
});

test('profile fields have strict schema versions, roles, identifiers and runtime support', () => {
  invalid(value => { value.schemaVersion = '1'; }, 'schemaVersion');
  invalid(value => { value.deploymentId = '../lab'; }, 'deploymentId');
  invalid(value => { value.domestic.id = value.internal.id; }, 'domestic.id');
  invalid(value => { value.domestic.os = 'windows'; }, 'domestic.os');
  invalid(value => { value.internal.runtime = 'k8s'; }, 'internal.runtime');
  invalid(value => { value.internal.runtime = 'docker'; }, 'internal.runtime');
  invalid(value => { value.internal.os = 'macos'; value.internal.dataDir = '/Library/Application Support/Launcher'; value.internal.runtime = 'docker'; }, 'internal.runtime');
  invalid(value => { value.internal.database.mode = 'memory'; }, 'internal.database.mode');
  invalid(value => { value.network.driver = 'openvpn'; }, 'network.driver');
});

test('paths are validated for the Internal target OS, independently from the test host', () => {
  const linux = profile();
  linux.internal.os = 'linux';
  linux.internal.runtime = 'docker';
  linux.internal.dataDir = '/var/lib/launcher';
  linux.domestic.ssh.identityFile = '/home/deploy/.ssh/id_ed25519';
  linux.domestic.ssh.knownHostsFile = '/home/deploy/.ssh/known_hosts';
  assert.equal(validateProfile(linux).valid, true);
  linux.internal.os = 'macos';
  linux.internal.runtime = 'native';
  linux.internal.dataDir = '/Library/Application Support/Launcher';
  assert.equal(validateProfile(linux).valid, true);
  linux.internal.dataDir = 'E:\\launcher';
  assert.equal(validateProfile(linux).valid, false);
  invalid(value => { value.domestic.ssh.identityFile = '/home/me/key'; }, 'domestic.ssh.identityFile');
  invalid(value => { value.internal.dataDir = 'C:relative'; }, 'internal.dataDir');
  invalid(value => { value.internal.dataDir = '\\relative'; }, 'internal.dataDir');
  invalid(value => { value.internal.dataDir = 'C:\\'; }, 'internal.dataDir');
  invalid(value => { value.internal.dataDir = 'C:\\safe\\..\\other'; }, 'internal.dataDir');
  invalid(value => { value.internal.dataDir = 'C:\\NUL\\data'; }, 'internal.dataDir');
  invalid(value => { value.internal.dataDir = '\\\\server\\share\\data'; }, 'internal.dataDir');
});

test('normalization preserves meaningful spaces and consistently normalizes DNS, URLs and Windows separators', () => {
  const input = profile();
  input.internal.dataDir = 'e:/Program Data/Launcher/';
  input.domestic.ssh.host = 'EDGE.Example.com.';
  input.network.endpoint.host = 'EDGE.Example.com.';
  input.access.publicBaseUrl = 'https://EDGE.Example.com:443/';
  input.access.issuer = 'https://EDGE.Example.com:443/identity/';
  input.access.dns.zone = 'LAB.Internal.';
  const result = validateProfile(input);
  assert.equal(result.valid, true, JSON.stringify(result.errors));
  assert.equal(result.profile.internal.dataDir, 'E:\\Program Data\\Launcher');
  assert.equal(result.profile.domestic.ssh.host, 'edge.example.com');
  assert.equal(result.profile.access.publicBaseUrl, 'https://edge.example.com');
  assert.equal(result.profile.access.issuer, 'https://edge.example.com/identity');
  assert.equal(result.profile.access.dns.zone, 'lab.internal');
});

test('SSH and WireGuard host/user inputs cannot inject command options or shell expressions', () => {
  for (const value of ['-oProxyCommand=bad', 'edge.example.com;whoami', '$(whoami)', 'a b', 'a\nb', 'https://edge.example.com', '256.1.1.1', '127.1', '2130706433']) {
    invalid(input => { input.domestic.ssh.host = value; }, 'domestic.ssh.host');
    invalid(input => { input.network.endpoint.host = value; }, 'network.endpoint.host');
  }
  for (const value of ['-root', 'root;id', 'user@host', 'a b']) invalid(input => { input.domestic.ssh.user = value; }, 'domestic.ssh.user');
  const ipv6 = profile();
  ipv6.domestic.ssh.host = '2001:db8::1';
  ipv6.network.endpoint.host = '2001:db8::1';
  assert.equal(validateProfile(ipv6).valid, true);
});

test('ports are integers in range and distinct Internal TCP services cannot collide', () => {
  for (const value of [0, -1, 65536, 22.5, '22', NaN]) invalid(input => { input.domestic.ssh.port = value; }, 'domestic.ssh.port');
  invalid(input => { input.internal.ports.api = input.internal.ports.dns; }, 'internal.ports.dns');
  invalid(input => { input.internal.database.port = input.internal.ports.identity; }, 'internal.database.port');
  invalid(input => { input.domestic.ssh.port = 443; }, 'access.publicBaseUrl');
  invalid(input => { input.access.publicBaseUrl = 'https://203.0.113.10:22'; input.access.issuer = 'https://203.0.113.10:22/identity'; }, 'access.publicBaseUrl');
  const sameNumber = profile();
  sameNumber.network.endpoint.port = sameNumber.domestic.ssh.port;
  assert.equal(validateProfile(sameNumber).valid, true, 'Domestic TCP SSH and UDP WG can share a number');
});

test('network ranges require real aligned IPv4 CIDRs and usable distinct tunnel addresses', () => {
  for (const value of ['10.203.0.1/24', '10.203.0.0/33', '10.203.0.0/024', '10.203.0/24', '2001:db8::/64']) invalid(input => { input.network.subnet = value; }, 'network.subnet');
  invalid(input => { input.network.subnet = '10.203.0.0/31'; }, 'network.subnet');
  for (const value of ['10.203.0.0', '10.203.0.255', '10.202.0.3', '10.203.0.1']) invalid(input => { input.network.internalAddress = value; }, 'network.internalAddress');
  invalid(input => { input.network.domesticAddress = '999.1.1.1'; }, 'network.domesticAddress');
});

test('site, client and LAN ranges cannot overlap, including contained ranges and duplicate LAN entries', () => {
  invalid(input => { input.network.clientSubnet = '10.203.0.0/25'; }, 'network.clientSubnet');
  invalid(input => { input.network.lanCidrs = ['10.204.0.0/16']; }, 'network.lanCidrs[0]');
  invalid(input => { input.network.lanCidrs = ['192.168.0.0/16', '192.168.1.0/24']; }, 'network.lanCidrs[1]');
  invalid(input => { input.network.lanCidrs = ['192.168.1.0/24', '192.168.1.0/24']; }, 'network.lanCidrs[1]');
  const input = profile();
  input.network.lanCidrs = ['192.168.2.0/24', '192.168.1.0/24'];
  assert.deepEqual(validateProfile(input).profile.network.lanCidrs, ['192.168.1.0/24', '192.168.2.0/24']);
});

test('HTTPS entry and issuer must share the explicit deployment identity', () => {
  for (const value of ['http://203.0.113.10', 'https://user:password@example.com', 'https://@example.com', 'https://example.com:', 'https://example.com:0', 'https://example.com:65536', 'https://example.com/path', 'https://example.com/a/..', 'https://example.com?a=b', 'https://example.com?', 'https://example.com#fragment', 'https://example.com#', 'https://127.1', 'https://%65xample.com']) {
    invalid(input => { input.access.publicBaseUrl = value; }, 'access.publicBaseUrl');
  }
  for (const value of ['https://other.example.com/identity', 'https://203.0.113.10:8443/identity', 'https://203.0.113.10/another', 'https://203.0.113.10/a/../identity']) invalid(input => { input.access.issuer = value; }, 'access.issuer');
  const input = profile();
  input.access.publicBaseUrl = 'https://[2001:db8::1]:8443';
  input.access.issuer = 'https://[2001:db8::1]:8443/identity';
  assert.equal(validateProfile(input).valid, true);
});

test('TLS and DNS are explicit and managed DNS authority belongs to this Internal', () => {
  invalid(input => { input.access.tls.mode = 'insecure'; }, 'access.tls.mode');
  invalid(input => { input.access.dns.zone = '*.internal'; }, 'access.dns.zone');
  invalid(input => { input.access.dns.zone = 'localhost'; }, 'access.dns.zone');
  invalid(input => { input.access.dns.server = '8.8.8.8'; }, 'access.dns.server');
});
