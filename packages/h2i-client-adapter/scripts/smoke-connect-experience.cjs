// Isolated Connect experience check: real disk, bridge, preload and renderer;
// all account, device, tunnel and DNS operations use explicit local fixtures.
const { app, BrowserWindow, ipcMain, session: electronSession } = require('electron');
const { spawn } = require('node:child_process');
const { resolve, join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { mkdir, readFile, writeFile } = require('node:fs/promises');
const assert = require('node:assert/strict');
const output = resolve(process.argv[2] || `.state/connect-experience-${Date.now()}`);
const phase = process.argv[3];
const userData = join(output, 'client-data');
const source = resolve(__dirname, '..');
app.setPath('userData', phase ? userData : join(output, 'coordinator'));
app.disableHardwareAcceleration(); app.on('window-all-closed', () => {});
let window, bridge; const checks = [];
const evaluate = code => window.webContents.executeJavaScript(code);
const state = () => evaluate('window.nativeH2i.state()');
const click = id => evaluate(`document.getElementById(${JSON.stringify(id)}).click()`);
const historyClick = (action, id) => evaluate(`document.querySelector('[data-action="${action}"][data-connection-id="${id}"]').click()`);
async function until(check, message) {
  const deadline = Date.now() + 15000;
  do { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 80)); } while (Date.now() < deadline);
  throw new Error(message);
}
async function refreshUi() {
  await evaluate('document.getElementById("retry-state").click()');
  await new Promise(resolve => setTimeout(resolve, 100));
}
async function shot(name, element) {
  if (element) await evaluate(`document.getElementById(${JSON.stringify(element)}).scrollIntoView({block:'start',behavior:'instant'})`);
  await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
  await writeFile(join(output, name), (await window.webContents.capturePage()).toPNG());
}
async function runPhase(name) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS|NODE_PATH|QP_TUNNEL_SOURCE_ROOT)$/i.test(key)) delete env[key];
  await new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [__filename, output, name], { env, windowsHide: true, shell: false, stdio: 'inherit' });
    const timer = setTimeout(() => { child.kill(); reject(new Error(`Connect smoke phase ${name} timed out`)); }, 60000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => { clearTimeout(timer); code === 0 ? resolvePromise() : reject(new Error(`Connect smoke phase ${name} exited ${code}`)); });
  });
}
async function fixtures() {
  const { ensurePki } = await import(pathToFileURL(resolve(source, '../launcher-runtime/src/pki.mjs')));
  const pki = await ensurePki(join(output, 'fixture-pki'), 'connect-ui-fixture', ['localhost']);
  const caPem = await readFile(pki.caFile, 'utf8');
  const profile = (deploymentId, origin) => ({ schemaVersion: 1, kind: 'launcher-native-h2i-client-profile', deploymentId,
    config: { productId: 'mx-h2i', bootstrapApiBaseUrl: origin, internalApiBaseUrl: origin, sdkGatewayBaseUrl: origin,
      domesticRelayHost: 'relay.example.test', domesticRelayPort: 51820, splitDnsDomains: 'lab.internal' },
    identity: { issuer: `${origin}/identity` }, network: { subnet: '10.203.0.0/24', clientSubnet: '10.204.0.0/24', internalAddress: '10.203.0.2', domesticAddress: '10.203.0.1', lanCidrs: [] },
    dns: { server: '10.203.0.2', port: 53, matchDomains: ['lab.internal'] }, trust: { caFingerprint: pki.fingerprint, caPem, publicTls: 'system' } });
  await writeFile(join(output, 'profile-a.json'), JSON.stringify(profile('fixture-alpha', 'https://alpha.example.test')));
  await writeFile(join(output, 'profile-b.json'), JSON.stringify(profile('fixture-beta', 'https://beta.example.test')));
}
async function childMain() {
  await mkdir(userData, { recursive: true }); await app.whenReady();
  const { createConnectionStore } = await import(pathToFileURL(join(source, 'src/connection-store.mjs')));
  const { importClientProfileFiles } = await import(pathToFileURL(join(source, 'src/profile.mjs')));
  const { createNativeH2iClient } = await import(pathToFileURL(join(source, 'src/client.mjs')));
  const { registerNativeH2iBridge } = await import(pathToFileURL(join(source, 'src/electron.mjs')));
  const { clearOwnedApplicationSessions } = await import(pathToFileURL(join(source, 'src/application-sessions.mjs')));
  const ownedWindows = new Set(), ownedSessions = new Map();
  const a = await importClientProfileFiles(join(output, 'profile-a.json'));
  const fault = { stop: false, dns: false, auth: false, state: false, offset: 0 };
  const operations = { login: 0, connect: 0, stop: 0, ownershipReleased: 0, requests: [] };
  const now = () => Date.now() + fault.offset;
  let activeImported = null;
  function sessionFor(imported) {
    const lease = { leaseId: 'fixture-lease', userId: 'fixture-user', installId: 'fixture-install', deviceId: 'fixture-device',
      productId: 'mx-h2i', publicKey: 'A'.repeat(43) + '=', status: 'active', expiresAt: new Date(now() + 7200000).toISOString(), leaseIp: '10.204.0.1', capability: 'fixture-lease-secret' };
    return { lease, wireGuard: { privateKey: 'fixture-private-key', publicKey: lease.publicKey },
      snapshot: { appId: 'mx-h2i', userId: lease.userId, mode: 'user', overlayPolicy: { productId: 'mx-h2i', identityKind: 'user', leaseIp: lease.leaseIp }, dns: { matchDomains: ['lab.internal'] } },
      routePlan: { internalBaseUrl: imported.profile.config.internalApiBaseUrl, internalControlIp: '10.203.0.2', domesticGatewayIp: '10.203.0.1', dnsServer: '10.203.0.2',
        domesticRelayEndpoint: 'relay.example.test:51820', domesticRelayPublicKey: 'B'.repeat(43) + '=', h2iDirectEnabled: false,
        routeCidrs: ['10.203.0.0/24', '10.204.0.0/24'], allowedIps: [lease.leaseIp + '/32'] } };
  }
  const core = { createLauncherClient: () => ({ enrollLease: async () => sessionFor(activeImported).lease }),
    createLauncherNetworkSession: async () => sessionFor(activeImported), routePlanFromSnapshot: () => sessionFor(activeImported).routePlan };
  const wireguard = { connectLauncherWireGuardPeer: async () => { operations.connect++; return { ok: true }; },
    stopLauncherWireGuardPeer: async () => { operations.stop++; return { ok: !fault.stop }; },
    getLauncherWireGuardPeerStatus: async () => ({ active: true, interfaceName: 'fixture-tunnel', peers: [{ publicKey: 'B'.repeat(43) + '=', latestHandshakeSeconds: 1 }] }),
    probeLauncherWireGuardRoute: async () => ({ ok: true }), getLauncherWireGuardNrptStatus: async () => ({}),
    validateLauncherWindowsNrptDesiredState: () => ({ ready: true }), getLauncherWireGuardSplitDnsStatus: async () => ({ ready: true }) };
  function clientFactory({ imported }) {
    activeImported = imported;
    const fetchImpl = async (input, options = {}) => {
      const url = new URL(input); assert.equal(url.origin, imported.profile.config.bootstrapApiBaseUrl);
      operations.requests.push(url.pathname);
      const response = value => ({ ok: true, status: 200, json: async () => value });
      if (url.pathname === '/internal/v1/sdk/oauth/token') {
        operations.login++;
        if (fault.auth) return { ok: false, status: 401 };
        return response({ token: { access_token: 'fixture-access-secret', token_type: 'Bearer', auth_provider: 'local-password', audience: 'mx-sdk',
          principal: { kind: 'user', userId: 'fixture-user' }, subject: 'user:fixture-user', expires_at: new Date(now() + 7200000).toISOString() } });
      }
      if (url.pathname === '/internal/v1/mincave/session') return response({ allowed: true, userId: 'fixture-user', authProvider: 'local-password', role: 'employee', applications: [] });
      if (url.pathname === '/internal/v1/mincave/devices') return response({ userId: 'fixture-user', devices: [{ deviceId: 'registered-only', deviceLabel: '登记设备（夹具）', platform: 'windows', lastSeenAt: '2020-01-01T00:00:00Z' }] });
      if (url.pathname === '/internal/v1/launcher-network/leases/fixture-lease/domestic-peer/sync') return response({ domesticPeerSync: { status: 'passed', execution: 'executed' } });
      if (url.pathname === '/internal/v1/launcher-network/leases/fixture-lease/release') return response({ released: true });
      throw new Error(`Unexpected fixture API request: ${url.pathname}`);
    };
    return createNativeH2iClient({ imported, core, wireguard, fetchImpl, now });
  }
  window = new BrowserWindow({ show: false, width: 1224, height: 1000, webPreferences: { preload: join(source, 'electron/preload.cjs'),
    sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  window.webContents.session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith('file:') }));
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const pageUrl = pathToFileURL(join(source, 'ui/index.html')).href;
  const guardedIpc = { handle: (channel, handler) => ipcMain.handle(channel, (event, action, input) => {
    if (fault.state && action === 'state') throw new Error('Fixture state read unavailable');
    return handler(event, action, input);
  }), removeHandler: channel => ipcMain.removeHandler(channel) };
  bridge = registerNativeH2iBridge({ ipcMain: guardedIpc, window, pageUrl, core, wireguard, clientFactory, connectionStore: createConnectionStore({ directory: userData }),
    onConnectionChanged: () => clearOwnedApplicationSessions(ownedWindows, ownedSessions),
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [join(output, 'profile-b.json')] }), showMessageBox: async () => ({ response: 1 }) },
    pairer: async input => { assert.equal(input.origin, 'https://alpha.example.test'); return a; },
    openApplication: async () => { throw new Error('No application may be opened by this fixture'); },
    networkHost: { status: async () => ({ available: true, reason: '隔离网络夹具，未修改系统网络。' }),
      prepare: async () => ({ installation: { installId: 'fixture-install', deviceId: 'fixture-device', keyPair: { privateKey: 'fixture-private-key', publicKey: 'A'.repeat(43) + '=' } },
        context: { userDataDir: join(output, 'unused-network'), profileName: 'fixture-tunnel', windowsNetworkService: { tunnel: async () => { throw new Error('Real network service forbidden'); } },
          acquireOwnership: async () => ({ release: async () => { operations.ownershipReleased++; } }) }, engineOptions: { verifyDns: async () => !fault.dns } }) } });
  await window.loadURL(pageUrl);
  await until(() => evaluate('document.getElementById("notice").textContent!=="正在初始化…"'), 'Connect UI did not initialize');
  assert.equal(await evaluate('typeof require'), 'undefined');
  assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'), true);
  const initial = await state();
  // Phase assertions are deliberately kept in this script: each restart uses
  // the actual store/bridge modules and the actual renderer loaded from disk.
  if (phase === 'seed') {
    assert.equal(initial.profile, null); assert.equal(initial.connections.length, 0);
    await evaluate(`document.getElementById('pair-origin').value='https://alpha.example.test';document.getElementById('pair-code').value='123456789';document.getElementById('pair-password').value='87654321';document.getElementById('pair').requestSubmit();`);
    await until(async () => (await state()).profile?.deploymentId === 'fixture-alpha', 'Pairing did not select first connection');
    await until(() => evaluate('!document.getElementById("import").disabled'), 'Pairing did not settle');
    assert.equal(await evaluate('document.getElementById("pair-password").value'), '');
    await click('import'); await until(async () => (await state()).profile?.deploymentId === 'fixture-beta', 'Import did not select second connection');
    await until(() => evaluate('!document.getElementById("import").disabled'), 'Import did not settle');
    const values = (await state()).connections, alpha = values.find(value => value.deploymentId === 'fixture-alpha');
    await historyClick('select-connection', alpha.id); await until(async () => (await state()).profile?.deploymentId === 'fixture-alpha', 'History selection did not restore first connection');
    await until(() => evaluate('!document.getElementById("login-button").disabled'), 'Selection did not settle');
    await evaluate(`document.getElementById('account').value='fixture-user';document.getElementById('password').value='fixture-account-password';document.getElementById('login').requestSubmit();`);
    await until(async () => (await state()).client?.authenticated === true, 'Fixture account login failed');
    await until(() => evaluate('!document.getElementById("connect").disabled'), 'Login did not settle');
    assert.equal(await evaluate('document.getElementById("password").value'), '');
    await click('connect'); await until(async () => (await state()).client?.network?.connected === true, 'Fixture network evidence did not become ready');
    await until(() => evaluate('document.getElementById("status").classList.contains("ready")'), 'Ready badge did not render');
    assert.equal(await evaluate('document.getElementById("diagnostics-details").open'), false);
    assert.equal((await state()).client.diagnostics.steps.find(step => step.id === 'application').status, 'unknown');
    checks.push('pair and import persist public profiles, history selection uses the trusted bridge, login and pairing inputs are cleared');
    await shot('connected.png');
    fault.offset = 31001; await refreshUi();
    assert.equal((await state()).client.network.connected, false);
    await until(() => evaluate('!document.getElementById("status").classList.contains("ready")'), 'Expired evidence kept its ready badge');
    checks.push('network evidence older than 30 seconds loses ready status; application availability remains unverified');
    fault.offset = 0; fault.dns = true;
    await until(() => evaluate('!document.getElementById("diagnose").disabled'), 'Diagnostic refresh remained disabled'); await click('diagnose');
    await until(async () => (await state()).client?.diagnostics?.steps.find(step => step.id === 'dns')?.status === 'failed', 'DNS failure was not diagnosed separately');
    await until(() => evaluate('document.querySelector("[data-step-id=dns]")?.dataset.status==="failed"'), 'DNS failure did not render');
    assert.equal(await evaluate('document.getElementById("diagnostics-next-step").hidden'), false);
    assert.match(await evaluate('document.getElementById("diagnostics-message").textContent'), /DNS|解析/);
    assert.match(await evaluate('document.getElementById("diagnostics-action").textContent'), /核对|检查/);
    assert.equal(await evaluate('document.getElementById("diagnostics-details").open'), true);
    await evaluate('document.getElementById("diagnostics-details").open=false'); await refreshUi();
    assert.equal(await evaluate('document.getElementById("diagnostics-details").open'), false);
    await evaluate('document.getElementById("diagnostics-details").open=true');
    checks.push('normal diagnostics collapse, failure expands once, and a later read preserves the user disclosure choice');
    await shot('diagnostics.png', 'diagnostics-panel'); checks.push('layered diagnostics render the failed DNS step and actionable guidance without claiming the application is online');
    await evaluate('document.querySelector("[data-step-id=dns]").scrollIntoView({block:"center",behavior:"instant"})'); await shot('diagnostics-dns.png');
    fault.dns = false; fault.stop = true;
    await until(() => evaluate('!document.getElementById("disconnect").disabled'), 'Diagnostic refresh did not settle'); await click('disconnect');
    await until(async () => (await state()).client?.network?.cleanupPending === true, 'Failed cleanup did not retain ownership state');
    await until(() => evaluate('!document.getElementById("disconnect").disabled'), 'Failed cleanup did not settle');
    assert.equal(operations.ownershipReleased, 0);
    const beta = (await state()).connections.find(value => value.deploymentId === 'fixture-beta');
    assert.match(await evaluate(`window.nativeH2i.selectConnection('${beta.id}').then(()=>'',error=>error.message)`), /断开/);
    assert.match(await evaluate(`window.nativeH2i.forgetConnection('${alpha.id}').then(()=>'',error=>error.message)`), /断开/);
    checks.push('failed disconnect retains network ownership and blocks switching or forgetting the current connection');
    fault.stop = false; await click('disconnect'); await until(async () => !(await state()).client?.network && !(await state()).client?.leasePending, 'Cleanup retry did not finish');
    assert.equal(operations.ownershipReleased, 1);
    await until(() => evaluate(`!document.querySelector('[data-action="select-connection"][data-connection-id="${beta.id}"]').disabled`), 'History remained locked after cleanup');
    const applicationSession = electronSession.fromPartition('fixture-owned-application'), unrelatedSession = electronSession.fromPartition('fixture-unrelated-application');
    await applicationSession.cookies.set({ url: 'https://owned.example.test', name: 'session', value: 'fixture-app-cookie', secure: true });
    await unrelatedSession.cookies.set({ url: 'https://other.example.test', name: 'session', value: 'fixture-other-cookie', secure: true });
    const applicationWindow = new BrowserWindow({ show: false, webPreferences: { session: applicationSession, sandbox: true, contextIsolation: true, nodeIntegration: false } });
    ownedWindows.add(applicationWindow); ownedSessions.set('owned', applicationSession); await applicationWindow.loadURL('about:blank');
    await historyClick('select-connection', beta.id); await until(async () => (await state()).profile?.deploymentId === 'fixture-beta', 'Last selection was not saved');
    await until(() => evaluate('document.getElementById("origin").textContent==="https://beta.example.test"&&!document.getElementById("import").disabled'), 'Last selection did not settle');
    assert.equal(applicationWindow.isDestroyed(), true); assert.equal(ownedWindows.size, 0); assert.equal(ownedSessions.size, 0);
    assert.equal((await applicationSession.cookies.get({})).length, 0);
    assert.equal((await unrelatedSession.cookies.get({}))[0].value, 'fixture-other-cookie');
    checks.push('switching connections closes owned application windows and clears their real Electron cookies while another isolated partition remains untouched');
    await shot('recent-connections.png', 'recent-connections');
  } else if (phase === 'restore') {
    assert.equal(initial.profile.deploymentId, 'fixture-beta'); assert.equal(initial.connections.length, 2);
    assert.equal(initial.client.authenticated, false); assert.equal(initial.client.network, null); assert.equal(initial.client.leasePending, false);
    assert.equal(operations.login, 0); assert.equal(operations.connect, 0);
    assert.doesNotMatch(await evaluate('document.getElementById("connection-list").textContent'), /在线|已连接/);
    assert.equal(await evaluate('document.getElementById("diagnose").textContent'), '检查本机组件');
    await click('diagnose'); await until(() => evaluate('!document.getElementById("diagnose").disabled'), 'Local component check did not settle');
    assert.equal(operations.requests.length, 0); assert.equal(operations.connect, 0);
    assert.match(await evaluate('document.getElementById("diagnostics-component").textContent'), /组件|夹具/);
    fault.state = true; await refreshUi();
    await until(() => evaluate('document.getElementById("diagnose").textContent==="重新读取状态"'), 'Failed IPC read did not offer read-only recovery');
    assert.equal(await evaluate('document.getElementById("diagnose").disabled'), false);
    fault.state = false; await click('diagnose');
    await until(() => evaluate('document.getElementById("diagnose").textContent==="检查本机组件"&&!document.getElementById("diagnose").disabled'), 'Read-only diagnostic retry did not recover');
    assert.equal(operations.requests.length, 0); assert.equal(operations.connect, 0);
    checks.push('signed-out component checks and state-read recovery use no account request or network apply; DNS failures show their next action above the full list');
    const alpha = initial.connections.find(value => value.deploymentId === 'fixture-alpha');
    await historyClick('select-connection', alpha.id); await until(async () => (await state()).profile?.deploymentId === 'fixture-alpha', 'Restored history did not switch');
    await until(() => evaluate('document.getElementById("origin").textContent==="https://alpha.example.test"&&!document.getElementById("import").disabled'), 'Restored selection did not settle');
    checks.push('a separate Electron process restores the last selection and both saved entries without restoring authentication, leases or online state');
  } else if (phase === 'damaged') {
    assert.equal(initial.profile, null); assert.equal(initial.connections.length, 2);
    assert.ok(initial.connectionStoreError); assert.equal(initial.connections.filter(value => value.available).length, 1);
    assert.equal(await evaluate('document.getElementById("connection-store-warning").hidden'), false);
    assert.doesNotMatch(await evaluate('document.getElementById("connection-list").textContent'), /1970/);
    const invalid = initial.connections.find(value => !value.available), valid = initial.connections.find(value => value.available);
    await historyClick('select-connection', valid.id); await until(async () => (await state()).profile?.deploymentId === 'fixture-beta', 'A valid alternative could not be selected explicitly');
    await until(() => evaluate(`!document.querySelector('[data-action="forget-connection"][data-connection-id="${invalid.id}"]').disabled`), 'Invalid history removal did not become available');
    await historyClick('forget-connection', invalid.id); await until(async () => (await state()).connections.length === 1, 'Invalid history entry was not removed');
    await until(() => evaluate('document.querySelectorAll("#connection-list article").length===1&&!document.getElementById("import").disabled'), 'History removal did not settle');
    checks.push('a damaged current profile is not trusted or silently replaced by another saved connection; explicit selection and removal recover the store');
    await shot('recovered-history.png', 'recent-connections');
  } else if (phase === 'final') {
    assert.equal(initial.profile.deploymentId, 'fixture-beta'); assert.equal(initial.connections.length, 1);
    assert.equal(initial.connectionStoreError, null); assert.equal(initial.client.authenticated, false); assert.equal(initial.client.network, null);
    checks.push('another real process restart preserves explicit invalid-record removal and the repaired selection');
  } else throw new Error('Unexpected smoke phase');
  const disk = await readFile(join(userData, 'connections.json'), 'utf8');
  for (const secret of ['87654321', 'fixture-account-password', 'fixture-access-secret', 'fixture-lease-secret', 'fixture-private-key', 'PRIVATE KEY']) assert.ok(!disk.includes(secret), `Secret persisted: ${secret}`);
  await bridge.close(); bridge = null; window.destroy();
  await writeFile(join(output, `${phase}.json`), JSON.stringify({ passed: true, checks, fixtureOperations: operations, rendererSandbox: true }, null, 2) + '\n');
}
(async () => {
  await mkdir(output, { recursive: true });
  if (phase) await childMain();
  else {
    await fixtures();
    for (const name of ['seed', 'restore']) await runPhase(name);
    const file = join(userData, 'connections.json'), saved = JSON.parse(await readFile(file, 'utf8'));
    saved.entries.find(entry => entry.id === saved.currentId).profile.trust.caFingerprint = '0'.repeat(64);
    await writeFile(file, JSON.stringify(saved, null, 2) + '\n');
    for (const name of ['damaged', 'final']) await runPhase(name);
    const phases = await Promise.all(['seed', 'restore', 'damaged', 'final'].map(async name => JSON.parse(await readFile(join(output, `${name}.json`), 'utf8'))));
    await writeFile(join(output, 'result.json'), JSON.stringify({ passed: true, checks: phases.flatMap(value => value.checks), processRestarts: 3,
      realOperations: ['isolated-public-profile-storage', 'Electron-IPC-renderer'], accountAndNetwork: 'fixtures-only', systemNetworkChanged: false, existingUserDataRead: false }, null, 2) + '\n');
  }
  app.exit(0);
})().catch(async error => {
  await bridge?.close().catch(() => {});
  await writeFile(join(output, phase ? `${phase}-error.json` : 'result.json'), JSON.stringify({ passed: false, checks, error: error.stack }, null, 2)).catch(() => {});
  console.error(error.stack); app.exit(1);
});
