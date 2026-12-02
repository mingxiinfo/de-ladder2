import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { createHash, X509Certificate } from 'node:crypto';
import { prepareSiteNetwork } from '../src/site-network.mjs';
import { prepareDomesticRelease, buildDomesticInstallInvocation } from '../src/domestic-install.mjs';
import { ensurePki } from '../src/pki.mjs';
import { validateProfile } from '../../launcher-bootstrap/src/profile.mjs';
import { createPlan } from '../../launcher-bootstrap/src/plan.mjs';
import { BootstrapState, PersistentTasks, PreflightTasks } from '../../launcher-bootstrap/src/state.mjs';
import { InstallController } from '../../launcher-bootstrap/src/install-controller.mjs';
import { RuntimeController } from '../../launcher-bootstrap/src/runtime-controller.mjs';

const example = JSON.parse(await readFile(new URL('../../launcher-bootstrap/examples/windows-internal.example.json', import.meta.url), 'utf8'));
const hash = value => createHash('sha256').update(value).digest('hex');
async function temporary(t) {
  const parent = resolve('.state'); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, 'openvpn-flow-test-'));
  t.after(async () => {
    assert.ok(resolve(directory).startsWith(parent + sep + 'openvpn-flow-test-'));
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

test('site preparation persists reusable OpenVPN PKI and Domestic accepts only the corresponding rendered material', async t => {
  const directory = await temporary(t), profile = structuredClone(example);
  profile.internal.dataDir = directory; profile.internal.os = { win32: 'windows', linux: 'linux', darwin: 'macos' }[process.platform];
  profile.network.site = { driver: 'openvpn', port: 1194, transport: 'udp' };
  // Match prepareRuntime's production certificate identities, including the DNS SAN used by Nginx.
  const identityServerName = `launcher.${profile.access.dns.zone}`;
  const pki = await ensurePki(join(directory, 'pki'), profile.deploymentId,
    [new URL(profile.access.publicBaseUrl).hostname.replace(/^\[|\]$/g, ''), 'localhost', '127.0.0.1', profile.network.internalAddress, identityServerName]);
  const configFile = join(directory, 'runtime.json');
  await writeFile(join(directory, 'runtime-owner.json'), JSON.stringify({ schemaVersion: 1, deploymentId: profile.deploymentId }));
  await writeFile(configFile, JSON.stringify({ schemaVersion: 1, profile, pki }));
  let protectedCalls = 0;
  const dependencies = { privateDirectory: async value => { assert.equal(value, join(directory, 'network')); protectedCalls++; } };
  const prepared = await prepareSiteNetwork(configFile, { dependencies });
  const materialFile = join(directory, 'network', 'materials.json'), initial = await readFile(materialFile);
  assert.equal(prepared.network.openvpn.protocol, 'openvpn');
  assert.equal(prepared.profileDigest, createPlan(validateProfile(profile).profile).profileDigest);
  assert.equal(prepared.network.interfaces.site, prepared.network.openvpn.names.serverInterface);
  assert.doesNotMatch(prepared.network.domestic.wireguard, /Address =|Internal service peer/);
  const again = await prepareSiteNetwork(configFile, { dependencies });
  assert.equal(hash(await readFile(materialFile)), hash(initial));
  assert.equal(hash(JSON.stringify(again.material)), hash(JSON.stringify(prepared.material)));
  assert.equal(protectedCalls, 2);
  const material = { network: prepared.network, openvpnPKI: prepared.material.openvpnPKI, controlPublicKey: prepared.controlPublicKey,
    certPem: await readFile(pki.certFile, 'utf8'), keyPem: await readFile(pki.keyFile, 'utf8'), caPem: await readFile(pki.caFile, 'utf8') };
  const release = prepareDomesticRelease(profile, material);
  assert.equal(release.manifest.siteBackhaul.port, 1194);
  assert.equal(new X509Certificate(material.certPem).checkHost(identityServerName), identityServerName);
  assert.ok(release.files.find(file => file.name === 'nginx.conf').content.includes(`proxy_ssl_name "${identityServerName}";`));
  const script = buildDomesticInstallInvocation(profile, release).input;
  for (const secret of [prepared.material.openvpnPKI.caKeyPem, prepared.material.openvpnPKI.internal.keyPem, prepared.material.keys.internal.privateKey]) {
    assert.equal(release.files.some(file => file.content.includes(secret)), false);
    assert.equal(script.includes(Buffer.from(secret).toString('base64')), false);
  }
  const edited = structuredClone(material); edited.network.openvpn.serverConfig += '\nup /bin/false\n';
  assert.throws(() => prepareDomesticRelease(profile, edited), { code: 'INVALID_NETWORK' });
  const wrong = structuredClone(material); wrong.openvpnPKI.deploymentId = 'another-deployment';
  assert.throws(() => prepareDomesticRelease(profile, wrong));
  const changed = structuredClone(profile); changed.network.site.transport = 'tcp';
  await writeFile(configFile, JSON.stringify({ schemaVersion: 1, profile: changed, pki }));
  await assert.rejects(prepareSiteNetwork(configFile, { dependencies }), /其他部署配置/);
  assert.equal(hash(await readFile(materialFile)), hash(initial));
});

test('legacy WireGuard profiles retain their shape and OpenVPN port conflicts are rejected before preparation', () => {
  const legacy = validateProfile(example); assert.equal(legacy.valid, true); assert.equal('site' in legacy.profile.network, false);
  for (const transport of ['udp', 'tcp']) {
    const profile = structuredClone(example); profile.network.site = { driver: 'openvpn', port: 1194, transport };
    const checked = validateProfile(profile); assert.equal(checked.valid, true); assert.deepEqual(checked.profile.network.site, profile.network.site);
    assert.notEqual(createPlan(checked.profile).profileDigest, createPlan(legacy.profile).profileDigest);
  }
  for (const site of [
    { driver: 'openvpn', port: example.network.endpoint.port, transport: 'udp' },
    { driver: 'openvpn', port: example.domestic.ssh.port, transport: 'tcp' },
    { driver: 'openvpn', port: 443, transport: 'tcp' },
    { driver: 'openvpn', port: 0, transport: 'udp' },
    { driver: 'openvpn', port: 65536, transport: 'udp' },
    { driver: 'openvpn', port: 1194, transport: 'tcp;id' },
    { driver: 'openvpn', port: 1194, transport: 'udp', config: 'arbitrary' },
  ]) {
    const profile = structuredClone(example); profile.network.site = site;
    assert.equal(validateProfile(profile).valid, false, 'Invalid site option must fail before rendering');
  }
});

test('installation passes SSH credentials through real controllers and failure/retry never persists them', { skip: process.platform !== 'win32' }, async t => {
  const directory = await temporary(t), state = new BootstrapState(join(directory, 'console'));
  await state.initialize();
  const profile = structuredClone(example); profile.internal.dataDir = join(directory, 'runtime');
  await state.saveProfile(profile, 0);
  const saved = await state.profile(), runner = new PersistentTasks(state), observed = [];
  const adminPassword = 'flow-admin-secret-123456', sshPassword = 'flow-ssh-secret-123456';
  let config, installed = false, failRemote = true;
  const bundle = { coreDir: join(directory, 'core'), postgresDir: join(directory, 'postgres'), wireguardDir: join(directory, 'wg'), dnsDir: join(directory, 'dns'),
    packageRoot: join(directory, 'bundle'), manifestFile: join(directory, 'manifest.json'), packageManifestDigest: 'a'.repeat(64) };
  const runtime = new RuntimeController(state, runner, bundle, {
    verifyBundle: async () => true, verifyNetworkBundle: async () => true,
    operations: {
      prepareRuntime: async input => { observed.push(['prepare', input.adminPassword]); config = { schemaVersion: 1, profile: input.profile, pki: { certFile: 'cert', keyFile: 'key', caFile: 'ca' } }; return { configFile: join(profile.internal.dataDir, 'runtime.json') }; },
      ownedRuntimeConfig: async () => config,
      readStatus: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
      acquireRuntimeLock: async () => () => {}
    },
    networkOperations: {
      assertSitePortsAvailable: async () => {}, systemPeerTools: async () => {},
      prepareSiteNetwork: async () => ({ config, profileDigest: createPlan(saved.profile).profileDigest, network: {}, controlPublicKey: 'fixture-public-key' }),
      readPki: async () => 'fixture', prepareDomesticRelease: async () => ({}),
      installDomesticRelease: async (_profile, _release, options) => { observed.push(['remote', options.sshPassword]); if (failRemote) { failRemote = false; throw new Error(sshPassword); } return { status: 'installed' }; },
      installWindowsSiteNetwork: async () => ({ status: 'installed' }), enableSiteRuntime: async () => ({ status: 'enabled' })
    },
    serviceOperations: {
      prepareServiceCode: async () => ({ wireguardDir: bundle.wireguardDir, dnsDir: bundle.dnsDir, networkConfigDir: join(directory, 'managed-network') }),
      inspectInstalledWindowsService: async () => ({ installed, ready: installed, state: installed ? 'Running' : 'NotInstalled', owned: true }),
      installWindowsService: async () => { installed = true; config.serviceInstall = { schemaVersion: 1 }; return { status: 'passed', phase: 'service-ready' }; }
    }
  });
  await runtime.initialize();
  const preflight = new PreflightTasks(state, {
    local: async () => ({ status: 'passed', checks: [] }),
    domestic: async (_profile, options) => { observed.push(['preflight', options.sshPassword]); return { status: 'passed', checks: [] }; }
  }, runner);
  const installation = new InstallController(state, preflight, runtime);
  t.after(async () => { installation.beginClose(); runtime.beginClose(); await installation.settled(); await runtime.close(); });
  const body = { expectedRevision: 1, requestId: 'credential-flow-first', adminPassword, sshPassword };
  const first = await installation.submit(body); await installation.settled();
  assert.equal((await installation.snapshot()).status.phase, 'blocked');
  assert.equal((await installation.submit({ ...body, sshPassword: 'replacement-not-replayed' })).taskId, first.taskId);
  assert.equal(observed.filter(item => item[0] === 'remote').length, 1);
  await installation.submit({ expectedRevision: 1, requestId: 'credential-flow-retry', sshPassword }); await installation.settled();
  const view = await installation.snapshot(); assert.equal(view.status.phase, 'completed'); assert.equal(view.status.h2iReady, false);
  assert.equal(observed.filter(item => item[0] === 'prepare').length, 1);
  assert.ok(observed.filter(item => ['preflight', 'remote'].includes(item[0])).every(item => item[1] === sshPassword));
  const files = [];
  async function collect(parent) { for (const entry of await readdir(parent, { withFileTypes: true })) { const file = join(parent, entry.name); if (entry.isDirectory()) await collect(file); else files.push(await readFile(file, 'utf8')); } }
  await collect(join(directory, 'console'));
  const persisted = files.join('') + JSON.stringify(view);
  for (const value of [adminPassword, sshPassword, 'replacement-not-replayed', 'adminPassword', 'sshPassword']) assert.equal(persisted.includes(value), false);
});
