// Explicit isolated Electron checks. Runtime administration is fixture-only;
// only the loopback Demo starts a real listener. No host installation is allowed.
const { app, BrowserWindow } = require('electron');
const { resolve, join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { mkdir, readFile, writeFile } = require('node:fs/promises');
const { createServer } = require('node:net');
const assert = require('node:assert/strict');
const output = resolve(process.argv[2] || `.state/qp-tunnel-product-ui-${Date.now()}`);
app.setPath('userData', join(output, 'electron'));
app.disableHardwareAcceleration(); app.on('window-all-closed', () => {});
let server, window, occupiedPortServer; const checks = [];
const evaluate = code => window.webContents.executeJavaScript(code);
async function until(check, message) {
  const deadline = Date.now() + 10000;
  do { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 80)); } while (Date.now() < deadline);
  throw new Error(message);
}
const click = id => evaluate(`document.getElementById(${JSON.stringify(id)}).click()`);
const edit = (name, value) => evaluate(`{const input=document.querySelector(${JSON.stringify(`[name="${name}"]`)});input.value=${JSON.stringify(value)};input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));}`);
const navigate = view => evaluate(`document.querySelector('[data-view='+${JSON.stringify(view)}+']').click()`);
const demoPort = value => evaluate(`{const input=document.getElementById('demo-port-input');input.value=${JSON.stringify(String(value))};input.dispatchEvent(new Event('input',{bubbles:true}));}`);
async function listenOnLoopback(listener) {
  await new Promise((resolve, reject) => { listener.once('error', reject); listener.listen({ host: '127.0.0.1', port: 0, exclusive: true }, resolve); });
  return listener.address().port;
}
const closeListener = listener => new Promise(resolve => listener.close(resolve));
const request = async path => {
  const response = await fetch(server.url + path, { headers: { Authorization: `Bearer ${server.token}` } });
  assert.equal(response.status, 200); return response.json();
};
async function openWindow() {
  if (window && !window.isDestroyed()) window.destroy();
  window = new BrowserWindow({ show: false, width: 1224, height: 1000, webPreferences: {
    sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, partition: `product-${Date.now()}-${checks.length}`
  } });
  await window.loadURL(`${server.url}/#token=${server.token}`);
  await until(() => evaluate(`document.getElementById('connection-label').textContent==='本机已连接'&&!!document.querySelector('[name="deploymentId"]').value`), 'Product UI did not initialize');
}
async function screenshot(name, element) {
  if (element) await evaluate(`document.getElementById(${JSON.stringify(element)}).scrollIntoView({block:'start',behavior:'instant'})`);
  await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
  await writeFile(join(output, name), (await window.webContents.capturePage()).toPNG());
}
(async () => {
  await mkdir(output, { recursive: true }); await app.whenReady();
  const { startBootstrapServer } = await import(pathToFileURL(resolve(__dirname, '../src/server.mjs')));
  const { validateProfile } = await import(pathToFileURL(resolve(__dirname, '../src/profile.mjs')));
  const forbidden = async () => { throw new Error('This UI smoke must never inspect, deploy or modify a real host'); };
  server = await startBootstrapServer({ stateDir: join(output, 'state'), port: 0,
    inspectors: { local: forbidden, domestic: forbidden }, sshDependencies: { probe: forbidden } });
  server.installation.submit = forbidden; server.runtime.submit = forbidden;
  await openWindow();
  assert.match(await evaluate(`document.querySelector('.setup-purpose').textContent`), /SSH.*Linux.*Domestic/);
  await evaluate(`window.fixtureOpened=[];window.open=url=>{window.fixtureOpened.push(url);return null;};void 0;`);
  await click('setup-open-connect');
  assert.deepEqual(await evaluate('window.fixtureOpened'), ['qp-tunnel://connect']);
  await screenshot('connection-entry.png', 'connect-shortcut');
  checks.push('first-run guidance distinguishes publishing from accessing an already configured device and reuses the Connect entry');
  await navigate('advanced');
  await edit('domestic.ssh.host', '203.0.113.74'); await edit('access.publicBaseUrl', 'https://tunnel.example.com');
  await edit('access.tls.mode', 'letsencrypt'); await edit('access.tls.email', 'operator@example.com');
  assert.equal(await evaluate(`document.getElementById('certificate-email-field').hidden`), false);
  assert.equal(await evaluate(`document.getElementById('certificate-terms-field').hidden`), false);
  assert.equal(await evaluate(`document.querySelector('[name="access.tls.agreeToTerms"]').required`), true);
  assert.equal(await evaluate(`document.querySelector('[name="access.tls.agreeToTerms"]').checkValidity()`), false);
  await until(async () => (await server.state.setup()).draft?.access.tls.email === 'operator@example.com', 'Certificate draft was not saved');
  assert.equal((await server.state.setup()).draft.access.tls.agreeToTerms, false);
  checks.push('automatic certificate shows email and explicit unchecked required consent; draft retains false consent');
  await openWindow();
  assert.equal(await evaluate(`document.querySelector('[name="access.tls.mode"]').value`), 'letsencrypt');
  assert.equal(await evaluate(`document.querySelector('[name="access.tls.email"]').value`), 'operator@example.com');
  assert.equal(await evaluate(`document.querySelector('[name="access.tls.agreeToTerms"]').checked`), false);
  await evaluate(`{const input=document.querySelector('[name="access.tls.agreeToTerms"]');input.checked=true;input.dispatchEvent(new Event('change',{bubbles:true}));}`);
  await until(async () => (await server.state.setup()).draft?.access.tls.agreeToTerms === true, 'Explicit certificate consent was not saved');
  assert.match(await evaluate(`document.getElementById('domain-guidance').textContent`), /tunnel\.example\.com.*203\.0\.113\.74.*A.*TCP 80/);
  await edit('network.endpoint.host', 'tunnel.example.com');
  assert.match(await evaluate(`document.getElementById('domain-guidance').textContent`), /203\.0\.113\.74.*A/);
  await edit('domestic.ssh.host', 'tunnel.example.com');
  assert.match(await evaluate(`document.getElementById('domain-guidance').textContent`), /不要设置指向自身的 CNAME/);
  await edit('domestic.ssh.host', '203.0.113.74');
  await edit('access.publicBaseUrl', 'https://tunnel.example.com');
  await edit('network.endpoint.host', '2001:db8::74');
  assert.match(await evaluate(`document.getElementById('domain-guidance').textContent`), /2001:db8::74.*AAAA/);
  await edit('network.endpoint.host', '203.0.113.74');
  checks.push('DNS guidance avoids self-CNAME advice, falls back to an independent server and labels IPv6 as AAAA');
  checks.push('fresh window restores certificate fields and DNS guidance names the exact A-record target and TCP 80');
  await screenshot('certificate-settings.png', 'advanced-settings');
  // The DNS resolver itself has offline unit coverage; this UI fixture checks
  // rendering and invalidation without a network request to a public resolver.
  await evaluate(`{const original=window.fetch.bind(window);window.fetch=async(...args)=>args[0]==='/api/domain/check'?new Response(JSON.stringify({status:'matched',addresses:['203.0.113.74'],message:'DNS fixture 匹配。'}),{status:200,headers:{'Content-Type':'application/json'}}):original(...args);void 0;}`);
  await click('check-domain');
  await until(() => evaluate(`document.getElementById('domain-check-result').textContent.includes('203.0.113.74')`), 'DNS result was not displayed');
  await edit('access.publicBaseUrl', 'https://changed.example.com');
  assert.equal(await evaluate(`document.getElementById('domain-check-result').textContent`), '');
  await edit('access.publicBaseUrl', 'https://tunnel.example.com');
  await until(async () => (await server.state.setup()).draft?.access.publicBaseUrl === 'https://tunnel.example.com', 'Latest origin draft was not saved');
  checks.push('DNS result displays fixture evidence and clears immediately when the domain changes');
  const candidate = validateProfile((await server.state.setup()).draft); assert.equal(candidate.valid, true, JSON.stringify(candidate.errors));
  window.destroy(); await server.state.settled();
  const saved = await server.state.saveProfile(candidate.profile, 0), checkpoint = await server.state.setup();
  await server.state.saveSetup({ expectedRevision: checkpoint.revision, expectedProfileRevision: saved.revision,
    view: 'overview', step: 2, auth: checkpoint.auth, adminAccount: checkpoint.adminAccount, draft: null });
  const originalSnapshot = server.runtime.snapshot.bind(server.runtime);
  server.runtime.elevationStatus = () => ({ available: true, elevated: true, requesting: false });
  server.runtime.ensureElevated = forbidden;
  server.runtime.snapshot = async (...args) => {
    const value = await originalSnapshot(...args);
    value.status = { ...value.status, phase: 'service-ready', prepared: true, profileMatches: true, profileRevision: saved.revision,
      deploymentId: saved.profile.deploymentId, profileDigest: 'fixture-only-profile', systemServiceInstalled: true };
    value.service.status = { installed: true, ready: true, state: 'Running' }; return value;
  };
  let serviceWrites = 0, pairingRequests = 0, pairActive = false, releasePairing;
  const serviceState = { revision: 0, appliedRevision: 0, services: [], appliedServices: [], task: null, gateway: { phase: 'ready' },
    capabilities: { protocols: ['http', 'tcp', 'udp'], autoInternalPort: true }, ports: { internalAddress: '10.203.0.2', publicHost: 'tunnel.example.com' } };
  server.runtime.services = async () => structuredClone(serviceState);
  server.runtime.saveServices = async () => { serviceWrites++; throw new Error('Demo form must not automatically submit service mappings'); };
  server.runtime.pairing = async body => {
    assert.equal(body.expectedRevision, saved.revision); pairingRequests++;
    if (body.action === 'create') { if (releasePairing === null) await new Promise(resolve => { releasePairing = resolve; }); pairActive = true; }
    if (body.action === 'revoke') pairActive = false;
    return { deviceCode: '123456789', origin: saved.profile.access.publicBaseUrl, active: pairActive,
      expiresAt: new Date(Date.now() + 600000).toISOString(), remainingAttempts: 5,
      ...(body.action === 'create' ? { password: '12349876' } : {}), requiresAccountLogin: true, requiresTrustedHttps: true };
  };
  await openWindow(); await navigate('overview');
  await until(() => evaluate(`!document.getElementById('create-pairing').disabled`), 'Pairing button not enabled for installed certificate fixture');
  assert.equal(await evaluate('typeof require'), 'undefined');
  await click('create-pairing');
  await until(() => evaluate(`document.getElementById('pairing-password').textContent==='12349876'`), 'Fixture pairing password not shown');
  assert.equal(await evaluate(`document.getElementById('pairing-code').textContent`), '123 456 789');
  assert.doesNotMatch(await evaluate('JSON.stringify(Object.entries(sessionStorage))'), /12349876/);
  assert.doesNotMatch(await readFile(join(output, 'state', 'setup.json'), 'utf8'), /12349876/);
  checks.push('pairing fixture shows formatted device code and one-time password without persisting the password');
  await screenshot('pairing-and-demo.png', 'pairing-heading');
  await navigate('setup');
  await evaluate(`document.querySelector('[data-step="2"]').click()`);
  assert.equal(await evaluate('document.body.dataset.view'), 'setup');
  assert.equal(await evaluate(`document.querySelector('[data-panel="2"]').hidden`), false);
  await click('create-pairing');
  await until(() => evaluate(`document.getElementById('pairing-password').textContent==='12349876'`), 'Wizard connection step did not show its new pairing password');
  await evaluate(`document.querySelector('[data-step="1"]').click()`);
  assert.equal(await evaluate(`document.getElementById('pairing-password').textContent`), '');
  assert.equal(await evaluate(`document.getElementById('pairing-result').hidden`), true);
  checks.push('wizard connection step can generate pairing credentials and moving to another wizard step clears them');
  await navigate('advanced');
  assert.equal(await evaluate(`document.getElementById('pairing-password').textContent`), '');
  assert.equal(await evaluate(`document.getElementById('pairing-result').hidden`), true);
  await navigate('overview'); releasePairing = null; await click('create-pairing');
  await until(() => typeof releasePairing === 'function', 'Delayed pairing request not started');
  await navigate('advanced'); releasePairing();
  await until(() => evaluate(`!document.getElementById('create-pairing').disabled`), 'Delayed pairing request did not finish');
  assert.equal(await evaluate(`document.getElementById('pairing-password').textContent`), '');
  checks.push('pairing password clears on navigation and a late response cannot reveal it on another page');
  await navigate('overview');
  releasePairing = null; await click('create-pairing');
  await until(() => typeof releasePairing === 'function', 'Second delayed pairing request not started');
  await navigate('advanced'); await navigate('overview'); releasePairing();
  await until(() => evaluate(`!document.getElementById('create-pairing').disabled`), 'Delayed pairing response after return did not settle');
  assert.equal(await evaluate(`document.getElementById('pairing-password').textContent`), '');
  assert.match(await evaluate(`document.getElementById('pairing-status').textContent`), /不再显示/);
  checks.push('leaving and returning before a delayed pairing response cannot restore the hidden password');
  await evaluate(`{const original=window.fetch.bind(window);window.fixtureDemoRequests=[];window.fixtureStateRefreshes=0;window.fetch=async(...args)=>{if(String(args[0]).startsWith('/api/demo/')&&args[1]?.method==='POST')window.fixtureDemoRequests.push({path:args[0],body:JSON.parse(args[1].body)});const response=await original(...args);if(args[0]==='/api/state')window.fixtureStateRefreshes++;return response;};void 0;}`);
  assert.equal(await evaluate(`document.getElementById('demo-port-input').value`), '');
  await click('demo-start');
  await until(() => evaluate(`!document.getElementById('demo-details').hidden`), 'Demo UI did not show a running listener');
  let demo = await request('/api/demo'); assert.equal(demo.running, true); assert.equal(demo.host, '127.0.0.1');
  const health = await fetch(demo.healthUrl).then(response => response.json());
  assert.equal(health.service, 'qp-tunnel-demo'); assert.equal(health.instanceId, demo.instanceId);
  assert.equal(await evaluate(`document.getElementById('demo-port').textContent`), String(demo.port));
  assert.equal(await evaluate(`document.getElementById('demo-port-input').value`), String(demo.port));
  assert.deepEqual(await evaluate('window.fixtureDemoRequests[0]'), { path: '/api/demo/start', body: { port: 0 } });
  checks.push('automatic Demo start posts port 0, fills the actual chosen port and matches the real loopback health response');
  occupiedPortServer = createServer(socket => socket.destroy());
  const occupiedPort = await listenOnLoopback(occupiedPortServer);
  await demoPort(occupiedPort);
  assert.equal(await evaluate(`document.getElementById('demo-map').disabled`), true);
  assert.equal(await evaluate(`document.getElementById('demo-apply-port').disabled`), false);
  assert.equal(await evaluate(`document.getElementById('demo-port').textContent`), String(demo.port));
  const previousRefresh = await evaluate('window.fixtureStateRefreshes');
  await until(() => evaluate(`window.fixtureStateRefreshes>${previousRefresh}`), 'Expected regular state refresh did not occur');
  assert.equal(await evaluate(`document.getElementById('demo-port-input').value`), String(occupiedPort));
  assert.equal(await evaluate(`document.getElementById('demo-map').disabled`), true);
  assert.equal((await request('/api/demo')).instanceId, demo.instanceId);
  checks.push('editing the Demo port survives state polling, preserves the live instance and disables mapping until applied');
  await click('demo-apply-port');
  await until(() => evaluate(`window.fixtureDemoRequests.length===2&&!document.getElementById('demo-apply-port').disabled`), 'Occupied port restart did not settle');
  assert.deepEqual(await evaluate('window.fixtureDemoRequests[1]'), { path: '/api/demo/restart', body: { port: occupiedPort } });
  assert.match(await evaluate(`document.getElementById('demo-status').textContent`), /占用/);
  const retained = await request('/api/demo');
  assert.equal(retained.port, demo.port); assert.equal(retained.instanceId, demo.instanceId);
  assert.equal((await fetch(demo.healthUrl).then(response => response.json())).instanceId, demo.instanceId);
  assert.equal(await evaluate(`document.getElementById('demo-port-input').value`), String(occupiedPort));
  assert.equal(await evaluate(`document.getElementById('demo-map').disabled`), true);
  await screenshot('demo-port-conflict.png', 'demo-heading');
  await closeListener(occupiedPortServer); occupiedPortServer = null;
  checks.push('an occupied requested port reports failure while the old Demo listener and instance continue serving');
  const probe = createServer(socket => socket.destroy()), selectedPort = await listenOnLoopback(probe);
  await closeListener(probe); assert.notEqual(selectedPort, demo.port);
  const previousDemo = demo;
  await demoPort(selectedPort); await click('demo-apply-port');
  await until(async () => (await request('/api/demo')).port === selectedPort, 'Demo restart did not activate the requested port');
  await until(() => evaluate(`document.getElementById('demo-port').textContent==='${selectedPort}'&&!document.getElementById('demo-map').disabled`), 'Successful Demo restart did not update the form');
  demo = await request('/api/demo');
  assert.notEqual(demo.instanceId, previousDemo.instanceId);
  assert.deepEqual(await evaluate('window.fixtureDemoRequests[2]'), { path: '/api/demo/restart', body: { port: selectedPort } });
  assert.equal((await fetch(demo.healthUrl).then(response => response.json())).instanceId, demo.instanceId);
  await assert.rejects(fetch(previousDemo.healthUrl));
  assert.equal(await evaluate(`document.getElementById('demo-port-input').value`), String(selectedPort));
  assert.equal(await evaluate(`document.getElementById('demo-apply-port').disabled`), true);
  const guidance = await evaluate(`document.getElementById('demo-domestic-guidance').textContent`);
  assert.match(guidance, /Domestic.*安全组.*主机防火墙/); assert.match(guidance, new RegExp('TCP '+selectedPort));
  assert.match(guidance, /以.*服务端口.*Domestic 端口为准/);
  await screenshot('demo-custom-port.png', 'demo-heading');
  checks.push('successful port apply uses restart, serves a new instance on the selected port, closes the old listener and shows Domestic TCP/firewall guidance');
  await click('demo-map');
  await until(() => evaluate(`document.body.dataset.view==='services'&&document.querySelector('#local-services-root [name="name"]')?.value==='QP Tunnel Demo'`), 'Demo did not open a reviewable service draft');
  assert.equal(await evaluate(`document.querySelector('#local-services-root [name="upstreamPort"]').value`), String(demo.port));
  assert.equal(await evaluate(`document.querySelector('#local-services-root [name="internalPort"]').value`), '');
  assert.equal(await evaluate(`document.querySelector('#local-services-root [name="domesticPort"]').value`), String(demo.port));
  assert.equal(await evaluate(`document.querySelector('#local-services-root [name="access"]').value`), 'public');
  assert.equal(serviceWrites, 0); assert.equal(await evaluate('document.body.scrollWidth <= innerWidth'), true);
  const domesticPort = demo.port === 36001 ? 36002 : 36001;
  await evaluate(`document.querySelector('#local-services-root [data-role="advanced"]').open=true;void 0;`);
  await evaluate(`{const input=document.querySelector('#local-services-root [name="domesticPort"]');input.value='${domesticPort}';input.dispatchEvent(new Event('input',{bubbles:true}));}`);
  const publicNote = await evaluate(`document.querySelector('#local-services-root [data-role="public-note"]').textContent`);
  assert.match(publicNote, new RegExp('云安全组和 Domestic 主机防火墙.*TCP '+domesticPort));
  assert.doesNotMatch(publicNote, new RegExp('TCP '+demo.port+'(?:\\D|$)'));
  assert.equal(await evaluate(`document.querySelector('#local-services-root [name="upstreamPort"]').value`), String(demo.port));
  await evaluate(`{const input=document.querySelector('#local-services-root [name="protocol"]');input.value='tcp';input.dispatchEvent(new Event('change',{bubbles:true}));}`);
  assert.match(await evaluate(`document.querySelector('#local-services-root [data-role="public-note"]').textContent`), new RegExp('云安全组和 Domestic 主机防火墙.*TCP '+domesticPort));
  await evaluate(`{const input=document.querySelector('#local-services-root [name="protocol"]');input.value='http';input.dispatchEvent(new Event('change',{bubbles:true}));}`);
  await screenshot('demo-mapping-draft.png', 'local-services-root');
  checks.push('Demo mapping only fills a public HTTP draft with the actual upstream port and automatic Internal port; nothing is applied');
  checks.push('service editor firewall guidance follows the independently changed Domestic port for both HTTP and TCP without applying the draft');
  await evaluate(`document.querySelector('#local-services-root [data-action="cancel"]').click()`); await navigate('overview');
  await click('create-pairing');
  await until(() => evaluate(`document.getElementById('pairing-password').textContent==='12349876'`), 'Fresh pairing password not shown');
  await evaluate(`{const original=window.fetch.bind(window);window.fixtureOffline=true;window.fetch=(...args)=>window.fixtureOffline&&args[0]==='/api/state'?Promise.reject(new TypeError('Fixture connection lost')):original(...args);void 0;}`);
  await until(() => evaluate(`document.getElementById('connection-label').textContent==='连接已断开'`), 'State failure did not mark the console disconnected');
  assert.match(await evaluate(`document.getElementById('device-summary').textContent`), /状态待确认/);
  assert.match(await evaluate(`document.getElementById('demo-status').textContent`), /连接中断.*状态待确认/);
  for (const id of ['demo-start', 'demo-stop', 'demo-map', 'demo-apply-port', 'create-pairing', 'revoke-pairing']) assert.equal(await evaluate(`document.getElementById('${id}').disabled`), true);
  assert.equal(await evaluate(`document.getElementById('pairing-password').textContent`), '');
  assert.equal((await fetch(demo.healthUrl).then(response => response.json())).instanceId, demo.instanceId);
  await evaluate('window.fixtureOffline=false');
  await until(() => evaluate(`document.getElementById('connection-label').textContent==='本机已连接'&&!document.getElementById('demo-stop').disabled`), 'Console did not recover after the fixture connection returned');
  assert.equal(await evaluate(`document.getElementById('pairing-password').textContent`), '');
  checks.push('disconnection marks cached device and Demo status unknown, disables actions and clears pairing secrets; reconnection restores controls without resurrecting secrets');
  await click('demo-stop'); await until(async () => !(await request('/api/demo')).running, 'Demo listener did not stop');
  await assert.rejects(fetch(demo.healthUrl));
  assert.equal(serviceWrites, 0); assert.ok(pairingRequests >= 2);
  checks.push('stopping Demo closes the listener without changing any service mapping or installing a host');
  await writeFile(join(output, 'result.json'), JSON.stringify({ passed: true, checks, realOperations: ['loopback-demo-only'], deploymentExecuted: false }, null, 2) + '\n');
  console.log(JSON.stringify({ passed: true, checks: checks.length, output }));
})().catch(async error => {
  await writeFile(join(output, 'result.json'), JSON.stringify({ passed: false, checks, error: error.stack }, null, 2)).catch(() => {});
  console.error(error.stack); process.exitCode = 1;
}).finally(async () => {
  if (window && !window.isDestroyed()) window.destroy();
  if (occupiedPortServer) await closeListener(occupiedPortServer);
  if (server) await server.close(); app.exit(process.exitCode || 0);
});
