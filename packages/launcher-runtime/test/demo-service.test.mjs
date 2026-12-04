import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createServer } from 'node:net';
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
  const page = await get(state.url + '?token=query-secret', { headers: { authorization: 'Bearer header-secret', cookie: 'session=cookie-secret', host: 'host-secret.example' } });
  assert.equal(page.status, 200); assert.match(page.body, /连接成功/); assert.match(page.body, new RegExp(state.instanceId));
  assert.doesNotMatch(page.body, /query-secret|header-secret|cookie-secret|host-secret/);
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
