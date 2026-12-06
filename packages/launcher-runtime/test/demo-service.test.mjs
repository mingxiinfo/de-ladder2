import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { createDemoService } from '../src/demo-service.mjs';

const get = (url, options = {}) => new Promise((resolve, reject) => {
  const req = request(url, { agent: false, ...options }, response => {
    const chunks = []; response.on('data', chunk => chunks.push(chunk));
    response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString() }));
  });
  req.on('error', reject); req.end(options.body);
});

test('Demo serves a real loopback HTTP upstream and health receipt without reflecting credentials', async t => {
  const demo = createDemoService(); t.after(() => demo.stop());
  assert.equal(demo.status().running, false);
  const state = await demo.start();
  assert.equal(state.host, '127.0.0.1'); assert.ok(state.port > 0);
  const page = await get(state.url + '?token=query-secret&payload=%3Cscript%3Einjected%3C/script%3E', { headers: { authorization: 'Bearer header-secret', cookie: 'session=cookie-secret', host: 'host-secret.example', 'x-forwarded-for': 'forwarded-secret', 'x-forwarded-host': 'forwarded-host-secret' } });
  assert.equal(page.status, 200); assert.match(page.body, /连接成功/); assert.doesNotMatch(page.body, new RegExp(state.instanceId));
  assert.doesNotMatch(page.body, /query-secret|header-secret|cookie-secret|host-secret|forwarded-secret|injected/);
  assert.equal(page.headers['cache-control'], 'no-store'); assert.match(page.headers['content-security-policy'], /default-src 'none'/);
  const health = await get(state.healthUrl + '?password=query-secret');
  const value = JSON.parse(health.body);
  assert.equal(value.ok, true); assert.equal(value.instanceId, state.instanceId); assert.equal(value.service, 'qp-tunnel-demo');
  assert.deepEqual(value.listening, { host: '127.0.0.1', port: state.port });
  assert.equal(value.request.localPort, state.port); assert.equal(value.request.path, '/healthz');
  assert.doesNotMatch(health.body, /query-secret/);
  const head = await get(state.healthUrl, { method: 'HEAD' }); assert.equal(head.status, 200); assert.equal(head.body, '');
  const post = await get(state.url, { method: 'POST', body: 'body-secret' }); assert.equal(post.status, 405); assert.doesNotMatch(post.body, /body-secret/);
  const missing = await get(state.url + 'path-secret'); assert.equal(missing.status, 404); assert.doesNotMatch(missing.body, /path-secret/);
});

test('minimal Demo keeps the horse, title and address without diagnostic clutter or external resources', async t => {
  const demo = createDemoService(); t.after(() => demo.stop());
  const state = await demo.start(), page = await get(state.url);
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(Number(page.headers['content-length']), Buffer.byteLength(page.body));
  assert.ok(Buffer.byteLength(page.body) < 24 * 1024, 'The built-in page must remain lightweight');
  const scripts = [...page.body.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  const hash = createHash('sha256').update(scripts[0][1]).digest('base64');
  assert.equal(page.headers['content-security-policy'], `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
  assert.equal(page.headers['referrer-policy'], 'no-referrer'); assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.match(page.body, /<html lang="zh-CN">/); assert.match(page.body, /<title>连接成功 · QP Tunnel Demo<\/title>/);
  assert.match(page.body, /role="img" aria-labelledby="horse-title horse-description"/);
  assert.match(page.body, /<title id="horse-title">奔跑的青鬃<\/title>/);
  assert.match(page.body, /@media\(prefers-reduced-motion:reduce\)\{\.scene \*\{animation:none!important\}/);
  assert.match(page.body, /type="checkbox" id="pause-motion"/); assert.match(page.body, /for="pause-motion"/);
  assert.match(page.body, /\.motion-toggle:checked~\.scene \*\{animation-play-state:paused\}/);
  assert.match(page.body, new RegExp(`127\\.0\\.0\\.1:${state.port}`));
  assert.match(page.body, /<h1>连接成功<\/h1>/);
  assert.doesNotMatch(page.body, /本机监听地址|本次请求|实例标识|查看健康检查|YOUR CONNECTION|<details|<footer|<small|<dl/);
  assert.doesNotMatch(page.body, /<(?:iframe|object|embed|form|img|link)\b|\bon\w+\s*=|@import/i);
  // Inline SVG gradients are local fragments; no image/font/script or tracking request is needed.
  assert.equal([...page.body.matchAll(/(?:href|src)="([^"]+)"/g)].length, 0);
  for (const [, reference] of page.body.matchAll(/url\(([^)]+)\)/g)) assert.match(reference, /^#[a-z][a-z0-9-]*$/);
  const head = await get(state.url, { method: 'HEAD' });
  assert.equal(head.status, 200); assert.equal(head.body, ''); assert.ok(Number(head.headers['content-length']) > 0);
  const missing = await get(state.url + '%3Cscript%3Epath-secret');
  assert.equal(missing.status, 404); assert.doesNotMatch(missing.body, /path-secret|script/);
});

test('address uses only the browser hostname and effective port, including default ports and IPv6', async t => {
  const demo = createDemoService(); t.after(() => demo.stop());
  const state = await demo.start(), page = await get(state.url);
  const script = page.body.match(/<script>([\s\S]*?)<\/script>/)[1];
  for (const [protocol, hostname, port, expected] of [
    ['https:', 'demo.example.test', '3001', 'demo.example.test:3001'],
    ['http:', '203.0.113.10', '', '203.0.113.10:80'],
    ['https:', 'demo.example.test', '', 'demo.example.test:443'],
    ['http:', '[::1]', '18080', '[::1]:18080'],
    ['https:', 'xn--bcher-kva.example', '', 'xn--bcher-kva.example:443']
  ]) {
    const address = { textContent: '', setAttribute(name, value) { assert.equal(name, 'aria-label'); this.label = value; } };
    const location = { protocol, hostname, port };
    for (const secret of ['href', 'search', 'hash', 'username', 'password', 'pathname']) Object.defineProperty(location, secret, { get() { throw new Error(`Must not read ${secret}`); } });
    runInNewContext(script, { location, document: { getElementById(id) { assert.equal(id, 'demo-address'); return address; } } });
    assert.equal(address.textContent, expected); assert.equal(address.label, '当前访问地址');
  }
});

test('Demo serializes start/stop, closes the socket, and gets a fresh instance on restart', async () => {
  const demo = createDemoService();
  const [first, same] = await Promise.all([demo.start(), demo.start()]);
  assert.equal(first.instanceId, same.instanceId); assert.equal(first.port, same.port);
  await assert.rejects(demo.start({ port: first.port === 65535 ? 65534 : first.port + 1 }), { code: 'DEMO_ALREADY_RUNNING' });
  const stopped = await demo.stop(); assert.equal(stopped.running, false); assert.equal(stopped.instanceId, null);
  await assert.rejects(get(first.url));
  try {
    const second = await demo.start({ port: first.port });
    assert.equal(second.port, first.port); assert.notEqual(second.instanceId, first.instanceId);
    assert.equal((await get(second.healthUrl)).status, 200);
  } finally { await demo.stop(); }
  assert.equal((await demo.stop()).running, false);
});

test('Demo rejects invalid and occupied ports without adopting another service', async t => {
  for (const port of [-1, 65536, 1.2, '8080']) assert.throws(() => createDemoService({ port }), { code: 'DEMO_PORT_INVALID' });
  const occupied = createServer();
  await new Promise(resolve => occupied.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => occupied.close(resolve)));
  const demo = createDemoService(); t.after(() => demo.stop());
  assert.throws(() => demo.start({ port: '8080' }), { code: 'DEMO_PORT_INVALID' });
  await assert.rejects(demo.start({ port: occupied.address().port }), { code: 'DEMO_PORT_IN_USE' });
  assert.equal(demo.status().running, false);
  assert.equal((await demo.start()).running, true);
});

test('Demo changes a running port, preserves a same-port request and closes each retired listener', async t => {
  const demo = createDemoService(); t.after(() => demo.stop());
  const first = await demo.start();
  assert.deepEqual(await demo.restart({ port: first.port }), first);
  const automatic = await demo.restart({ port: 0 });
  assert.notEqual(automatic.port, first.port); assert.notEqual(automatic.instanceId, first.instanceId);
  assert.equal(JSON.parse((await get(automatic.healthUrl)).body).instanceId, automatic.instanceId);
  await assert.rejects(get(first.url));
  // The old port is released, so it can now be explicitly selected again.
  const selected = await demo.restart({ port: first.port });
  assert.equal(selected.port, first.port); assert.notEqual(selected.instanceId, automatic.instanceId);
  assert.equal(JSON.parse((await get(selected.healthUrl)).body).request.localPort, first.port);
  await assert.rejects(get(automatic.url));
  const before = demo.status(); assert.deepEqual(await demo.restart({ port: first.port }), before);
  await demo.stop(); await assert.rejects(get(selected.url));
  const afterStop = await demo.restart({ port: first.port });
  assert.equal(afterStop.port, first.port); assert.notEqual(afterStop.instanceId, selected.instanceId);
});

test('invalid or occupied replacement ports leave the current Demo available and unchanged', async t => {
  const occupied = createServer();
  await new Promise(resolve => occupied.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => occupied.close(resolve)));
  const demo = createDemoService(); t.after(() => demo.stop());
  const first = await demo.start();
  for (const port of [-1, 65536, 1.2, '8080', null, true]) {
    assert.throws(() => demo.restart({ port }), { code: 'DEMO_PORT_INVALID' });
    assert.deepEqual(demo.status(), first);
  }
  await assert.rejects(demo.restart({ port: occupied.address().port }), { code: 'DEMO_PORT_IN_USE' });
  assert.deepEqual(demo.status(), first);
  assert.equal(JSON.parse((await get(first.healthUrl)).body).instanceId, first.instanceId);
  assert.equal(occupied.listening, true);
  const replacement = await demo.restart({ port: 0 });
  assert.equal((await get(replacement.healthUrl)).status, 200);
  await assert.rejects(get(first.url));
});

test('queued port changes and stop release every listener without resurrecting a Demo', async t => {
  const demo = createDemoService(); t.after(() => demo.stop());
  const first = await demo.start();
  const [second, third, stopped] = await Promise.all([demo.restart({ port: 0 }), demo.restart({ port: 0 }), demo.stop()]);
  assert.notEqual(second.instanceId, third.instanceId); assert.notEqual(second.port, third.port);
  assert.equal(stopped.running, false); assert.equal(demo.status().running, false);
  for (const state of [first, second, third]) await assert.rejects(get(state.url));
});

test('staged port changes serve independent receipts while preserving the active Demo until commit', async t => {
  const demo = createDemoService(); t.after(() => demo.stop());
  const first = await demo.start(), change = await demo.stage({ port: 0 }), next = change.status();
  assert.equal(demo.status().port, first.port); assert.notEqual(next.port, first.port);
  const oldReceipt = JSON.parse((await get(first.healthUrl)).body), newReceipt = JSON.parse((await get(next.healthUrl)).body);
  assert.equal(oldReceipt.instanceId, first.instanceId); assert.equal(oldReceipt.listening.port, first.port);
  assert.equal(newReceipt.instanceId, next.instanceId); assert.equal(newReceipt.listening.port, next.port);
  assert.equal(demo.status().requests, 1); assert.equal(change.status().requests, 1);
  for (const operation of [() => demo.stage({ port: 0 }), () => demo.restart({ port: 0 }), () => demo.start()]) {
    await assert.rejects(operation(), { code: 'DEMO_CHANGE_PENDING' });
  }
  const committed = await change.commit(); assert.equal(committed.instanceId, next.instanceId);
  await assert.rejects(get(first.url)); assert.equal((await get(next.url)).status, 200);
  assert.equal((await change.commit()).instanceId, next.instanceId);
  await assert.rejects(change.rollback(), { code: 'DEMO_STAGE_INVALID' });
});

test('staged rollback and failed binding retain the old listener; same-port staging does not recreate it', async t => {
  const demo = createDemoService(); t.after(() => demo.stop());
  const first = await demo.start(), occupied = createServer();
  await new Promise(resolve => occupied.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => occupied.close(resolve)));
  await assert.rejects(demo.stage({ port: occupied.address().port }), { code: 'DEMO_PORT_IN_USE' });
  assert.equal(demo.status().instanceId, first.instanceId);
  const change = await demo.stage({ port: 0 }), next = change.status();
  assert.equal((await change.rollback()).instanceId, first.instanceId);
  assert.equal((await change.rollback()).instanceId, first.instanceId);
  await assert.rejects(change.commit(), { code: 'DEMO_STAGE_INVALID' });
  await assert.rejects(get(next.url)); assert.equal((await get(first.url)).status, 200);
  const same = await demo.stage({ port: first.port });
  assert.equal(same.status().instanceId, first.instanceId);
  assert.equal((await same.commit()).instanceId, first.instanceId);
});

test('stop closes both staged and active listeners, and a cancelled transaction cannot restart either', async t => {
  const demo = createDemoService(); t.after(() => demo.stop());
  const first = await demo.start(), change = await demo.stage({ port: 0 }), next = change.status();
  assert.equal((await demo.stop()).running, false);
  for (const state of [first, next]) await assert.rejects(get(state.url));
  await assert.rejects(change.commit(), { code: 'DEMO_STAGE_INVALID' });
  assert.equal((await change.rollback()).running, false);
  const fresh = await demo.stage({ port: first.port });
  assert.equal(demo.status().running, false); assert.equal((await get(fresh.status().url)).status, 200);
  await fresh.rollback(); await assert.rejects(get(first.url));
});
