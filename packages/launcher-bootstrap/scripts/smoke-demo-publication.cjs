// Explicit, isolated UI verification. All authorization and remote service writes are fixtures.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { resolve, join, relative, isAbsolute } = require('node:path');
const { pathToFileURL } = require('node:url');
const { mkdir, readFile, writeFile, stat } = require('node:fs/promises');
const { createServer } = require('node:net');
const root = resolve(__dirname, '../../..'), output = resolve(process.argv[2] || join(root, '.state', `demo-publication-ui-${Date.now()}`));
const inside = relative(join(root, '.state'), output);
if (!inside || inside.startsWith('..') || isAbsolute(inside)) throw new Error('Output must be a fresh child of the repository .state directory');
app.setPath('userData', join(output, 'electron')); app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
let server, window, occupied;
const checks = [], requests = [], writes = [], tasks = new Map(), rendererErrors = [];
const flags = { authorized: true, authorizationRequests: 0 };
const clone = value => structuredClone(value);
const business = { id: 'fixture-business', name: 'Existing business fixture', protocol: 'http',
  upstream: { host: '127.0.0.1', port: 3001, scheme: 'http' }, internalPort: 13001, domesticPort: 3001, access: 'public', enabled: true };
const model = { revision: 1, appliedRevision: 1, services: [clone(business)], appliedServices: [clone(business)], task: null,
  capabilities: { protocols: ['http', 'tcp', 'udp'], autoInternalPort: true, publicHttp: true }, ports: { publicHost: 'demo.example.test' }, gateway: { phase: 'ready', listeners: [] } };
const evaluate = code => window.webContents.executeJavaScript(code);
const click = id => evaluate(`document.getElementById(${JSON.stringify(id)}).click()`);
const nav = view => evaluate(`document.querySelector('.primary-nav [data-view=${JSON.stringify(view)}]').click()`);
const inputPort = port => evaluate(`{ const field=document.getElementById('demo-port-input'); field.value=${JSON.stringify(String(port))}; field.dispatchEvent(new Event('input',{bubbles:true})); }`);
async function until(check, message) {
  const deadline = Date.now() + 12000;
  do { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 70)); } while (Date.now() < deadline);
  throw new Error(message);
}
async function openWindow() {
  if (window && !window.isDestroyed()) window.destroy();
  window = new BrowserWindow({ show: false, width: 1224, height: 860,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, partition: `demo-publication-${Date.now()}` } });
  window.webContents.session.webRequest.onBeforeRequest((details, done) => done({ cancel: !details.url.startsWith(server.url + '/') }));
  window.webContents.on('console-message', (_event, level, message) => { if (level >= 3) rendererErrors.push(message); });
  await window.loadURL(`${server.url}/#token=${server.token}`);
  await until(() => evaluate(`document.getElementById('connection-label').textContent === '本机已连接' && !!document.querySelector('[name="deploymentId"]').value`), 'Console did not initialize');
}
async function freePort() {
  const socket = createServer(); await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port; await new Promise(resolve => socket.close(resolve)); return port;
}
async function main() {
  assert.equal(await stat(output).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; }), false, 'Output must not already exist');
  await mkdir(output, { recursive: true }); await app.whenReady();
  const [{ startBootstrapServer }, { BootstrapState }, { createPlan }, { validateServiceRules }] = await Promise.all([
    import(pathToFileURL(resolve(__dirname, '../src/server.mjs'))), import(pathToFileURL(resolve(__dirname, '../src/state.mjs'))),
    import(pathToFileURL(resolve(__dirname, '../src/plan.mjs'))), import(pathToFileURL(resolve(__dirname, '../../launcher-runtime/src/service-rules.mjs')))
  ]);
  const directory = join(output, 'state'), profile = JSON.parse(await readFile(resolve(__dirname, '../examples/windows-internal.example.json'), 'utf8'));
  profile.internal.dataDir = join(directory, 'runtime');
  const state = new BootstrapState(directory); await state.initialize(); await state.saveProfile(profile, 0);
  const configFile = join(profile.internal.dataDir, 'runtime.json'), config = { schemaVersion: 1, profile, serviceInstall: { schemaVersion: 1 } };
  await state.saveRuntimeReference({ schemaVersion: 1, configFile, deploymentId: profile.deploymentId, profileDigest: createPlan(profile).profileDigest, profileRevision: 1 });
  const options = { stateDir: directory, port: 0, runtimeBundle: { coreDir: join(directory, 'core'), postgresDir: join(directory, 'postgres') },
    runtimeDependencies: { verifyBundle: async () => true, verifyNetworkBundle: async () => false,
      siteAccessHealth: { probe: async () => { throw new Error('No network health probe in this UI fixture'); } },
      operations: { ownedRuntimeConfig: async file => { assert.equal(file, configFile); if (!flags.authorized) throw Object.assign(new Error('fixture protected configuration'), { code: 'EPERM' }); return config; },
        readStatus: async () => ({ state: 'ready' }) },
      serviceOperations: { inspectInstalledWindowsService: async () => ({ installed: true, owned: true, state: 'Running', ready: true }) },
      adminOperations: { requestServices: async (owned, request) => {
        assert.equal(owned, config);
        if (request.method === 'PUT') {
          const body = request.body, previous = tasks.get(body.requestId);
          if (previous) return { taskId: previous.id, revision: previous.revision };
          assert.equal(flags.authorized, true); assert.equal(body.expectedRevision, model.revision);
          const services = validateServiceRules(profile, body.services.map((rule, index) => ({ ...rule, internalPort: rule.internalPort ?? 47000 + index })));
          const task = { id: body.requestId, revision: ++model.revision, status: 'queued', services, events: [] };
          model.services = clone(services); model.task = task; tasks.set(task.id, task); writes.push(clone(body));
          return { taskId: task.id, revision: task.revision };
        }
        if (request.taskId) {
          const task = tasks.get(request.taskId);
          if (!task) throw Object.assign(new Error('Fixture task not found'), { code: 'SERVICE_TASK_NOT_FOUND', status: 404 });
          task.status = 'completed'; model.appliedServices = clone(task.services); model.appliedRevision = task.revision;
          return clone(task);
        }
        return clone(model);
      } } },
    inspectors: { local: async () => { throw new Error('No host inspection'); }, domestic: async () => { throw new Error('No SSH'); } } };
  const launch = async () => {
    server = await startBootstrapServer(options);
    server.runtime.elevationStatus = () => ({ available: true, elevated: flags.authorized, requesting: false });
    server.runtime.ensureElevated = async () => { flags.authorizationRequests++; requests.push('permission'); flags.authorized = true; return server.runtime.elevationStatus(); };
    server.server.on('request', request => { if (/^\/api\/demo\/(start|restart|publish|stop)$/.test(request.url)) requests.push(request.url); });
  };
  await launch(); await server.runtime.services(); await server.close(); flags.authorized = false; await launch();
  for (let opening = 0; opening < 2; opening++) {
    await openWindow(); await nav('services');
    await until(() => evaluate(`document.querySelector('#local-services-root [data-role="list"]')?.textContent.includes('Existing business fixture')`), 'Saved service list did not appear automatically');
    assert.match(await evaluate(`document.querySelector('#local-services-root [data-role="revision"]').textContent`), /已保存记录.*待核对/);
    assert.equal(await evaluate(`document.querySelector('#local-services-root [data-action="add"]').disabled`), true);
    assert.equal(flags.authorizationRequests, 0); assert.equal(writes.length, 0);
  }
  checks.push('Fresh backend and two fresh windows automatically show readonly cached services: zero authorization and zero PUT');
  await nav('overview'); await click('demo-start');
  await until(() => server.demo.status().publication.state === 'published', 'Single click did not publish Demo');
  await until(() => evaluate(`!document.getElementById('demo-public-details').hidden && !document.getElementById('demo-stop').disabled`), 'Published address did not appear');
  assert.deepEqual(requests.slice(0, 3), ['permission', '/api/demo/start', '/api/demo/publish']);
  assert.equal(flags.authorizationRequests, 1); assert.equal(writes.length, 1);
  assert.equal(await evaluate(`document.querySelector('dialog:modal') !== null`), false);
  assert.deepEqual(model.appliedServices.find(rule => rule.id === business.id), business);
  const first = server.demo.status();
  assert.equal((await fetch(first.healthUrl).then(response => response.json())).instanceId, first.instanceId);
  checks.push('One click requests fixture permission, starts the real loopback Demo and publishes once without a configuration dialog');
  const port = await freePort(); await inputPort(port); await click('demo-apply-port');
  await until(() => server.demo.status().port === port && server.demo.status().publication.state === 'published', 'Edited port was not applied');
  await until(() => evaluate(`document.getElementById('demo-port').textContent === '${port}' && document.getElementById('demo-apply-port').disabled`), 'Edited port UI did not settle');
  assert.equal(requests.filter(path => path === '/api/demo/restart').length, 1);
  assert.equal(requests.filter(path => path === '/api/demo/publish').length, 1, 'A published restart must not publish twice');
  assert.equal(model.appliedServices.find(rule => rule.id === first.publication.serviceId).upstream.port, port);
  assert.equal(server.demo.status().publication.applied.domesticPort, first.publication.applied.domesticPort);
  assert.equal((await fetch(server.demo.status().healthUrl).then(response => response.json())).listening.port, port);
  assert.equal(await evaluate(`document.querySelector('dialog:modal') !== null`), false);
  checks.push('Editing the port updates the real local listener and recorded upstream, preserving the independent Domestic port without a second publication');
  await click('demo-stop'); await until(() => !server.demo.status().running && !server.demo.status().publication.busy, 'Demo did not stop');
  await until(() => evaluate(`!document.getElementById('demo-start').disabled`), 'Start button not ready after stop');
  assert.deepEqual(model.appliedServices, [business]);
  occupied = createServer(); await new Promise(resolve => occupied.listen(0, '127.0.0.1', resolve));
  await inputPort(occupied.address().port); const beforeConflict = writes.length; await click('demo-start');
  await until(() => evaluate(`document.querySelector('[data-role="editor-dialog"]')?.matches(':modal')`), 'Occupied port did not open the configuration dialog');
  assert.equal(writes.length, beforeConflict); assert.equal(server.demo.status().running, false); assert.equal(occupied.listening, true);
  assert.equal(await evaluate(`Number(document.querySelector('[data-role="editor"] [name="upstreamPort"]').value)`), occupied.address().port);
  assert.equal(await evaluate(`document.getElementById('demo-public-details').hidden`), true);
  checks.push('An occupied local port opens the native configuration dialog, preserves the occupied listener, and creates no mapping or public success link');
  const recoveryPort = await freePort();
  await evaluate(`{ const field=document.querySelector('[data-role="editor"] [name="upstreamPort"]'); field.value='${recoveryPort}'; field.dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('[data-role="form-save"]').click(); }`);
  await until(() => server.demo.status().port === recoveryPort && server.demo.status().publication.state === 'published', 'Saving a replacement port did not start and publish the stopped Demo');
  await until(() => evaluate(`document.querySelector('dialog:modal') === null`), 'Successful recovery did not close the dialog');
  assert.equal(writes.length, beforeConflict + 1); assert.equal(occupied.listening, true);
  assert.equal((await fetch(server.demo.status().healthUrl).then(response => response.json())).listening.port, recoveryPort);
  assert.equal(model.appliedServices.find(rule => rule.id === first.publication.serviceId).upstream.port, recoveryPort);
  assert.deepEqual(model.appliedServices.find(rule => rule.id === business.id), business);
  checks.push('Saving a replacement port from the conflict dialog starts a previously stopped Demo and publishes exactly once without touching other services or the occupied listener');
  assert.equal(rendererErrors.length, 0, rendererErrors.join('\n'));
  await writeFile(join(output, 'result.json'), JSON.stringify({ status: 'passed', checkedAt: new Date().toISOString(), checks,
    authorization: 'fixture-only; no UAC', network: 'loopback HTTP only; no SSH or public gateway', rendererSandbox: true,
    authorizationRequests: flags.authorizationRequests, serviceWrites: writes.length, requests }, null, 2) + '\n');
  process.stdout.write(JSON.stringify({ status: 'passed', checks: checks.length, output }) + '\n');
}
main().catch(async error => {
  process.exitCode = 1;
  await writeFile(join(output, 'failure.json'), JSON.stringify({ message: error.message, stack: error.stack, checks, requests, rendererErrors,
    ui: window && !window.isDestroyed() ? await evaluate(`({view:document.body.dataset.view,message:document.getElementById('message')?.textContent,demo:document.getElementById('demo-status')?.textContent,formError:document.querySelector('[data-role="form-error"]')?.textContent})`).catch(() => null) : null }, null, 2)).catch(() => {});
  process.stderr.write(error.stack + '\n');
}).finally(async () => {
  if (window && !window.isDestroyed()) window.destroy();
  if (occupied?.listening) await new Promise(resolve => occupied.close(resolve));
  flags.authorized = true;
  try { if (server) await server.close(); } catch (error) { process.exitCode = 1; process.stderr.write(error.message + '\n'); }
  app.exit(process.exitCode || 0);
});
