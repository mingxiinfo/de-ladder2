import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, createHash, createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { probeSshHost, runPasswordSsh, trustedSshKeys, sshFingerprint, sshHostName } from '../src/ssh-transport.mjs';
import { BootstrapState } from '../../launcher-bootstrap/src/state.mjs';
import { SshAccess } from '../../launcher-bootstrap/src/ssh-access.mjs';
const require = createRequire(import.meta.url), { Server, utils } = require('ssh2');
const example = JSON.parse(await readFile(new URL('../../launcher-bootstrap/examples/windows-internal.example.json', import.meta.url), 'utf8'));
const sshString = value => {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value), length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length); return Buffer.concat([length, bytes]);
};
function ed25519HostKey(privateKey = generateKeyPairSync('ed25519').privateKey) {
  // ssh2 1.17 keygen strips *all* leading zeroes from the SPKI BIT STRING,
  // occasionally shortening an Ed25519 public key to 31 bytes. Preserve the
  // native fixed-width JWK values; ssh2 does not accept Ed25519 PKCS8 PEM.
  const jwk = privateKey.export({ format: 'jwk' }), publicBytes = Buffer.from(jwk.x, 'base64url'), seed = Buffer.from(jwk.d, 'base64url');
  assert.equal(publicBytes.length, 32); assert.equal(seed.length, 32);
  const type = sshString('ssh-ed25519'), publicKey = Buffer.concat([type, sshString(publicBytes)]);
  const privateFields = Buffer.concat([Buffer.alloc(8), type, sshString(publicBytes), sshString(Buffer.concat([seed, publicBytes])), sshString('')]);
  const padding = Buffer.from(Array.from({ length: (8 - privateFields.length % 8) % 8 }, (_, i) => i + 1));
  const encoded = Buffer.concat([Buffer.from('openssh-key-v1\0'), sshString('none'), sshString('none'), sshString(''),
    Buffer.from([0, 0, 0, 1]), sshString(publicKey), sshString(Buffer.concat([privateFields, padding]))]).toString('base64');
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${encoded.match(/.{1,64}/g).join('\n')}\n-----END OPENSSH PRIVATE KEY-----\n`;
}
async function fixture(t, { hostKeys = [ed25519HostKey()] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'launcher-ssh-'));
  const parsed = [].concat(utils.parseKey(hostKeys[0]))[0], key = parsed.getPublicSSH(); let authentications = 0, commands = 0;
  const server = new Server({ hostKeys }, client => {
    client.on('error', () => {});
    client.on('authentication', ctx => { authentications++; if (ctx.method === 'password' && ctx.password === 'fixture-only') ctx.accept(); else ctx.reject(); });
    client.on('ready', () => client.on('session', accept => accept().on('exec', (acceptExec, _reject, info) => {
      commands++; assert.equal(info.command, 'sh -s'); const stream = acceptExec();
      stream.on('data', () => {}); stream.on('end', () => { stream.write('fixture-ok\n'); stream.exit(0); stream.end(); });
    })));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const profile = structuredClone(example); Object.assign(profile.domestic.ssh, { host: '127.0.0.1', port: server.address().port, knownHostsFile: join(directory, 'known_hosts') });
  const trust = async () => writeFile(profile.domestic.ssh.knownHostsFile, `${sshHostName(profile.domestic.ssh)} ${parsed.type} ${key.toString('base64')}\n`);
  return { directory, profile, key, trust, counts: () => ({ authentications, commands }) };
}
test('host probe exposes a fingerprint without authenticating; password execution requires the matching pin', async t => {
  const f = await fixture(t);
  const probe = await probeSshHost(f.profile);
  assert.equal(probe.fingerprint, sshFingerprint(f.key)); assert.equal(probe.trusted, false);
  assert.deepEqual(f.counts(), { authentications: 0, commands: 0 });
  await assert.rejects(runPasswordSsh(f.profile, { input: 'fixture' }, 'fixture-only'), /指纹/);
  await f.trust(); assert.equal((await probeSshHost(f.profile)).trusted, true);
  const result = await runPasswordSsh(f.profile, { input: 'fixture' }, 'fixture-only');
  assert.equal(result.exitCode, 0); assert.equal(result.stdout, 'fixture-ok\n');
  const failed = await runPasswordSsh(f.profile, { input: 'fixture' }, 'wrong-fixture');
  assert.equal(failed.error, 'authentication-failed'); assert.equal(f.counts().commands, 1);
});
test('revoked host and a changed key never receive a password or remote script', async t => {
  const f = await fixture(t); await f.trust();
  await writeFile(f.profile.domestic.ssh.knownHostsFile, `@revoked ${sshHostName(f.profile.domestic.ssh)} ssh-ed25519 ${f.key.toString('base64')}\n`);
  assert.equal((await probeSshHost(f.profile)).revoked, true);
  await assert.rejects(runPasswordSsh(f.profile, {}, 'fixture-only'), /指纹/);
  const other = [].concat(utils.parseKey(ed25519HostKey()))[0].getPublicSSH();
  await writeFile(f.profile.domestic.ssh.knownHostsFile, `${sshHostName(f.profile.domestic.ssh)} ssh-ed25519 ${other.toString('base64')}\n`);
  assert.equal((await probeSshHost(f.profile)).changed, true);
  const result = await runPasswordSsh(f.profile, {}, 'fixture-only'); assert.ok(result.error);
  assert.deepEqual(f.counts(), { authentications: 0, commands: 0 });
});
test('hashed known_hosts names and explicit GUI confirmation preserve trust without recording credentials', async t => {
  const f = await fixture(t), salt = Buffer.alloc(20, 2);
  const value = createHmac('sha1', salt).update(sshHostName(f.profile.domestic.ssh)).digest('base64');
  await writeFile(f.profile.domestic.ssh.knownHostsFile, `|1|${salt.toString('base64')}|${value} ssh-ed25519 ${f.key.toString('base64')}\n`);
  assert.equal((await trustedSshKeys(f.profile)).keys.length, 1);
  f.profile.domestic.ssh.knownHostsFile = join(f.directory, 'new-hosts');
  const state = new BootstrapState(join(f.directory, 'state')); await state.initialize(); await state.saveProfile(f.profile, 0);
  const access = new SshAccess(state, { saveProfile: (...args) => state.saveProfile(...args) });
  const inspected = await access.inspect({ expectedRevision: 1 });
  const saved = await access.trust({ expectedRevision: 1, fingerprint: inspected.fingerprint });
  assert.equal(saved.revision, 2); assert.equal(saved.trusted, true);
  assert.equal((await probeSshHost(saved.profile)).trusted, true);
  await assert.rejects(access.trust({ expectedRevision: 1, fingerprint: inspected.fingerprint }), /配置已变化/);
  assert.deepEqual(f.counts(), { authentications: 0, commands: 0 });
});

test('wildcard revoked entries override an exact trusted pin before password authentication', async t => {
  const f = await fixture(t), name = sshHostName(f.profile.domestic.ssh), record = `ssh-ed25519 ${f.key.toString('base64')}`;
  for (const pattern of ['*', '[127.0.0.?]:*', 'unrelated.example,[127.0.0.1]:*', '*,![192.0.2.*]:*']) {
    await writeFile(f.profile.domestic.ssh.knownHostsFile, `${name} ${record}\n@revoked ${pattern} ${record}\n`);
    const probe = await probeSshHost(f.profile);
    assert.equal(probe.revoked, true, pattern); assert.equal(probe.trusted, false, pattern);
    assert.ok((await runPasswordSsh(f.profile, { input: 'must-not-execute' }, 'fixture-only')).error, pattern);
  }
  assert.deepEqual(f.counts(), { authentications: 0, commands: 0 });
});

test('a negated host pattern excludes a revoked entry regardless of list order', async t => {
  const f = await fixture(t), name = sshHostName(f.profile.domestic.ssh), record = `ssh-ed25519 ${f.key.toString('base64')}`;
  for (const pattern of [`*,!${name}`, `!${name},*`, '*,![127.0.0.?]:*']) {
    await writeFile(f.profile.domestic.ssh.knownHostsFile, `${name} ${record}\n@revoked ${pattern} ${record}\n`);
    const probe = await probeSshHost(f.profile);
    assert.equal(probe.revoked, false, pattern); assert.equal(probe.trusted, true, pattern);
  }
  assert.deepEqual(f.counts(), { authentications: 0, commands: 0 });
  assert.equal((await runPasswordSsh(f.profile, { input: 'fixture' }, 'fixture-only')).exitCode, 0);
});

test('negated known_hosts patterns cannot become password pins and broad positive patterns do not enroll hosts', async t => {
  const f = await fixture(t), name = sshHostName(f.profile.domestic.ssh), record = `ssh-ed25519 ${f.key.toString('base64')}`;
  for (const pattern of [`${name},!${name}`, `!${name},${name}`, `${name},![127.0.0.?]:*`, '*', '[127.0.0.?]:*']) {
    await writeFile(f.profile.domestic.ssh.knownHostsFile, `${pattern} ${record}\n`);
    assert.equal((await trustedSshKeys(f.profile)).keys.length, 0, pattern);
    assert.equal((await probeSshHost(f.profile)).trusted, false, pattern);
    await assert.rejects(runPasswordSsh(f.profile, {}, 'fixture-only'), /指纹/);
  }
  await writeFile(f.profile.domestic.ssh.knownHostsFile, `${name},![192.0.2.*]:* ${record}\n`);
  assert.equal((await probeSshHost(f.profile)).trusted, true);
  assert.deepEqual(f.counts(), { authentications: 0, commands: 0 });
});

test('hashed revocation overrides a matching exact host pin', async t => {
  const f = await fixture(t), name = sshHostName(f.profile.domestic.ssh), salt = Buffer.alloc(20, 7);
  const digest = createHmac('sha1', salt).update(name).digest('base64'), record = `ssh-ed25519 ${f.key.toString('base64')}`;
  await writeFile(f.profile.domestic.ssh.knownHostsFile, `${name} ${record}\n@revoked |1|${salt.toString('base64')}|${digest} ${record}\n`);
  assert.equal((await probeSshHost(f.profile)).revoked, true);
  assert.ok((await runPasswordSsh(f.profile, {}, 'fixture-only')).error);
  assert.deepEqual(f.counts(), { authentications: 0, commands: 0 });
});

test('an existing RSA pin takes precedence when the server also offers a new Ed25519 host key', async t => {
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }), ed25519 = ed25519HostKey();
  const f = await fixture(t, { hostKeys: [rsa, ed25519] }); await f.trust();
  const probe = await probeSshHost(f.profile);
  assert.equal(probe.algorithm, 'ssh-rsa'); assert.equal(probe.fingerprint, sshFingerprint(f.key));
  assert.equal(probe.trusted, true); assert.equal(probe.changed, false);
  assert.deepEqual(f.counts(), { authentications: 0, commands: 0 });
  const result = await runPasswordSsh(f.profile, { input: 'fixture' }, 'fixture-only');
  assert.equal(result.exitCode, 0); assert.equal(result.stdout, 'fixture-ok\n');
});

test('Ed25519 fixture preserves a leading zero public-key byte and completes a pinned handshake', async t => {
  // Deterministic disposable seed, generated in memory; no private key file or
  // retry-until-success loop. This public key starts with the problematic 0x00.
  const seed = createHash('sha256').update('ssh-fixture-leading-zero:408').digest();
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
  const publicBytes = Buffer.from(privateKey.export({ format: 'jwk' }).x, 'base64url');
  assert.equal(publicBytes[0], 0); assert.equal(publicBytes.length, 32);
  const f = await fixture(t, { hostKeys: [ed25519HostKey(privateKey)] });
  assert.deepEqual(f.key.subarray(-32), publicBytes);
  await f.trust(); assert.equal((await probeSshHost(f.profile)).trusted, true);
  assert.equal((await runPasswordSsh(f.profile, { input: 'fixture' }, 'fixture-only')).exitCode, 0);
});
