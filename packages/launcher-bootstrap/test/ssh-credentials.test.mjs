import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile, link, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { SshCredentials } from '../src/ssh-credentials.mjs';

const example = JSON.parse(await readFile(new URL('../examples/windows-internal.example.json', import.meta.url), 'utf8'));
const secret = 'fixture-SSH-汉字-"$(not-a-command)\n-only';

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'qp-tunnel-credentials-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = randomBytes(32), calls = [];
  const run = async invocation => {
    assert.equal(invocation.shell, false);
    assert.equal(invocation.args.includes(secret), false);
    assert.equal(invocation.args.join(' ').includes(Buffer.from(secret).toString('base64')), false);
    const payload = JSON.parse(invocation.input);
    calls.push(payload.action);
    if (payload.action === 'probe') return { exitCode: 0, stdout: 'ok' };
    if (payload.action === 'protect') {
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(payload.entropy));
      const value = Buffer.concat([cipher.update(Buffer.from(payload.data, 'base64')), cipher.final()]);
      return { exitCode: 0, stdout: Buffer.concat([iv, cipher.getAuthTag(), value]).toString('base64') };
    }
    const ciphertext = Buffer.from(payload.data, 'base64'), cipher = createDecipheriv('aes-256-gcm', key, ciphertext.subarray(0, 12));
    cipher.setAAD(Buffer.from(payload.entropy)); cipher.setAuthTag(ciphertext.subarray(12, 28));
    return { exitCode: 0, stdout: Buffer.concat([cipher.update(ciphertext.subarray(28)), cipher.final()]).toString('base64') };
  };
  return { directory, calls, run, store: new SshCredentials(directory, { platform: 'win32', run, ...options }) };
}

test('saved SSH passwords survive reopening as ciphertext and are never returned by status', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.store.status(example), { available: true, saved: false, clearable: false, provider: 'windows-dpapi' });
  assert.equal((await f.store.save(example, secret)).saved, true);
  const bytes = await readFile(join(f.directory, 'ssh-credential.json'), 'utf8');
  assert.equal(bytes.includes(secret), false); assert.equal(bytes.includes(Buffer.from(secret).toString('base64')), false);
  assert.deepEqual((await readdir(f.directory)).sort(), ['ssh-credential.json']);
  const reopened = new SshCredentials(f.directory, { platform: 'win32', run: f.run });
  const status = await reopened.status(example);
  assert.deepEqual(Object.keys(status).sort(), ['available', 'clearable', 'provider', 'saved']);
  assert.equal(status.saved, true); assert.equal(status.clearable, true);
  assert.equal(await reopened.read(example), secret);
  await reopened.status(example); await reopened.status(example);
  assert.equal(f.calls.filter(action => action === 'probe').length, 2);
});

test('host, user, port and deployment changes cannot reuse the old target password', async t => {
  const f = await fixture(t); await f.store.save(example, secret);
  for (const change of [p => { p.deploymentId = 'another-deployment'; }, p => { p.domestic.ssh.host = 'different.example'; },
    p => { p.domestic.ssh.port = 2222; }, p => { p.domestic.ssh.user = 'anotheruser'; }]) {
    const profile = structuredClone(example); change(profile);
    const status = await f.store.status(profile);
    assert.equal(status.saved, false); assert.equal(status.clearable, true);
    assert.equal(await f.store.read(profile), null);
  }
  assert.equal(f.calls.filter(action => action === 'unprotect').length, 0);
  const trusted = structuredClone(example); trusted.domestic.ssh.knownHostsFile = 'C:\\fixture\\trusted.txt';
  assert.equal(await f.store.read(trusted), secret);
  const cleared = await f.store.clear(); assert.equal(cleared.saved, false); assert.equal(cleared.clearable, false);
  assert.equal(await f.store.read(example), null);
  assert.deepEqual(await readdir(f.directory), []);
});

test('unsupported or unavailable OS storage never falls back to plaintext', async t => {
  const f = await fixture(t, { platform: 'linux' });
  assert.equal((await f.store.status(example)).available, false);
  await assert.rejects(f.store.save(example, secret), /安全密码存储/);
  assert.equal(await f.store.read(example), null);
  assert.deepEqual(f.calls, []); assert.deepEqual(await readdir(f.directory), []);
  const unavailable = new SshCredentials(f.directory, { platform: 'win32', run: async () => { throw new Error(secret); } });
  const status = await unavailable.status(example);
  assert.equal(status.available, false); assert.equal(JSON.stringify(status).includes(secret), false);
  await assert.rejects(unavailable.save(example, secret), error => !error.message.includes(secret));
  assert.deepEqual(await readdir(f.directory), []);
  await writeFile(join(f.directory, 'ssh-credential.json'), 'damaged-ciphertext-fixture');
  assert.equal((await unavailable.status(example)).clearable, true);
  assert.equal((await f.store.status(example)).clearable, true);
  assert.equal((await unavailable.clear()).clearable, false);
});

test('failed encryption preserves the previous credential and private child errors are redacted', async t => {
  const f = await fixture(t); await f.store.save(example, secret);
  const before = await readFile(join(f.directory, 'ssh-credential.json'), 'utf8');
  const failed = new SshCredentials(f.directory, { platform: 'win32', run: async invocation => {
    if (JSON.parse(invocation.input).action === 'probe') return { exitCode: 0, stdout: 'ok' };
    return { exitCode: 1, stdout: secret, stderr: secret };
  } });
  await assert.rejects(failed.save(example, 'replacement-fixture'), error => error.status === 409 && !error.message.includes(secret));
  await assert.rejects(failed.read(example), error => error.status === 409 && !error.message.includes(secret));
  assert.equal(await readFile(join(f.directory, 'ssh-credential.json'), 'utf8'), before);
  assert.equal(await f.store.read(example), secret);
});

test('corrupt or linked credential records fail closed, and explicit clear can remove corrupt regular files', async t => {
  const f = await fixture(t), file = join(f.directory, 'ssh-credential.json');
  await writeFile(file, JSON.stringify({ password: secret }));
  const status = await f.store.status(example);
  assert.equal(status.saved, false); assert.equal(status.clearable, true); assert.match(status.reason, /损坏/); assert.equal(JSON.stringify(status).includes(secret), false);
  await assert.rejects(f.store.read(example), /损坏/);
  await assert.rejects(f.store.save(example, 'replacement-fixture'), /损坏/);
  await f.store.clear(); await f.store.save(example, secret);
  const another = join(f.directory, 'linked-record.json'); await link(file, another);
  assert.equal((await f.store.status(example)).clearable, false);
  await assert.rejects(f.store.read(example), /不安全/);
  await assert.rejects(f.store.clear(), /不安全/);
  await unlink(another); await f.store.clear();
});

test('Windows DPAPI CurrentUser actually round-trips a fixture and rejects ciphertext bound to another target', { skip: process.platform !== 'win32' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'qp-tunnel-dpapi-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new SshCredentials(directory);
  assert.equal((await store.status(example)).available, true);
  await store.save(example, secret);
  const reopened = new SshCredentials(directory);
  assert.equal(await reopened.read(example), secret);
  const record = JSON.parse(await readFile(join(directory, 'ssh-credential.json'), 'utf8'));
  const other = structuredClone(example); other.domestic.ssh.host = 'other.example';
  await reopened.save(other, 'other-target-fixture');
  const otherRecord = JSON.parse(await readFile(join(directory, 'ssh-credential.json'), 'utf8'));
  // Even after metadata is altered, DPAPI entropy still binds the original target.
  record.targetDigest = otherRecord.targetDigest;
  await writeFile(join(directory, 'ssh-credential.json'), JSON.stringify(record));
  await assert.rejects(reopened.read(other), /安全密码存储/);
  await reopened.clear(); assert.deepEqual(await readdir(directory), []);
});
