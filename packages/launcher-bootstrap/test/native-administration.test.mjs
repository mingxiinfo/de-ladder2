import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { nativeServicesRequest } from '../src/native-services-transport.mjs';
import { BootstrapState } from '../src/state.mjs';
import { createPlan } from '../src/plan.mjs';
import { startBootstrapServer } from '../src/server.mjs';
import { nativeAdminAccount, nativeAdminToken } from '../../launcher-runtime/src/admin-account.mjs';
import { validateRuntimeRequest } from '../src/windows-elevation-worker.mjs';

const example = JSON.parse(await readFile(new URL('../examples/windows-internal.example.json', import.meta.url), 'utf8'));
const secrets = { opsToken: 'fixture-ops-token-never-send-to-ui-123456789', adminUserId: 'usr_real_admin', adminAccount: 'actual-admin', initialPassword: 'old-password-never-read' };
const serviceSnapshot = () => ({ revision: 3, appliedRevision: 3, services: [], appliedServices: [], task: null, capabilities: { protocols: ['http', 'tcp', 'udp'] }, ports: {} });

test('service transport pins loopback, deployment CA and SNI and never forwards browser credentials', async () => {
  let invocation, sent, readPath;
  const runtime = { profile: example, secrets, pki: { caFile: 'owned-ca-file' } };
  const result = await nativeServicesRequest(runtime, { method: 'PUT', body: { expectedRevision: 3, requestId: 'request-123', services: [] } }, {
    read: async path => { readPath = path; return Buffer.from('fixture-ca'); },
    request(options, callback) {
      invocation = options; const request = new EventEmitter(); request.destroy = () => {};
      request.end = body => { sent = JSON.parse(body); queueMicrotask(() => { const response = new PassThrough(); response.statusCode = 202; callback(response); response.end(JSON.stringify({ taskId: 'request-123', revision: 4 })); }); }; return request;
    }
  });
  assert.equal(readPath, 'owned-ca-file'); assert.equal(invocation.hostname, '127.0.0.1'); assert.equal(invocation.port, example.internal.ports.identity);
  assert.equal(invocation.servername, 'launcher.' + example.access.dns.zone); assert.equal(invocation.rejectUnauthorized, true); assert.equal(invocation.agent, false);
  assert.equal(invocation.headers.Host, new URL(example.access.publicBaseUrl).host); assert.equal(invocation.headers['x-qp-native-console-key'], secrets.opsToken);
  assert.equal(invocation.headers.Origin, undefined); assert.equal(invocation.headers.Cookie, undefined); assert.equal(invocation.headers.Authorization, undefined);
  assert.equal(invocation.path, '/admin-api/native/services'); assert.equal(sent.expectedRevision, 3); assert.deepEqual(result, { taskId: 'request-123', revision: 4 });
});

test('service transport rejects arbitrary destinations and redacts connection errors', async () => {
  const runtime = { profile: example, secrets, pki: { caFile: 'owned' } };
  for (const options of [{ url: 'https://evil.test' }, { method: 'DELETE' }, { method: 'GET', taskId: '../../secret' }, { method: 'PUT', taskId: 'request-123', body: {} }, { method: 'GET', body: {} }]) {
    await assert.rejects(nativeServicesRequest(runtime, options, { read: async () => { throw new Error('must not read'); } }), { status: 400 });
  }
  await assert.rejects(nativeServicesRequest(runtime, {}, { read: async () => Buffer.from('ca'), request() {
    const request = new EventEmitter(); request.end = () => queueMicrotask(() => request.emit('error', new Error(secrets.opsToken))); request.destroy = () => {}; return request;
  } }), error => error.status === 503 && !error.message.includes(secrets.opsToken));
});

test('fixed transport preserves safe revision errors and never relays arbitrary upstream text', async () => {
  async function response(value) { return nativeServicesRequest({ profile: example, secrets, pki: { caFile: 'owned' } }, {}, { read: async () => Buffer.from('ca'), request(_options, callback) {
    const request = new EventEmitter(); request.destroy = () => {}; request.end = () => queueMicrotask(() => { const incoming = new PassThrough(); incoming.statusCode = 409; callback(incoming); incoming.end(JSON.stringify(value)); }); return request;
  } }); }
  await assert.rejects(response({ code: 'SERVICE_REVISION_CONFLICT', message: '配置已更新' }), { status: 409, code: 'SERVICE_REVISION_CONFLICT', message: '配置已更新' });
  await assert.rejects(response({ message: secrets.opsToken }), error => !error.message.includes(secrets.opsToken));
});

test('device credential management transport permits only the fixed schema and keeps the private destination pinned',async()=>{
  const runtime={profile:example,secrets,pki:{caFile:'owned'}},body={schemaVersion:2,kind:'native-device'},calls=[];
  const dependencies={read:async()=>Buffer.from('ca'),request(options,callback){const req=new EventEmitter();req.destroy=()=>{};req.end=payload=>{calls.push({options,body:JSON.parse(payload)});const response=new PassThrough();response.statusCode=200;callback(response);response.end('{}');};return req;}};
  for(const method of ['POST','DELETE'])await nativeServicesRequest(runtime,{resource:'pairing',method,body},dependencies);
  for(const call of calls){assert.equal(call.options.hostname,'127.0.0.1');assert.equal(call.options.path,'/admin-api/native/pairing');assert.equal(call.options.rejectUnauthorized,true);assert.deepEqual(call.body,body);}
  for(const invalid of [{...body,password:'secret'},{...body,host:'evil'}, {schemaVersion:3,kind:'native-device'}])await assert.rejects(nativeServicesRequest(runtime,{resource:'pairing',method:'POST',body:invalid},dependencies),{status:400});
  await assert.rejects(nativeServicesRequest(runtime,{resource:'pairing',method:'GET',body},dependencies),{status:400});assert.equal(calls.length,2);
});

async function fixture(t, { domesticResult, entryResult, localFailure, configFailure } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'native-admin-test-')), profile = structuredClone(example);
  profile.internal.dataDir = join(directory, 'runtime');
  const state = new BootstrapState(directory); await state.initialize(); await state.saveProfile(profile, 0);
  const configFile = join(profile.internal.dataDir, 'runtime.json');
  await state.saveRuntimeReference({ schemaVersion: 1, configFile, deploymentId: profile.deploymentId, profileDigest: createPlan(profile).profileDigest, profileRevision: 1 });
  const config = { schemaVersion: 1, profile, secrets: { ...secrets }, pki: { caFile: 'owned-ca' }, siteNetwork: { schemaVersion: 1 }, serviceInstall: { schemaVersion: 1 } };
  const calls = { service: [], reset: [], upgrade: [] }, heldInputs = [];
  const bundle = { coreDir: join(directory, 'core'), postgresDir: join(directory, 'postgres'), packageRoot: join(directory, 'bundle'), manifestFile: join(directory, 'bundle', 'package-manifest.json'), packageManifestDigest: 'a'.repeat(64) };
  const dependencies = { verifyBundle: async () => true, verifyNetworkBundle: async () => false,
    operations: { ownedRuntimeConfig: async file => { assert.equal(file, configFile); if (configFailure) throw configFailure; return config; }, readStatus: async () => ({ state: 'ready' }) },
    serviceOperations: { inspectInstalledWindowsService: async () => ({ installed: true, owned: true, state: 'Running', ready: true }) },
    adminOperations: { nativeAdminAccount, nativeAdminToken, requestServices: async (owned, options) => {
      assert.equal(owned, config); calls.service.push(structuredClone(options));
      if(options.resource==='pairing')return {deviceCode:'123456789',origin:'https://example.invalid',deviceAccess:{active:false,ready:true,accessScope:'published-services'}};
      return options.method === 'PUT' ? { taskId: options.body.requestId, revision: 4 } : options.taskId ? { id: options.taskId, status: 'completed', events: [] } : serviceSnapshot();
    }, resetNativeAdminPassword: async (owned, input) => {
      assert.equal(owned, config); calls.reset.push({ ...input }); heldInputs.push(input);
      return { status: 'completed', account: secrets.adminAccount, updatedAt: new Date().toISOString(), sessionsRevoked: true, tokensRevoked: 2 };
    } },
    upgradeOperations: { repairDomesticNginx: async (saved, options) => { assert.deepEqual(saved, profile); calls.upgrade.push({ target: 'entry', password: options.sshPassword, apply: options.apply }); return entryResult ?? { status: 'repaired', stage: 'complete' }; },
      installDomesticServicesController: async (saved, options) => { assert.deepEqual(saved, profile); calls.upgrade.push({ target: 'domestic', password: options.sshPassword, apply: options.apply }); return domesticResult ?? { status: 'installed', stage: 'complete' }; },
      upgradeWindowsRuntime: async (file, options) => { assert.equal(file, configFile); assert.equal(options.bundle.packageManifestDigest, bundle.packageManifestDigest); calls.upgrade.push({ target: 'windows' }); await options.onProgress('copying'); if (localFailure) throw new Error('private failure ' + secrets.opsToken); return { status: 'passed', phase: 'runtime-upgraded' }; } }
  };
  const app = await startBootstrapServer({ stateDir: directory, port: 0, runtimeBundle: bundle, runtimeDependencies: dependencies,
    inspectors: { local: async () => { throw new Error('No real inspection'); }, domestic: async () => { throw new Error('No real SSH'); } } });
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const call = (path, method = 'GET', body, headers = {}) => fetch(app.url + path, { method, headers: { Authorization: 'Bearer ' + app.token, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { app, call, calls, heldInputs, directory, config, profile, dependencies };
}

test('local device credential actions remain revision bound and translate only to fixed versioned management requests',async t=>{
  const setup=await fixture(t),path='/api/runtime/pairing';
  const status=await setup.call(path,'POST',{action:'device-status',expectedRevision:1});assert.equal(status.status,200);assert.deepEqual(await status.json(),{active:false,ready:true,accessScope:'published-services',origin:'https://example.invalid',deviceCode:'123456789'});
  for(const action of ['device-rotate','device-revoke'])assert.equal((await setup.call(path,'POST',{action,expectedRevision:1})).status,200);
  assert.deepEqual(setup.calls.service,[{resource:'pairing',method:'GET'},{resource:'pairing',method:'POST',body:{schemaVersion:2,kind:'native-device'}},{resource:'pairing',method:'DELETE',body:{schemaVersion:2,kind:'native-device'}}]);
  assert.equal((await setup.call(path,'POST',{action:'device-rotate',expectedRevision:2})).status,409);
  assert.equal((await setup.call(path,'POST',{action:'device-rotate',expectedRevision:1,password:'secret'})).status,400);assert.equal(setup.calls.service.length,3);assert.deepEqual(await setup.app.state.tasks(),[]);
});

test('local API exposes only actual account and admin URL; password reset clears transient input and persists no password', async t => {
  const setup = await fixture(t), response = await setup.call('/api/runtime/admin-account'); assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { account: secrets.adminAccount, managementUrl: new URL('/admin/', example.access.publicBaseUrl).href, expectedRevision: 1 });
  const password = 'new-user-entered-password';
  assert.equal((await setup.call('/api/runtime/admin-password', 'POST', { expectedRevision: 2, requestId: 'reset-stale', password })).status, 409);
  assert.equal(setup.calls.reset.length, 0);
  const changed = await setup.call('/api/runtime/admin-password', 'POST', { expectedRevision: 1, requestId: 'reset-valid', password }); assert.equal(changed.status, 200);
  assert.equal((await changed.json()).sessionsRevoked, true); assert.equal(setup.calls.reset[0].password, password); assert.equal(setup.heldInputs[0].password, '');
  const publicState = await (await setup.call('/api/state')).text(); assert.doesNotMatch(publicState, /new-user-entered-password|old-password-never-read|fixture-ops-token/);
  assert.deepEqual(await setup.app.state.tasks(), []);
  assert.equal((await setup.call('/api/runtime/admin-password', 'POST', { expectedRevision: 1, requestId: 'reset-hostile', password, userId: 'another-user' })).status, 422);
});

test('ops token is disclosed only by explicit authenticated revision-bound POST and never persisted or included in routine views', async t => {
  const setup = await fixture(t), path = '/api/runtime/admin-token', body = { expectedRevision: 1 };
  assert.equal((await fetch(setup.app.url + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).status, 401);
  assert.equal((await setup.call(path, 'POST', body, { Origin: 'https://evil.test' })).status, 403);
  assert.equal((await setup.call(path, 'POST', body, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await setup.call(path)).status, 404);
  assert.equal((await setup.call(path + '?configFile=elsewhere', 'POST', body)).status, 400);
  for (const invalid of [{}, { expectedRevision: 0 }, { expectedRevision: '1' }, { ...body, configFile: 'elsewhere' }, { ...body, key: 'clientSecret' }]) {
    const response = await setup.call(path, 'POST', invalid); assert.equal(response.status, 400); assert.doesNotMatch(await response.text(), /fixture-ops-token|old-password/);
  }
  assert.equal((await setup.call(path, 'POST', { expectedRevision: 2 })).status, 409);
  const disclosed = await setup.call(path, 'POST', body);
  assert.equal(disclosed.status, 200); assert.equal(disclosed.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await disclosed.json(), { token: secrets.opsToken, apiBaseUrl: `http://127.0.0.1:${example.internal.ports.api}` });
  for (const view of ['/api/state', '/api/runtime/admin-account', '/api/diagnostics']) {
    const response = await setup.call(view); assert.equal(response.status, 200); assert.doesNotMatch(await response.text(), /fixture-ops-token|old-password-never-read/);
  }
  assert.deepEqual(await setup.app.state.tasks(), []);
  assert.doesNotMatch(JSON.stringify(await setup.app.state.profile()) + JSON.stringify(await setup.app.state.runtimeReference()), /fixture-ops-token|old-password-never-read/);
});

test('token disclosure fails closed on protected config permissions, changed ownership and malformed token without echoing secrets', async t => {
  for (const code of ['EACCES', 'EPERM']) {
    const setup = await fixture(t, { configFailure: Object.assign(new Error(secrets.opsToken), { code }) });
    const response = await setup.call('/api/runtime/admin-token', 'POST', { expectedRevision: 1 });
    assert.equal(response.status, 403); const value = await response.json(); assert.equal(value.code, 'ADMIN_TOKEN_AUTHORIZATION_REQUIRED'); assert.ok(!JSON.stringify(value).includes(secrets.opsToken));
  }
  const foreign = await fixture(t); foreign.config.profile.deploymentId = 'another-deployment';
  assert.equal((await foreign.call('/api/runtime/admin-token', 'POST', { expectedRevision: 1 })).status, 409);
  const malformed = await fixture(t); malformed.config.secrets.opsToken = 'private-invalid-token\n';
  const rejected = await malformed.call('/api/runtime/admin-token', 'POST', { expectedRevision: 1 });
  assert.equal(rejected.status, 409); assert.doesNotMatch(await rejected.text(), /private-invalid-token/);
});

test('authenticated local services share the native revision protocol and reject alternate routes or origins', async t => {
  const setup = await fixture(t);
  assert.equal((await fetch(setup.app.url + '/api/runtime/services')).status, 401);
  assert.equal((await setup.call('/api/runtime/services', 'GET', undefined, { Origin: 'https://evil.test' })).status, 403);
  assert.equal((await setup.call('/api/runtime/services?host=evil.test')).status, 400);
  assert.equal((await setup.call('/api/runtime/services')).status, 200);
  const submitted = await setup.call('/api/runtime/services', 'PUT', { expectedRevision: 3, requestId: 'service-test', services: [] }); assert.equal(submitted.status, 202);
  assert.deepEqual(await submitted.json(), { taskId: 'service-test', revision: 4 });
  assert.equal((await setup.call('/api/runtime/services/tasks/service-test')).status, 200);
  assert.equal((await setup.call('/api/runtime/services', 'PUT', { expectedRevision: 3, requestId: 'service-test', services: [], url: 'https://evil.test' })).status, 400);
  assert.equal(setup.calls.service.length, 3); assert.deepEqual(setup.calls.service.map(item => item.method), ['GET', 'PUT', 'GET']);
  for (const path of ['/runtime-services/services.js', '/runtime-services/services.css']) { const asset = await fetch(setup.app.url + path); assert.equal(asset.status, 200); assert.doesNotMatch(await asset.text(), /fixture-ops-token/); }
});

test('service GET restores history after permission loss, while cached views never authorize service writes', async t => {
  const setup = await fixture(t);
  const live = await (await setup.call('/api/runtime/services')).json();
  assert.equal(live.readState.source, 'live'); assert.equal(live.capabilities.readOnly, false);
  setup.dependencies.operations.ownedRuntimeConfig = async () => { throw Object.assign(new Error(secrets.opsToken), { code: 'EPERM' }); };
  const response = await setup.call('/api/runtime/services'); assert.equal(response.status, 200);
  const history = await response.json(); assert.equal(history.readState.source, 'cache'); assert.equal(history.capabilities.readOnly, true);
  assert.equal(history.revision, 3); assert.equal(history.gateway.phase, 'unknown');
  assert.doesNotMatch(JSON.stringify(history), /fixture-ops-token|old-password/);
  const write = await setup.call('/api/runtime/services', 'PUT', { expectedRevision: 3, requestId: 'cached-service-write', services: [] });
  assert.ok(write.status >= 400); assert.equal(setup.calls.service.length, 1);
});

test('gateway upgrade is durable and idempotent, installs Domestic before Windows and never stores SSH credentials', { skip: process.platform !== 'win32' }, async t => {
  const setup = await fixture(t); const request = { expectedRevision: 1, requestId: 'gateway-test-1', sshPassword: 'fixture-ssh-transient' };
  const response = await setup.call('/api/runtime/gateway-upgrade', 'POST', request); assert.equal(response.status, 202); const task = await response.json(); await setup.app.tasks.settled();
  assert.deepEqual(setup.calls.upgrade.map(item => item.target), ['entry', 'domestic', 'windows']); assert.equal(setup.calls.upgrade[0].apply, true); assert.equal(setup.calls.upgrade[0].password, request.sshPassword);
  const stored = await setup.app.state.task(task.taskId); assert.equal(stored.status, 'completed'); assert.equal(stored.result.phase, 'runtime-upgraded'); assert.equal(stored.progress.stages.every(item => item.status === 'completed'), true);
  assert.doesNotMatch(JSON.stringify(stored), /fixture-ssh-transient|sshPassword|fixture-ops-token/);
  const replay = await setup.call('/api/runtime/gateway-upgrade', 'POST', { expectedRevision: 1, requestId: request.requestId }); assert.equal(replay.status, 202); assert.equal((await replay.json()).taskId, task.taskId); assert.equal(setup.calls.upgrade.length, 3);
  assert.equal((await setup.call('/api/runtime/gateway-upgrade', 'POST', { expectedRevision: 1, requestId: 'bad-path-1', configFile: 'C:\\other' })).status, 400);
});

test('unconfirmed Domestic upgrade prevents Windows changes and keeps an honest failed stage', { skip: process.platform !== 'win32' }, async t => {
  const setup = await fixture(t, { domesticResult: { status: 'unknown', stage: 'publish' } });
  const accepted = await (await setup.call('/api/runtime/gateway-upgrade', 'POST', { expectedRevision: 1, requestId: 'gateway-unknown' })).json(); await setup.app.tasks.settled();
  const task = await setup.app.state.task(accepted.taskId); assert.deepEqual(setup.calls.upgrade.map(item => item.target), ['entry', 'domestic']); assert.equal(task.status, 'failed'); assert.equal(task.progress.stages[0].status, 'unknown'); assert.equal(task.progress.stages[1].status, 'pending'); assert.match(task.error, /尚未确认/);
});

test('unconfirmed public entry repair prevents controller and local runtime upgrades', { skip: process.platform !== 'win32' }, async t => {
  const setup = await fixture(t, { entryResult: { status: 'unknown' } });
  const accepted = await (await setup.call('/api/runtime/gateway-upgrade', 'POST', { expectedRevision: 1, requestId: 'entry-unknown' })).json();
  await setup.app.tasks.settled();
  const task = await setup.app.state.task(accepted.taskId);
  assert.deepEqual(setup.calls.upgrade.map(item => item.target), ['entry']); assert.equal(task.status, 'failed');
  assert.equal(task.progress.stages[0].status, 'unknown'); assert.equal(task.progress.stages[1].status, 'pending');
});

test('Windows failure after Domestic success preserves completed remote stage and redacts private errors', { skip: process.platform !== 'win32' }, async t => {
  const setup = await fixture(t, { localFailure: true });
  const accepted = await (await setup.call('/api/runtime/gateway-upgrade', 'POST', { expectedRevision: 1, requestId: 'gateway-local-fail' })).json(); await setup.app.tasks.settled();
  const task = await setup.app.state.task(accepted.taskId); assert.equal(task.status, 'failed'); assert.equal(task.progress.stages[0].status, 'completed'); assert.equal(task.progress.stages[1].status, 'failed'); assert.match(task.progress.warning, /不代表两端均已回退/); assert.doesNotMatch(JSON.stringify(task), /fixture-ops-token|private failure/);
});

test('elevated native management accepts only fixed methods and constrained argument shapes', () => {
  const message = { type: 'request', id: '1', args: [] };
  for (const method of ['adminAccount', 'services']) assert.equal(validateRuntimeRequest({ ...message, method }).method, method);
  for (const request of [
    { ...message, method: 'serviceTask', args: ['../../path'] },
    { ...message, method: 'saveServices', args: [{ expectedRevision: 0, requestId: 'request-ok', services: [], path: '/private' }] },
    { ...message, method: 'resetAdminPassword', args: [{ expectedRevision: 1, requestId: 'request-ok', password: 'valid-password', userId: 'other' }] },
    { ...message, method: 'upgradeGateway', args: [{ expectedRevision: 1, requestId: 'request-ok', executable: 'evil.exe' }] },
    ...[[], [null], [{ expectedRevision: 0 }], [{ expectedRevision: '1' }], [{ expectedRevision: 1, configFile: 'other' }], [{ expectedRevision: 1 }, {}]].map(args => ({ ...message, method: 'adminToken', args })),
  ]) assert.throws(() => validateRuntimeRequest(request));
  assert.equal(validateRuntimeRequest({ ...message, method: 'resetAdminPassword', args: [{ expectedRevision: 1, requestId: 'request-ok', password: 'valid-password' }] }).method, 'resetAdminPassword');
  assert.equal(validateRuntimeRequest({ ...message, method: 'adminToken', args: [{ expectedRevision: 1 }] }).method, 'adminToken');
});
