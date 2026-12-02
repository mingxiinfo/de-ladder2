import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startBootstrapServer } from '../src/server.mjs';
import { findBootstrapInstance, main } from '../src/cli.mjs';
import { acquireStateLock } from '../src/state.mjs';

async function directory(t) {
  const value = await mkdtemp(join(tmpdir(), 'launcher-instance-test-'));
  t.after(() => rm(value, { recursive: true, force: true })); return value;
}
async function fixture(t, options = {}) {
  const stateDir = await directory(t), app = await startBootstrapServer({ stateDir, port: 0, ...options });
  t.after(() => app.close()); return { app, stateDir };
}
async function listen(t, handle) {
  const server = createServer(handle); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { server, port: server.address().port, url: `http://127.0.0.1:${server.address().port}` };
}

test('public identity is local read-only metadata and never exposes API token, profile or probe key', async t => {
  const { app, stateDir } = await fixture(t, { developmentMode: 'source' });
  const response = await fetch(`${app.url}/api/instance`), body = await response.json();
  assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(body.instance.product, 'qpjoy.launcher.bootstrap');
  assert.equal(body.instance.developmentMode, 'source');
  assert.equal(body.instance.pid, process.pid); assert.equal(body.instance.url, app.url);
  assert.equal(typeof body.instance.sourceRoot, 'string'); assert.match(body.instance.version, /^\d+\.\d+\.\d+/);
  const record = JSON.parse(await readFile(join(stateDir, 'console-instance.json'), 'utf8'));
  for (const privateValue of [app.token, record.probeKey, 'profile', 'token', 'probeKey']) assert.equal(JSON.stringify(body).includes(privateValue), false);
  assert.equal((await fetch(`${app.url}/api/state`)).status, 401);
  const state = await (await fetch(`${app.url}/api/state`, { headers: { Authorization: `Bearer ${app.token}` } })).json();
  assert.deepEqual(state.instance, body.instance);
  assert.equal((await fetch(`${app.url}/api/instance?challenge=bad`)).status, 400);
  assert.equal((await fetch(`${app.url}/api/instance`, { headers: { Origin: 'https://foreign.example' } })).status, 403);
  assert.equal((await fetch(`${app.url}/api/instance`, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  const status = await new Promise((resolve, reject) => {
    const req = request(`${app.url}/api/instance`, { headers: { Host: 'foreign.example' } }, result => { result.resume(); resolve(result.statusCode); });
    req.on('error', reject); req.end();
  });
  assert.equal(status, 403);
});

test('discovery verifies the live endpoint and finds a state owner on its actual port', async t => {
  const { app, stateDir } = await fixture(t);
  assert.deepEqual(await findBootstrapInstance({ port: app.server.address().port }), app.instance);
  assert.deepEqual(await findBootstrapInstance({ stateDir, port: 0 }), app.instance);
  await assert.rejects(main(['serve', '--port', '0', '--state-dir', stateDir]), error => {
    assert.equal(error.code, 'BOOTSTRAP_ALREADY_RUNNING');
    assert.ok(error.message.includes(app.instance.sourceRoot)); assert.ok(error.message.includes(app.instance.version));
    assert.ok(error.message.includes(app.url)); assert.ok(error.message.includes('Ctrl+C'));
    assert.equal(error.message.includes(app.token), false); return true;
  });
  assert.equal((await fetch(`${app.url}/api/instance`)).status, 200, 'Discovery never stops the current process');
  await app.close();
  await assert.rejects(access(join(stateDir, 'console-instance.json')), { code: 'ENOENT' });
  assert.equal(await findBootstrapInstance({ stateDir, port: 0 }), null);
});

test('HTTP branding and matching metadata without the local challenge secret cannot impersonate Launcher', async t => {
  const { app } = await fixture(t), fakeDirectory = await directory(t); let claimed;
  const fake = await listen(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ instance: claimed, challenge: new URL(req.url, 'http://localhost').searchParams.get('challenge'), proof: '0'.repeat(64) }));
  });
  claimed = { ...app.instance, url: fake.url, stateDir: fakeDirectory };
  await writeFile(join(fakeDirectory, 'console-instance.json'), JSON.stringify({ instance: claimed, probeKey: randomBytes(32).toString('hex') }));
  assert.equal(await findBootstrapInstance({ port: fake.port, stateDir: fakeDirectory }), null);
  const unknown = await listen(t, (_req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<h1>Launcher</h1>'); });
  assert.equal(await findBootstrapInstance({ port: unknown.port }), null);
  await assert.rejects(main(['serve', '--port', String(unknown.port), '--state-dir', join(fakeDirectory, 'separate-state')]), { code: 'BOOTSTRAP_PORT_OCCUPIED' });
  assert.equal((await fetch(unknown.url)).status, 200);
});

test('identity probe bounds stalled listeners and never follows redirects or reads network paths', async t => {
  const { app } = await fixture(t);
  const redirect = await listen(t, (_req, res) => { res.writeHead(302, { Location: `${app.url}/api/instance` }); res.end(); });
  assert.equal(await findBootstrapInstance({ port: redirect.port }), null);
  const stalled = await listen(t, () => {}), before = Date.now();
  assert.equal(await findBootstrapInstance({ port: stalled.port }), null);
  assert.ok(Date.now() - before < 4000);
  const untrusted = await listen(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ instance: { ...app.instance, url: untrusted.url, stateDir: '\\\\remote\\share' }, challenge: new URL(req.url, 'http://localhost').searchParams.get('challenge'), proof: '0'.repeat(64) }));
  });
  assert.equal(await findBootstrapInstance({ port: untrusted.port }), null);
});

test('exclusive state ownership survives port changes and a restart preserves saved deployment data', async t => {
  const { app, stateDir } = await fixture(t);
  await assert.rejects(startBootstrapServer({ stateDir, port: 0 }), { code: 'BOOTSTRAP_LOCKED' });
  const example = JSON.parse(await readFile(new URL('../examples/windows-internal.example.json', import.meta.url), 'utf8'));
  await app.state.saveProfile(example, 0);
  const saved = await readFile(join(stateDir, 'profile.json'), 'utf8');
  await app.close();
  const replacement = await startBootstrapServer({ stateDir, port: 0, developmentMode: 'bundle' });
  t.after(() => replacement.close());
  assert.equal(replacement.instance.developmentMode, 'bundle');
  assert.notEqual(replacement.instance.instanceId, app.instance.instanceId);
  assert.equal(await readFile(join(stateDir, 'profile.json'), 'utf8'), saved);
});

test('occupied port releases the attempted state lock without replacing another descriptor', async t => {
  const { app } = await fixture(t), stateDir = await directory(t);
  const marker = join(stateDir, 'console-instance.json'); await writeFile(marker, 'stale-owned-test-record');
  await assert.rejects(startBootstrapServer({ stateDir, port: app.server.address().port }), { code: 'EADDRINUSE' });
  assert.equal(await readFile(marker, 'utf8'), 'stale-owned-test-record');
  const unlock = await acquireStateLock(stateDir); await unlock();
  await assert.rejects(startBootstrapServer({ stateDir, port: 0, developmentMode: 'invalid' }), /开发模式/);
});
