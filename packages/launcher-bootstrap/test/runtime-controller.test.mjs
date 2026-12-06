import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startBootstrapServer } from '../src/server.mjs';
import { createPlan } from '../src/plan.mjs';

const example = JSON.parse(await readFile(new URL('../examples/windows-internal.example.json', import.meta.url), 'utf8'));
test('network status requires fresh peer evidence AND an independent access round trip',async t=>{
  let complete, calls=0, now=100;
  const setup=await fixture(t,{network:true,siteAccessHealth:{now:()=>now,ttlMs:100,probe:()=>{calls++;return new Promise(resolve=>{complete=resolve;});}}});await setup.prepare();
  const config=setup.configs.values().next().value;config.siteNetwork={schemaVersion:1};config.pki={caFile:join(setup.profile.internal.dataDir,'secrets','pki','ca.crt')};
  const file=join(setup.profile.internal.dataDir,'network','applied-peers.json');
  const health=async()=>((await (await setup.call('/api/state')).json()).runtime.network.status.health);
  assert.equal((await health()).status,'unknown');
  setup.statuses.set(file,{schemaVersion:1,deploymentId:setup.profile.deploymentId,status:'applied',checkedAt:new Date().toISOString()});
  assert.equal((await health()).status,'unknown','SSH peer application is not evidence of a working tunnel');
  assert.equal((await health()).status,'unknown');assert.equal(calls,1);
  complete({status:'healthy',code:'SITE_ACCESS_OK'});await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await health()).status,'healthy');
  now+=101;const refreshing=await health();assert.equal(refreshing.status,'healthy');assert.equal(refreshing.stale,true);assert.equal(refreshing.checking,true);assert.equal(calls,2);
  complete({status:'failed',code:'SITE_ACCESS_TIMEOUT',message:'untrusted-private-log'});await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await health()).status,'failed','fresh peer sync cannot mask a failed data-plane round trip');
  assert.doesNotMatch(JSON.stringify(await health()),/untrusted-private-log/);
  setup.statuses.get(file).status='failed';setup.statuses.get(file).failures=['untrusted-private-log'];
  assert.equal((await health()).status,'failed');assert.doesNotMatch(JSON.stringify(await health()),/untrusted-private-log/);
  setup.statuses.get(file).checkedAt=new Date(0).toISOString();assert.equal((await health()).status,'unknown');
});
test('installed service polling retains a completed access check when SCM inspection outlasts the old cache TTL',async t=>{
  let now=100,calls=0;
  const setup=await fixture(t,{network:true,siteAccessHealth:{now:()=>now,probe:async()=>{calls++;return {status:'healthy',code:'SITE_ACCESS_OK'};}}});await setup.prepare();
  const config=setup.configs.values().next().value;
  config.siteNetwork={schemaVersion:1};config.serviceInstall={schemaVersion:1};config.pki={caFile:join(setup.profile.internal.dataDir,'secrets','pki','ca.crt')};
  const file=join(setup.profile.internal.dataDir,'network','applied-peers.json');
  setup.statuses.set(file,{schemaVersion:1,deploymentId:setup.profile.deploymentId,status:'applied',checkedAt:new Date().toISOString()});
  setup.serviceOperations.inspectInstalledWindowsService=async()=>{
    await new Promise(resolve=>setImmediate(resolve));now+=6000;
    return {installed:true,owned:true,state:'Running',ready:true,runsWithoutGui:true};
  };
  const snapshot=async()=>(await(await setup.call('/api/state')).json()).runtime;
  assert.equal((await snapshot()).network.status.health.status,'unknown');
  const result=await snapshot();assert.equal(result.status.phase,'service-ready');
  assert.equal(result.network.status.health.status,'healthy');assert.equal(result.network.status.health.stale,false);
  assert.equal(result.network.status.health.checking,false);assert.equal(calls,1);
  const checkedAt=result.network.status.health.checkedAt;
  assert.equal((await snapshot()).network.status.health.checkedAt,checkedAt);assert.equal(calls,1);
  setup.statuses.get(file).checkedAt=new Date(0).toISOString();
  const expired=(await snapshot()).network.status.health;
  assert.equal(expired.status,'unknown');assert.equal(expired.stale,true);assert.equal(expired.checking,false);
});
const password = 'test-only-password-never-persist';
async function fixture(t, { bundle = true, network = false, manifest = true, developmentMode, siteAccessHealth } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'bootstrap-runtime-test-'));
  const profile = structuredClone(example); profile.internal.os = { win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform]; profile.internal.dataDir = join(directory, 'owned-runtime');
  const runtimeBundle = { coreDir: join(directory, 'fixed-core'), postgresDir: join(directory, 'fixed-postgres'), wireguardDir: join(directory, 'fixed-wireguard'), dnsDir: join(directory, 'fixed-dns') };
  if(manifest)Object.assign(runtimeBundle,{packageRoot:join(directory,'fixed-package'),manifestFile:join(directory,'fixed-package','package-manifest.json'),packageManifestDigest:'a'.repeat(64)});
  const protectedBundle={wireguardDir:join(directory,'protected-code','payload','wireguard'),dnsDir:join(directory,'protected-code','payload','dns'),networkConfigDir:join(directory,'protected-code','managed-network')};
  const configs = new Map(), statuses = new Map(); const calls = { prepare: [], start: [], stop: 0, remoteStop: 0, network: [], locks: 0, unlocks: 0 };
  const operations = {
    prepareRuntime: async input => {
      calls.prepare.push({ ...input }); const configFile = join(input.profile.internal.dataDir, 'runtime.json');
      configs.set(configFile, { schemaVersion: 1, profile: structuredClone(input.profile), secrets: { databasePassword: 'private-runtime-secret' } });
      return { configFile, existing: false };
    },
    ownedRuntimeConfig: async configFile => { if (!configs.has(configFile)) throw new Error('Not owned'); return configs.get(configFile); },
    readStatus: async path => { if (!statuses.has(path)) throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return statuses.get(path); },
    startRuntime: async (configFile, options) => {
      calls.start.push({ configFile, options }); let resolveClosed; const closed = new Promise(resolve => { resolveClosed = resolve; });
      const path = join(configs.get(configFile).profile.internal.dataDir, 'runtime-status.json'); statuses.set(path, { state: 'ready' });
      let stopping;
      return { closed, stop() { return stopping ??= Promise.resolve().then(() => { calls.stop++; statuses.set(path, { state: 'stopped' }); resolveClosed(); }); } };
    },
    requestRuntimeStop: async configFile => { calls.remoteStop++; statuses.set(join(configs.get(configFile).profile.internal.dataDir, 'runtime-status.json'), { state: 'stopped' }); },
    acquireRuntimeLock: async () => { calls.locks++; return async () => { calls.unlocks++; }; }
  };
  const networkOperations = {
    assertSitePortsAvailable: async () => {}, systemPeerTools: async () => {},
    prepareSiteNetwork: async configFile => { calls.network.push('protected-prepare'); return { profileDigest: createPlan(profile).profileDigest,
      config: { ...configs.get(configFile), pki: { certFile: 'certificate', keyFile: 'private-key', caFile: 'ca' } },
      network: { privateKey: 'protected-wireguard-secret' }, controlPublicKey: 'public-control-key' }; },
    readPki: async path => `protected-pki-${path}`,
    prepareDomesticRelease: async (_profile, material) => { assert.equal(material.controlPublicKey, 'public-control-key'); return { privateMaterial: material }; },
    installDomesticRelease: async () => { calls.network.push('domestic'); return { status: 'installed' }; },
    installWindowsSiteNetwork: async (_configFile, { wireguardDir,networkConfigDir }) => { assert.equal(wireguardDir, protectedBundle.wireguardDir);assert.equal(networkConfigDir,protectedBundle.networkConfigDir); calls.network.push('internal'); return { status: 'installed' }; },
    enableSiteRuntime: async (_configFile, { dnsDir }) => { assert.equal(dnsDir, protectedBundle.dnsDir); calls.network.push('enable'); return { status: 'enabled' }; }
  };
  let serviceState='NotInstalled';calls.service=[];
  const serviceOperations={
    prepareServiceCode:async()=>{calls.network.push('local-staging');return protectedBundle;},
    installWindowsService:async configFile=>{calls.service.push('install');configs.get(configFile).serviceInstall={schemaVersion:1};serviceState='Running';return {status:'passed',phase:'service-ready',systemServiceInstalled:true,h2iReady:false};},
    inspectInstalledWindowsService:async()=>({installed:serviceState!=='NotInstalled',owned:true,state:serviceState,ready:serviceState==='Running',runsWithoutGui:true}),
    controlWindowsService:async(_config,action)=>{calls.service.push(action);serviceState=action==='start'?'Running':'Stopped';return {status:'passed',phase:action==='start'?'service-ready':'service-stopped',systemServiceInstalled:true,h2iReady:false};}
  };
  const inspectors = { local: async () => ({ status: 'passed', checks: [] }), domestic: async () => { throw new Error('No real SSH'); } };
  let app;
  const launch = async () => app = await startBootstrapServer({ stateDir: directory, port: 0,developmentMode,
    ...(bundle ? { runtimeBundle } : {}), runtimeDependencies: { verifyBundle: async () => true, verifyNetworkBundle: async () => network, operations, networkOperations,serviceOperations,siteAccessHealth },
    inspectors });
  await launch();
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const call = (route, method = 'GET', body, headers = {}) => fetch(`${app.url}${route}`, { method,
    headers: { Authorization: `Bearer ${app.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}) });
  await call('/api/profile', 'PUT', { profile, expectedRevision: 0 });
  const prepareBody = { expectedRevision: 1, requestId: 'runtime-prepare-first', adminAccount: 'review-admin', adminPassword: password };
  const prepare = async () => { const response = await call('/api/runtime/prepare', 'POST', prepareBody); assert.equal(response.status, 202); const task = await response.json(); await app.tasks.settled(); return task; };
  return { get app() { return app; }, directory, profile, runtimeBundle, operations, networkOperations,serviceOperations, calls, configs, statuses, inspectors, call, prepare, prepareBody,
    restart: async () => { await app.close(); await launch(); } };
}

test('protected runtime inspection reports authorization required, never an uninstalled service, and clears after recovery', async t => {
  const setup = await fixture(t); await setup.prepare();
  const owned = setup.operations.ownedRuntimeConfig, readStatus = setup.operations.readStatus;
  const snapshot = async () => (await (await setup.call('/api/state')).json()).runtime;
  const initial = await snapshot();
  assert.equal(initial.status.inspectionCode, null); assert.equal(initial.service.status.installed, false); assert.equal(initial.service.status.state, 'NotInstalled');
  for (const code of ['EACCES', 'EPERM']) for (const target of ['ownedRuntimeConfig', 'readStatus']) {
    setup.operations[target] = async () => { throw Object.assign(new Error('private-runtime-secret'), { code }); };
    const blocked = await snapshot();
    assert.equal(blocked.status.inspectionCode, 'authorization-required'); assert.equal(blocked.status.phase, 'unknown');
    assert.equal(blocked.status.systemServiceInstalled, null); assert.equal(blocked.service.status.installed, null);
    assert.equal(blocked.service.status.state, 'Unknown'); assert.equal(blocked.service.status.ready, false);
    assert.equal(blocked.capabilities.prepare, false); assert.equal(blocked.service.capabilities.install, false);
    assert.match(blocked.status.error, /管理员授权/); assert.doesNotMatch(JSON.stringify(blocked), /private-runtime-secret/);
    setup.operations.ownedRuntimeConfig = owned; setup.operations.readStatus = readStatus;
    const recovered = await snapshot(); assert.equal(recovered.status.inspectionCode, null); assert.equal(recovered.status.error, null);
  }
});

test('missing, malformed and foreign runtime state are not mislabeled as authorization failures', async t => {
  const setup = await fixture(t); await setup.prepare();
  const cases = [
    [Object.assign(new Error('private-owner-detail'), { code: 'RUNTIME_OWNER_INVALID' }), 'ownership-mismatch'],
    [Object.assign(new Error('private-config-detail'), { code: 'RUNTIME_CONFIG_INVALID' }), 'ownership-mismatch'],
    [Object.assign(new Error('private-reference-detail'), { status: 409 }), 'ownership-mismatch'],
    [new SyntaxError('private-json-detail'), 'runtime-state-invalid'],
    [Object.assign(new Error('private-missing-detail'), { code: 'ENOENT' }), 'runtime-state-invalid'],
    [new Error('private-inspection-detail'), 'inspection-failed'],
  ];
  for (const [error, code] of cases) {
    setup.operations.ownedRuntimeConfig = async () => { throw error; };
    const runtime = (await (await setup.call('/api/state')).json()).runtime;
    assert.equal(runtime.status.inspectionCode, code); assert.equal(runtime.service.status.installed, null); assert.equal(runtime.service.status.state, 'Unknown');
    assert.doesNotMatch(runtime.status.error, /管理员授权/); assert.doesNotMatch(JSON.stringify(runtime), /private-.*-detail/);
  }
});

test('service probe errors stay unknown and cannot enable installation; a later successful probe replaces the error', async t => {
  const setup = await fixture(t); await setup.prepare();
  const config = setup.configs.values().next().value; config.serviceInstall = { schemaVersion: 1 };
  for (const [error, code] of [[Object.assign(new Error('private-scm-detail'), { code: 'EPERM' }), 'authorization-required'], [new Error('private-scm-detail'), 'inspection-failed']]) {
    setup.serviceOperations.inspectInstalledWindowsService = async () => { throw error; };
    const runtime = (await (await setup.call('/api/state')).json()).runtime;
    assert.equal(runtime.status.prepared, true); assert.equal(runtime.status.inspectionCode, code);
    assert.equal(runtime.service.status.installed, null); assert.equal(runtime.service.status.state, 'Unknown'); assert.equal(runtime.service.capabilities.install, false);
  }
  setup.serviceOperations.inspectInstalledWindowsService = async () => ({ installed: true, owned: true, state: 'Running', ready: true });
  const recovered = (await (await setup.call('/api/state')).json()).runtime;
  assert.equal(recovered.status.phase, 'service-ready'); assert.equal(recovered.status.inspectionCode, null); assert.equal(recovered.status.error, null);
  assert.equal(recovered.status.systemServiceInstalled, true); assert.equal(recovered.service.status.installed, true);
});

test('install API performs the complete runtime sequence with durable stage state', {skip:process.platform !== 'win32'}, async t => {
  const setup = await fixture(t, { network: true });
  setup.inspectors.domestic = async () => ({ status: 'warning', checks: [{ id: 'fixture', status: 'warning', message: 'Only fixture execution.' }] });
  const response = await setup.call('/api/install', 'POST', { expectedRevision: 1, requestId: 'whole-install-request', adminPassword: password });
  assert.equal(response.status, 202); const accepted = await response.json();
  await setup.app.installation.settled();
  const state = await (await setup.call('/api/state')).json();
  assert.equal(state.installation.status.phase, 'completed');
  assert.equal(state.installation.status.serviceReady, true);
  assert.equal(state.installation.status.h2iReady, false);
  assert.equal(state.installation.status.stages.length, 5);
  assert.equal(state.runtime.service.status.ready, true);
  assert.equal(setup.calls.prepare[0].adminAccount, 'admin');
  assert.equal((await setup.app.state.task(accepted.taskId)).status, 'completed');
  const repeated = await setup.call('/api/install', 'POST', { expectedRevision: 1, requestId: 'whole-install-request' });
  assert.equal(repeated.status, 202); assert.equal((await repeated.json()).taskId, accepted.taskId);
  assert.equal(setup.calls.prepare.length, 1); assert.equal(setup.calls.service.filter(action => action === 'install').length, 1);
  assert.equal(JSON.stringify(state).includes(password), false);
});

test('packaged installed service keeps its deployment lock and running state while a persistent edited draft loses installation checkmarks', {skip:process.platform !== 'win32'}, async t => {
  const setup = await fixture(t, { network: true });
  setup.inspectors.domestic = async () => ({ status: 'passed', checks: [] });
  const request = { expectedRevision: 1, requestId: 'installed-with-draft', adminPassword: password };
  assert.equal((await setup.call('/api/install', 'POST', request)).status, 202); await setup.app.installation.settled();
  const prior = await (await setup.call('/api/state')).json(), calls = structuredClone(setup.calls);
  assert.equal(prior.installation.status.serviceReady, true); assert.equal(prior.runtime.service.status.installed, true);
  const draft = structuredClone(prior.profile);
  draft.domestic.ssh.host = '203.0.113.29'; draft.network.endpoint.host = draft.domestic.ssh.host;
  draft.access.publicBaseUrl = 'https://203.0.113.29'; draft.access.issuer = 'https://203.0.113.29/identity';
  const rejectedSave = await setup.call('/api/profile', 'PUT', { expectedRevision: 1, profile: draft });
  assert.equal(rejectedSave.status, 409); assert.match((await rejectedSave.json()).error, /系统服务已接管/);
  assert.equal((await setup.call('/api/setup', 'PUT', { expectedRevision: prior.setup.revision, expectedProfileRevision: 1,
    step: 1, view: 'setup', auth: 'password', adminAccount: 'admin', draft })).status, 200);
  await setup.restart();
  const edited = await (await setup.call('/api/state')).json();
  assert.equal(edited.revision, 1); assert.deepEqual(edited.profile, prior.profile);
  assert.equal(edited.runtime.service.status.ready, true); assert.equal(edited.runtime.service.status.installed, true);
  assert.equal(edited.installation.status.phase, 'idle'); assert.equal(edited.installation.status.serviceReady, false);
  assert.equal(edited.installation.status.profileMatches, false); assert.deepEqual(edited.installation.status.stages, []);
  assert.equal(edited.installation.capabilities.start, false); assert.match(edited.installation.capabilities.reason, /重新查看配置/);
  assert.equal((await setup.call('/api/install', 'POST', request)).status, 409);
  assert.equal((await setup.call('/api/profile', 'PUT', { expectedRevision: 1, profile: draft })).status, 409);
  assert.deepEqual(setup.calls, calls);
  assert.equal((await setup.call('/api/setup/restart', 'POST', { expectedRevision: edited.setup.revision, expectedProfileRevision: 1 })).status, 200);
  const restored = await (await setup.call('/api/state')).json();
  assert.equal(restored.setup.draft, null); assert.equal(restored.installation.status.serviceReady, true);
  assert.equal(restored.installation.status.phase, 'completed'); assert.equal(restored.installation.status.taskId, prior.installation.status.taskId);
  assert.deepEqual(setup.calls, calls);
});

test('installation resumes an interrupted network attempt after reopening, leaving ownership checks to the executor', {skip:process.platform !== 'win32'}, async t => {
  const setup = await fixture(t, { network: true });
  let checks = 0, localAttempts = 0;
  setup.inspectors.domestic = async () => {
    checks++;
    return checks === 1 ? { status: 'passed', checks: [] } : { status: 'blocked', checks: [{ id: 'ports', status: 'blocked', message: 'Own listener is occupied' }] };
  };
  const installLocal = setup.networkOperations.installWindowsSiteNetwork;
  setup.networkOperations.installWindowsSiteNetwork = async (...args) => {
    if (++localAttempts === 1) throw new Error('Interrupted after Domestic installation');
    return installLocal(...args);
  };
  assert.equal((await setup.call('/api/install', 'POST', { expectedRevision: 1, requestId: 'partial-network-first', adminPassword: password })).status, 202);
  await setup.app.installation.settled();
  assert.equal((await setup.app.installation.snapshot()).status.phase, 'blocked');
  await setup.restart();
  assert.equal((await setup.call('/api/install', 'POST', { expectedRevision: 1, requestId: 'partial-network-resume' })).status, 202);
  await setup.app.installation.settled();
  assert.equal((await setup.app.installation.snapshot()).status.phase, 'completed');
  assert.equal(checks, 1);
  assert.equal(setup.calls.prepare.length, 1);
  // A recorded completed Domestic stage is never blindly skipped: executor verifies it again.
  assert.equal(setup.calls.network.filter(stage => stage === 'domestic').length, 2);
  assert.equal(setup.calls.service.filter(action => action === 'install').length, 1);
});

test('install admission excludes profile writes and manual operations during a preflight gap', {skip:process.platform !== 'win32'}, async t => {
  const setup = await fixture(t, { network: true }); let release, entered;
  const began = new Promise(resolve => { entered = resolve; }); const gate = new Promise(resolve => { release = resolve; });
  setup.inspectors.local = async () => { entered(); await gate; return { status: 'blocked', checks: [{id:'fixture',status:'blocked',message:'Stop test here.'}] }; };
  const response = await setup.call('/api/install', 'POST', { expectedRevision: 1, requestId: 'install-admission-test', adminPassword: password });
  assert.equal(response.status, 202); await began;
  try {
    assert.equal((await setup.call('/api/profile', 'PUT', { profile: setup.profile, expectedRevision: 1 })).status, 409);
    assert.equal((await setup.call('/api/runtime/prepare', 'POST', setup.prepareBody)).status, 409);
    assert.equal((await setup.call('/api/preflight', 'POST', { profile: setup.profile, scope: 'domestic', requestId: 'conflicting-check' })).status, 409);
    assert.equal((await (await setup.call('/api/state')).json()).installation.status.busy, true);
  } finally { release(); await setup.app.installation.settled(); }
  assert.equal((await (await setup.call('/api/state')).json()).installation.status.phase, 'blocked');
  assert.equal(setup.calls.prepare.length, 0);
});

test('runtime capability is disabled without a fixed bundle and runtime routes require the local token and origin', async t => {
  const setup = await fixture(t, { bundle: false });
  assert.equal((await (await setup.call('/api/state')).json()).runtime.capabilities.available, false);
  assert.equal((await setup.call('/api/runtime/prepare', 'POST', setup.prepareBody)).status, 503);
  assert.equal((await fetch(`${setup.app.url}/api/runtime/start`, { method: 'POST' })).status, 401);
  assert.equal((await setup.call('/api/runtime/start', 'POST', { expectedRevision: 1, requestId: 'runtime-start-first' }, { Origin: 'https://foreign.example' })).status, 403);
  assert.equal((await setup.app.state.tasks()).length, 0);
});

test('prepare uses the saved profile and fixed programs while keeping passwords and runtime secrets out of task/state responses', async t => {
  const setup = await fixture(t);
  assert.equal((await setup.call('/api/runtime/prepare', 'POST', { ...setup.prepareBody, coreDir: 'C:/untrusted' })).status, 400);
  assert.equal((await setup.call('/api/runtime/prepare', 'POST', { ...setup.prepareBody, expectedRevision: 2 })).status, 409);
  const task = await setup.prepare(); const persisted = await setup.app.state.task(task.taskId);
  assert.equal(persisted.kind, 'runtime'); assert.equal(persisted.status, 'completed'); assert.equal(persisted.result.phase, 'prepared');
  assert.equal(setup.calls.prepare[0].coreDir, setup.runtimeBundle.coreDir); assert.equal(setup.calls.prepare[0].postgresDir, setup.runtimeBundle.postgresDir);
  assert.equal(setup.calls.prepare[0].adminPassword, password);
  const response = await (await setup.call('/api/state')).json();
  assert.equal(response.runtime.status.prepared, true); assert.equal(response.runtime.status.h2iReady, false);
  const contents = [JSON.stringify(response), await readFile(join(setup.directory, 'profile.json'), 'utf8'), await readFile(join(setup.directory, 'runtime-reference.json'), 'utf8')];
  for (const name of await readdir(join(setup.directory, 'tasks'))) contents.push(await readFile(join(setup.directory, 'tasks', name), 'utf8'));
  assert.equal(contents.join('').includes(password), false); assert.equal(contents.join('').includes('private-runtime-secret'), false); assert.equal(contents.join('').includes('adminPassword'), false);
});

test('prepare retries preserve the original task across restart without replaying a password or operation', async t => {
  const setup = await fixture(t);
  const responses = await Promise.all([1, 2].map(() => setup.call('/api/runtime/prepare', 'POST', setup.prepareBody)));
  const tasks = await Promise.all(responses.map(response => response.json())); assert.equal(tasks[0].taskId, tasks[1].taskId);
  await setup.app.tasks.settled(); assert.equal(setup.calls.prepare.length, 1);
  await setup.restart();
  const repeated = await setup.call('/api/runtime/prepare', 'POST', { ...setup.prepareBody, adminPassword: '' });
  assert.equal(repeated.status, 202); assert.equal((await repeated.json()).taskId, tasks[0].taskId);
  assert.equal(setup.calls.prepare.length, 1);
  assert.equal((await setup.call('/api/runtime/prepare', 'POST', { ...setup.prepareBody, adminAccount: 'different-admin' })).status, 409);
  assert.equal((await setup.call('/api/preflight', 'POST', { profile: setup.profile, scope: 'local', requestId: setup.prepareBody.requestId })).status, 409);
});

test('runtime actions and profile changes cannot race a pending prepare', async t => {
  const setup = await fixture(t); let entered, release;
  const begun = new Promise(resolve => { entered = resolve; }); const pending = new Promise(resolve => { release = resolve; });
  const prepare = setup.operations.prepareRuntime;
  setup.operations.prepareRuntime = async input => { entered(); await pending; return prepare(input); };
  const response = await setup.call('/api/runtime/prepare', 'POST', setup.prepareBody); assert.equal(response.status, 202); await begun;
  try {
    assert.equal((await setup.call('/api/runtime/start', 'POST', { expectedRevision: 1, requestId: 'start-during-prepare' })).status, 409);
    assert.equal((await setup.call('/api/profile', 'PUT', { profile: setup.profile, expectedRevision: 1 })).status, 409);
    const state = await (await setup.call('/api/state')).json(); assert.equal(state.runtime.status.busy, true);
  } finally { release(); await setup.app.tasks.settled(); }
});

test('start and stop are durable local-only tasks and bootstrap close stops its owned runtime', async t => {
  const setup = await fixture(t); await setup.prepare();
  const body = { expectedRevision: 1, requestId: 'runtime-start-first' };
  const task = await (await setup.call('/api/runtime/start', 'POST', body)).json(); await setup.app.tasks.settled();
  const result = (await setup.app.state.task(task.taskId)).result;
  assert.equal(result.phase, 'ready'); assert.equal(result.localOnly, true); assert.equal(result.h2iReady, false); assert.equal(result.systemServiceInstalled, false);
  assert.equal((await (await setup.call('/api/state')).json()).runtime.status.managedHere, true);
  await setup.call('/api/runtime/start', 'POST', body); await setup.app.tasks.settled(); assert.equal(setup.calls.start.length, 1);
  const changed = structuredClone(setup.profile); changed.access.dns.zone = 'different.internal';
  assert.equal((await setup.call('/api/profile', 'PUT', { profile: changed, expectedRevision: 1 })).status, 409);
  assert.equal((await setup.call('/api/runtime/stop', 'POST', { expectedRevision: 1, requestId: 'runtime-stop-first' })).status, 202);
  await setup.app.tasks.settled(); assert.equal(setup.calls.stop, 1);
  await setup.call('/api/runtime/start', 'POST', { ...body, requestId: 'runtime-start-second' }); await setup.app.tasks.settled();
  await setup.app.close(); assert.equal(setup.calls.stop, 2);
});

test('restart never turns a stale ready record into a claimed running service or automatically starts it', async t => {
  const setup = await fixture(t); await setup.prepare();
  setup.statuses.set(join(setup.profile.internal.dataDir, 'runtime-status.json'), { state: 'ready' });
  await setup.restart(); const state = await (await setup.call('/api/state')).json();
  assert.equal(state.runtime.status.phase, 'unknown'); assert.equal(state.runtime.status.managedHere, false); assert.equal(state.runtime.status.prepared, true);
  assert.equal(setup.calls.start.length, 0);
});

test('closing bootstrap aborts an asynchronous runtime start and does not persist private exceptions', async t => {
  const setup = await fixture(t); await setup.prepare(); let entered, aborted = false;
  const begun = new Promise(resolve => { entered = resolve; });
  setup.operations.startRuntime = async (_config, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => { aborted = true; reject(new Error(password)); }, { once: true }); entered();
  });
  const task = await (await setup.call('/api/runtime/start', 'POST', { expectedRevision: 1, requestId: 'runtime-start-cancel' })).json(); await begun;
  await setup.app.close(); assert.equal(aborted, true);
  const persisted = await setup.app.state.task(task.taskId); assert.equal(persisted.status, 'failed'); assert.equal(JSON.stringify(persisted).includes(password), false);
});

test('a task write failure clears runtime admission without executing prepare or retaining its password', async t => {
  const setup = await fixture(t); const write = setup.app.state.writeTask.bind(setup.app.state);
  setup.app.state.writeTask = async task => { if (task.status === 'running') throw new Error(password); return write(task); };
  const task = await (await setup.call('/api/runtime/prepare', 'POST', setup.prepareBody)).json(); await setup.app.tasks.settled();
  assert.equal((await setup.app.state.task(task.taskId)).status, 'failed'); assert.equal(setup.calls.prepare.length, 0);
  const state = await (await setup.call('/api/state')).json(); assert.equal(state.runtime.status.busy, false); assert.equal(state.runtime.status.phase, 'unprepared');
  assert.equal(JSON.stringify(state).includes(password), false);
});

test('site deployment requires fixed network artifacts, matching saved revision, and confirmed stopped runtime', { skip: process.platform !== 'win32' }, async t => {
  const missing = await fixture(t); await missing.prepare();
  const body = { expectedRevision: 1, requestId: 'network-deploy-first' };
  assert.equal((await missing.call('/api/runtime/deploy-network', 'POST', body)).status, 503);
  const setup = await fixture(t, { network: true });
  assert.equal((await setup.call('/api/runtime/deploy-network', 'POST', body)).status, 409);
  await setup.prepare();
  assert.equal((await setup.call('/api/runtime/deploy-network', 'POST', { ...body, wireguardDir: 'C:/untrusted' })).status, 400);
  assert.equal((await setup.call('/api/runtime/deploy-network', 'POST', { ...body, expectedRevision: 2 })).status, 409);
  setup.statuses.set(join(setup.profile.internal.dataDir, 'runtime-status.json'), { state: 'ready' });
  assert.equal((await setup.call('/api/runtime/deploy-network', 'POST', body)).status, 409);
  assert.equal((await (await setup.call('/api/state')).json()).runtime.network.capabilities.deploy, false);
  assert.deepEqual(setup.calls.network, []);
});

test('site deployment orders Domestic before Internal under the supervisor lock, persists safe progress, and never claims H2I verification', { skip: process.platform !== 'win32' }, async t => {
  const setup = await fixture(t, { network: true }); await setup.prepare();
  const body = { expectedRevision: 1, requestId: 'network-deploy-first' };
  const response = await setup.call('/api/runtime/deploy-network', 'POST', body); assert.equal(response.status, 202);
  const task = await response.json(); await setup.app.tasks.settled();
  const result = await setup.app.state.task(task.taskId);
  assert.deepEqual(setup.calls.network, ['local-staging', 'protected-prepare', 'domestic', 'internal', 'enable']);
  assert.equal(setup.calls.locks, 1); assert.equal(setup.calls.unlocks, 1);
  assert.equal(result.status, 'completed'); assert.equal(result.result.h2iReady, false); assert.equal(result.result.systemServiceInstalled, false);
  assert.deepEqual(result.progress.stages.map(stage => stage.status), ['completed', 'completed', 'completed', 'completed']);
  const state = await (await setup.call('/api/state')).json(); assert.equal(state.runtime.network.status.phase, 'completed');
  for (const secret of ['protected-wireguard-secret', 'protected-pki-private-key', 'privateMaterial', 'private-runtime-secret']) assert.equal(JSON.stringify({ state, result }).includes(secret), false);
  await setup.restart();
  assert.equal((await (await setup.call('/api/runtime/deploy-network', 'POST', body)).json()).taskId, task.taskId);
  assert.equal(setup.calls.network.length, 5);
});

test('protected directory, permission and integrity checks publish progress before Domestic starts', { skip: process.platform !== 'win32' }, async t => {
  const setup = await fixture(t, { network: true }); await setup.prepare();
  const original = setup.serviceOperations.prepareServiceCode, titles = [];
  setup.serviceOperations.prepareServiceCode = async (file, options) => {
    for (const phase of ['checking-target', 'checking-permissions', 'verifying-code']) {
      await options.onProgress(phase);
      const task = (await setup.app.state.tasks()).find(item => item.scope === 'deploy-network');
      titles.push(task.progress.stages[0].title);
      assert.equal(task.progress.stages[0].status, 'running');
      assert.equal(task.progress.stages[1].status, 'pending');
      assert.equal(setup.calls.network.includes('domestic'), false);
    }
    await options.onProgress('untrusted-output-must-not-be-persisted');
    return original(file, options);
  };
  const response = await setup.call('/api/runtime/deploy-network', 'POST', { expectedRevision: 1, requestId: 'network-check-progress' });
  assert.equal(response.status, 202); const task = await response.json(); await setup.app.tasks.settled();
  assert.deepEqual(titles, ['检查 Windows 服务目录', '核验服务目录权限', '校验已准备的程序文件']);
  const final = await setup.app.state.task(task.taskId); assert.equal(final.status, 'completed');
  assert.doesNotMatch(JSON.stringify(final), /untrusted-output-must-not-be-persisted/);
});

test('a verified reused Domestic release is observable, while owned-state conflicts stop before Internal changes', { skip: process.platform !== 'win32' }, async t => {
  for (const reused of [true, false]) {
    const setup = await fixture(t, { network: true }); await setup.prepare();
    setup.networkOperations.installDomesticRelease = async () => reused
      ? { status: 'installed', reused: true }
      : { status: 'failed', reason: 'existing-release-state-conflict' };
    const response = await setup.call('/api/runtime/deploy-network', 'POST', { expectedRevision: 1, requestId: 'network-owned-reuse-check' });
    const task = await response.json(); await setup.app.tasks.settled();
    const result = await setup.app.state.task(task.taskId);
    if (reused) {
      assert.equal(result.status, 'completed');
      assert.match(result.progress.stages[1].message, /复用.*未重启/);
    } else {
      assert.equal(result.status, 'failed');
      assert.equal(setup.calls.network.includes('internal'), false);
      assert.match((await setup.app.runtime.snapshot()).status.error, /无法确认.*停止覆盖/);
    }
  }
});

test('an unknown Domestic result stops deployment and survives restart without claiming rollback or leaking protected errors', { skip: process.platform !== 'win32' }, async t => {
  const setup = await fixture(t, { network: true }); await setup.prepare();
  setup.networkOperations.installDomesticRelease = async () => { setup.calls.network.push('domestic'); return { status: 'unknown', reason: password }; };
  const task = await (await setup.call('/api/runtime/deploy-network', 'POST', { expectedRevision: 1, requestId: 'network-deploy-unknown' })).json();
  await setup.app.tasks.settled();
  const result = await setup.app.state.task(task.taskId);
  assert.equal(result.status, 'failed'); assert.deepEqual(setup.calls.network, ['local-staging', 'protected-prepare', 'domestic']);
  assert.deepEqual(result.progress.stages.map(stage => stage.status), ['completed', 'unknown', 'pending', 'pending']);
  assert.match(result.progress.warning, /不能视为全部回滚/); assert.equal(JSON.stringify(result).includes(password), false); assert.equal(setup.calls.unlocks, 1);
  await setup.restart(); assert.equal((await (await setup.call('/api/state')).json()).runtime.network.status.phase, 'failed');
});

test('network deployment excludes start and profile saves, and close aborts its SSH action while retaining completed stages', { skip: process.platform !== 'win32' }, async t => {
  const setup = await fixture(t, { network: true }); await setup.prepare(); let entered, aborted = false;
  const begun = new Promise(resolve => { entered = resolve; });
  setup.networkOperations.installDomesticRelease = async (_profile, _release, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => { aborted = true; reject(new Error(password)); }, { once: true }); entered();
  });
  const task = await (await setup.call('/api/runtime/deploy-network', 'POST', { expectedRevision: 1, requestId: 'network-deploy-close' })).json(); await begun;
  assert.equal((await setup.call('/api/runtime/start', 'POST', { expectedRevision: 1, requestId: 'network-race-start' })).status, 409);
  assert.equal((await setup.call('/api/profile', 'PUT', { profile: setup.profile, expectedRevision: 1 })).status, 409);
  const state = await (await setup.call('/api/state')).json(); assert.equal(state.runtime.network.status.stages[1].status, 'running');
  await setup.app.close(); assert.equal(aborted, true); assert.equal(setup.calls.unlocks, 1);
  const result = await setup.app.state.task(task.taskId); assert.equal(result.status, 'failed'); assert.equal(result.progress.stages[0].status, 'completed');
  assert.equal(JSON.stringify(result).includes(password), false);
});

test('a failed supervisor lock or progress write prevents every following network side effect', { skip: process.platform !== 'win32' }, async t => {
  const locked = await fixture(t, { network: true }); await locked.prepare();
  locked.operations.acquireRuntimeLock = async () => { throw new Error('Already running'); };
  const lockedTask = await (await locked.call('/api/runtime/deploy-network', 'POST', { expectedRevision: 1, requestId: 'network-locked-request' })).json(); await locked.app.tasks.settled();
  assert.equal((await locked.app.state.task(lockedTask.taskId)).status, 'failed'); assert.deepEqual(locked.calls.network, []);
  const setup = await fixture(t, { network: true }); await setup.prepare();
  const write = setup.app.state.writeTask.bind(setup.app.state);
  setup.app.state.writeTask = async task => { if (task.status === 'running' && task.progress?.stages[1].status === 'running') throw new Error('Disk failure'); return write(task); };
  const task = await (await setup.call('/api/runtime/deploy-network', 'POST', { expectedRevision: 1, requestId: 'network-progress-failure' })).json(); await setup.app.tasks.settled();
  assert.equal((await setup.app.state.task(task.taskId)).status, 'failed'); assert.deepEqual(setup.calls.network, ['local-staging', 'protected-prepare']); assert.equal(setup.calls.unlocks, 1);
});

test('unsupported network topology cannot dispatch installation even after local preparation', { skip: process.platform !== 'win32' }, async t => {
  for (const change of [profile => { profile.network.lanCidrs = ['192.168.46.0/24']; }, profile => { profile.domestic.runtime = 'docker'; }]) {
    const setup = await fixture(t, { network: true }); change(setup.profile);
    assert.equal((await setup.call('/api/profile', 'PUT', { profile: setup.profile, expectedRevision: 1 })).status, 200);
    assert.equal((await setup.call('/api/runtime/prepare', 'POST', { ...setup.prepareBody, expectedRevision: 2 })).status, 202); await setup.app.tasks.settled();
    assert.equal((await setup.call('/api/runtime/deploy-network', 'POST', { expectedRevision: 2, requestId: 'network-unsupported' })).status, 422);
    assert.deepEqual(setup.calls.network, []);
    assert.equal((await (await setup.call('/api/state')).json()).runtime.network.capabilities.deploy, false);
  }
});

test('developer bundles cannot install persistent services or privileged tunnel programs', {skip:process.platform!=='win32'},async t=>{
  const setup=await fixture(t,{network:true,manifest:false});await setup.prepare();
  const state=await (await setup.call('/api/state')).json();assert.equal(state.runtime.service.capabilities.available,false);assert.equal(state.runtime.network.capabilities.deploy,false);
  for(const action of ['install-service','deploy-network'])assert.equal((await setup.call(`/api/runtime/${action}`,'POST',{expectedRevision:1,requestId:`disabled-${action}`})).status,503);
  assert.deepEqual(setup.calls.service,[]);assert.deepEqual(setup.calls.network,[]);
});
test('source development cannot register stale packaged code, while an explicit source snapshot can install', {skip:process.platform!=='win32'},async t=>{
  for(const developmentMode of ['source','bundle']){
    const setup=await fixture(t,{network:true,developmentMode});await setup.prepare();
    const state=await (await setup.call('/api/state')).json();
    assert.equal(state.runtime.service.capabilities.available,developmentMode==='bundle');
    assert.equal(state.installation.capabilities.available,developmentMode==='bundle');
    if(developmentMode==='source'){
      assert.match(state.installation.capabilities.reason,/dev:bundle/);
      assert.equal((await setup.call('/api/runtime/install-service','POST',{expectedRevision:1,requestId:'source-no-service'})).status,503);
      assert.deepEqual(setup.calls.service,[]);
    }
  }
});

test('persistent service handoff stops the local handle, survives closing bootstrap, and routes later controls through SCM', {skip:process.platform!=='win32'},async t=>{
  const setup=await fixture(t);await setup.prepare();await setup.call('/api/runtime/start','POST',{expectedRevision:1,requestId:'service-local-start'});await setup.app.tasks.settled();
  assert.equal((await setup.call('/api/runtime/install-service','POST',{expectedRevision:1,requestId:'service-install-first',installRoot:'C:/untrusted'})).status,400);
  const body={expectedRevision:1,requestId:'service-install-first'},task=await (await setup.call('/api/runtime/install-service','POST',body)).json();await setup.app.tasks.settled();
  assert.equal(setup.calls.stop,1);assert.deepEqual(setup.calls.service,['install']);assert.equal((await setup.app.state.task(task.taskId)).result.systemServiceInstalled,true);
  await setup.call('/api/runtime/install-service','POST',body);assert.deepEqual(setup.calls.service,['install']);
  const changed=structuredClone(setup.profile);changed.access.dns.zone='changed.internal';assert.equal((await setup.call('/api/profile','PUT',{expectedRevision:1,profile:changed})).status,409);
  await setup.restart();assert.deepEqual(setup.calls.service,['install']);const state=await (await setup.call('/api/state')).json();assert.equal(state.runtime.status.phase,'service-ready');assert.equal(state.runtime.service.status.runsWithoutGui,true);
  await setup.call('/api/runtime/stop','POST',{expectedRevision:1,requestId:'service-stop-first'});await setup.app.tasks.settled();assert.deepEqual(setup.calls.service,['install','stop']);assert.equal(setup.calls.remoteStop,0);
});

test('privilege refusal before protected staging prevents every Domestic side effect and remains actionable', {skip:process.platform!=='win32'},async t=>{
  const setup=await fixture(t,{network:true});await setup.prepare();setup.serviceOperations.prepareServiceCode=async()=>{throw Object.assign(new Error('请以管理员身份重新运行引导程序。'),{code:'WINDOWS_SERVICE_PUBLIC'});};
  const task=await (await setup.call('/api/runtime/deploy-network','POST',{expectedRevision:1,requestId:'network-no-admin'})).json();await setup.app.tasks.settled();
  assert.equal((await setup.app.state.task(task.taskId)).status,'failed');assert.deepEqual(setup.calls.network,[]);assert.match((await (await setup.call('/api/state')).json()).runtime.status.error,/管理员/);
});

test('occupied site ports or missing system OpenSSH fail before protected staging or any installation', {skip:process.platform!=='win32'},async t=>{
  for(const operation of ['assertSitePortsAvailable','systemPeerTools']){
    const setup=await fixture(t,{network:true});await setup.prepare();let checked=false;
    setup.networkOperations[operation]=async()=>{checked=true;throw Object.assign(new Error(operation==='assertSitePortsAvailable'?'DNS 端口已占用。':'请安装 Windows 系统 OpenSSH。'),{code:'SITE_NETWORK_PUBLIC'});};
    const task=await (await setup.call('/api/runtime/deploy-network','POST',{expectedRevision:1,requestId:`network-preflight-${operation}`})).json();await setup.app.tasks.settled();
    assert.equal(checked,true);const record=await setup.app.state.task(task.taskId);assert.equal(record.status,'failed');assert.deepEqual(setup.calls.network,[]);
    assert.deepEqual(record.progress.stages.map(stage=>stage.status),['failed','pending','pending','pending']);
    assert.match((await (await setup.call('/api/state')).json()).runtime.status.error,operation==='assertSitePortsAvailable'?/端口已占用/:/OpenSSH/);
  }
});
