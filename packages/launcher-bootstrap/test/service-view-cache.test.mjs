import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BootstrapState } from '../src/state.mjs';
import { createPlan } from '../src/plan.mjs';
import { ServiceViewCache } from '../src/service-view-cache.mjs';
import { ElevationRuntime } from '../src/windows-elevation.mjs';

const example = JSON.parse(await readFile(new URL('../examples/windows-internal.example.json', import.meta.url), 'utf8'));
const denied = Object.assign(new Error('fixture-private-ops-token'), { code: 'EACCES' });
const rules = [{ id: 'web', name: '本机网页', protocol: 'http', upstream: { host: '127.0.0.1', port: 3001, scheme: 'http' }, internalPort: 13001, domesticPort: 3001, access: 'public', enabled: true }];
const snapshot = () => ({ revision: 4, appliedRevision: 3, services: rules, appliedServices: [],
  task: { id: 'fixture-task', status: 'running', password: 'fixture-private-password', events: ['fixture-private-error'] },
  gateway: { phase: 'ready', listeners: ['fixture-live-listener'] }, capabilities: { autoInternalPort: true, publicHttp: true },
  opsToken: 'fixture-private-ops-token' });

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'service-view-cache-')), state = new BootstrapState(directory);
  await state.initialize();
  const profile = structuredClone(example); profile.internal.dataDir = join(directory, 'runtime');
  const saved = await state.saveProfile(profile, 0);
  const reference = { schemaVersion: 1, deploymentId: profile.deploymentId, profileDigest: createPlan(profile).profileDigest,
    configFile: join(profile.internal.dataDir, 'runtime.json'), profileRevision: saved.revision };
  await state.saveRuntimeReference(reference);
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, state, profile, saved, reference, cache: new ServiceViewCache(state) };
}

test('live reads retain their contract while only whitelisted configuration is cached and restart history never claims online', async t => {
  const x = await fixture(t), live = await x.cache.live(x.saved, x.reference, snapshot());
  assert.equal(live.readState.source, 'live'); assert.equal(live.readState.readOnly, false); assert.equal(live.gateway.phase, 'ready');
  const bytes = await readFile(join(x.directory, 'services-view.json'), 'utf8');
  assert.doesNotMatch(bytes, /fixture-private|opsToken|password|gateway|listeners|capabilities|task/);
  const history = await new ServiceViewCache(new BootstrapState(x.directory)).fallback(denied);
  assert.equal(history.readState.source, 'cache'); assert.equal(history.readState.readOnly, true);
  assert.equal(history.readState.code, 'SERVICES_VIEW_AUTHORIZATION_REQUIRED'); assert.equal(history.capabilities.readOnly, true);
  assert.deepEqual(history.services, rules); assert.equal(history.revision, 4); assert.equal(history.appliedRevision, 3);
  assert.equal(history.task, null); assert.deepEqual(history.gateway, { phase: 'unknown', listeners: [] });
  assert.equal(history.capabilities.publicHttp, undefined); assert.equal(history.capabilities.autoInternalPort, undefined);
  assert.equal(history.ports.internalAddress, x.profile.network.internalAddress);
  assert.equal(history.ports.internalHost, 'launcher.' + x.profile.access.dns.zone);
  assert.doesNotMatch(JSON.stringify(history), /fixture-private|fixture-live/);
});

test('cache is bound to exact saved deployment and runtime reference, including changed IP or data directory', async t => {
  const x = await fixture(t); await x.cache.live(x.saved, x.reference, snapshot());
  const changed = structuredClone(x.profile); changed.domestic.ssh.host = '203.0.113.70';
  await x.state.saveProfile(changed, 1);
  let view = await x.cache.fallback(denied);
  assert.equal(view.readState.source, 'unavailable'); assert.deepEqual(view.services, []);
  await x.state.saveRuntimeReference({ ...x.reference, profileDigest: createPlan(changed).profileDigest });
  view = await x.cache.fallback(denied); assert.equal(view.readState.source, 'unavailable');
  assert.match(view.readState.message, /不能据此判断是否已配置/);
  await x.state.saveProfile(x.profile, 2); await x.state.saveRuntimeReference({ ...x.reference, configFile: join(x.directory, 'other', 'runtime.json') });
  assert.equal((await x.cache.fallback(denied)).readState.source, 'unavailable');
});

test('an old installation without cache recovers only an already readable owned public service record', async t => {
  const x = await fixture(t), directory = join(x.profile.internal.dataDir, 'services'); await mkdir(directory, { recursive: true });
  await writeFile(join(x.profile.internal.dataDir, 'runtime-owner.json'), JSON.stringify({ schemaVersion: 1, deploymentId: x.profile.deploymentId }));
  await writeFile(join(directory, 'services.json'), JSON.stringify({ schemaVersion: 1, deploymentId: x.profile.deploymentId,
    revision: 4, appliedRevision: 3, services: rules, appliedServices: [], tasks: [{ privateError: 'fixture-private-error' }], opsToken: 'fixture-private-ops-token' }));
  const recovered = await x.cache.fallback(denied);
  assert.equal(recovered.readState.source, 'local-record'); assert.equal(recovered.readState.readOnly, true); assert.deepEqual(recovered.services, rules);
  assert.doesNotMatch(await readFile(join(x.directory, 'services-view.json'), 'utf8'), /fixture-private|opsToken|tasks/);
  assert.equal((await new ServiceViewCache(x.state).fallback(denied)).readState.source, 'cache');
});

test('inaccessible old records and a corrupted cache remain explicit unknowns without rewriting files or emitting secrets', async t => {
  const x = await fixture(t), cacheFile = join(x.directory, 'services-view.json');
  await writeFile(cacheFile, '{incomplete-json');
  const result = await x.cache.fallback(denied);
  assert.equal(result.readState.source, 'unavailable'); assert.equal(result.capabilities.readOnly, true);
  assert.match(result.readState.message, /授权读取一次/); assert.doesNotMatch(JSON.stringify(result), /fixture-private/);
  const live = await x.cache.live(x.saved, x.reference, snapshot());
  assert.equal(live.readState.source, 'live'); assert.equal(live.readState.code, 'SERVICES_VIEW_CACHE_UNAVAILABLE');
  assert.equal(await readFile(cacheFile, 'utf8'), '{incomplete-json');
});

test('redirected cache or runtime directories never supply history or receive writes', async t => {
  const x = await fixture(t), target = join(x.directory, 'redirect-target'); await mkdir(target);
  await symlink(target, x.profile.internal.dataDir, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await x.cache.fallback(denied)).readState.source, 'unavailable');
  const realState = join(x.directory, 'redirect-state'); await mkdir(realState);
  const redirected = join(x.directory, 'redirected'); await symlink(realState, redirected, process.platform === 'win32' ? 'junction' : 'dir');
  const unsafe = new ServiceViewCache({ directory: redirected, profile: () => x.state.profile(), runtimeReference: () => x.state.runtimeReference() });
  assert.equal((await unsafe.live(x.saved, x.reference, snapshot())).readState.code, 'SERVICES_VIEW_CACHE_UNAVAILABLE');
  await assert.rejects(readFile(join(realState, 'services-view.json')), { code: 'ENOENT' });
});

test('lost authorized session falls back to local read-only services without starting another elevation', async () => {
  let reads = 0, prompts = 0;
  const localRuntime = { services: async () => { reads++; return { readState: { source: 'cache', readOnly: true } }; } };
  const runtime = new ElevationRuntime({}, {}, null, { localRuntime });
  runtime.ensureElevated = async () => { prompts++; throw new Error('must not authorize'); };
  runtime.session = { call: async method => { assert.equal(method, 'services'); throw new Error('disconnected'); } };
  assert.equal((await runtime.services()).readState.readOnly, true); assert.equal(reads, 1); assert.equal(prompts, 0);
});
