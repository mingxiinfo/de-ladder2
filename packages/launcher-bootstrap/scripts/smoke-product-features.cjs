// 隔离 Electron 验证：证书、DNS 展示与设备密码隐私。所有运行管理均使用 fixture。
// Demo 的部署前提、一次授权、自动发布、端口冲突和清理由同目录
// smoke-demo-publication.cjs 单独验证；运行本脚本不代表 Demo 验收通过。
const { app, BrowserWindow } = require('electron');
const { resolve, join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { mkdir, readFile, writeFile } = require('node:fs/promises');
const assert = require('node:assert/strict');
const output = resolve(process.argv[2] || `.state/qp-tunnel-product-ui-${Date.now()}`);
app.setPath('userData', join(output, 'electron'));
app.disableHardwareAcceleration(); app.on('window-all-closed', () => {});
let server, window; const checks = [];
const evaluate = code => window.webContents.executeJavaScript(code);
async function until(check, message) {
  const deadline = Date.now() + 10000;
  do { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 80)); } while (Date.now() < deadline);
  throw new Error(message);
}
const click = id => evaluate(`document.getElementById(${JSON.stringify(id)}).click()`);
const edit = (name, value) => evaluate(`{const input=document.querySelector(${JSON.stringify(`[name="${name}"]`)});input.value=${JSON.stringify(value)};input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));}`);
const navigate = view => evaluate(`document.querySelector('[data-view='+${JSON.stringify(view)}+']').click()`);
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
  assert.match(await evaluate(`document.querySelector('.setup-purpose').textContent`), /Internal.*Linux.*Domestic.*SSH/);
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
  server.runtime.saveServices = async () => { serviceWrites++; throw new Error('Certificate and pairing smoke must not submit service mappings'); };
  server.runtime.pairing = async body => {
    assert.equal(body.expectedRevision, saved.revision); assert.ok(['device-status', 'device-rotate', 'device-revoke'].includes(body.action)); pairingRequests++;
    if (body.action === 'device-rotate') { if (releasePairing === null) await new Promise(resolve => { releasePairing = resolve; }); pairActive = true; }
    if (body.action === 'device-revoke') pairActive = false;
    return { deviceCode: '123456789', origin: saved.profile.access.publicBaseUrl, active: pairActive,
      schemaVersion: 2, kind: 'native-device-access', available: true, ready: true, credentialVersion: 1, accessScope: 'published-services',
      ...(body.action === 'device-rotate' ? { password: '123498760123' } : {}), requiresTrustedHttps: true };
  };
  await openWindow(); await navigate('overview');
  await until(() => evaluate(`!document.getElementById('create-pairing').disabled`), 'Pairing button not enabled for installed certificate fixture');
  assert.equal(await evaluate('typeof require'), 'undefined');
  await click('create-pairing');
  await until(() => evaluate(`document.getElementById('pairing-password').textContent==='123498760123'`), 'Fixture pairing password not shown');
  assert.equal(await evaluate(`document.getElementById('pairing-code').textContent`), '123 456 789');
  assert.doesNotMatch(await evaluate('JSON.stringify(Object.entries(sessionStorage))'), /123498760123/);
  assert.doesNotMatch(await readFile(join(output, 'state', 'setup.json'), 'utf8'), /123498760123/);
  checks.push('device access fixture shows formatted code and a generated 12-digit password without persisting the password');
  await screenshot('pairing-privacy.png', 'pairing-heading');
  await navigate('setup');
  await evaluate(`document.querySelector('[data-step="2"]').click()`);
  assert.equal(await evaluate('document.body.dataset.view'), 'setup');
  assert.equal(await evaluate(`document.querySelector('[data-panel="2"]').hidden`), false);
  await click('create-pairing');
  await until(() => evaluate(`document.getElementById('pairing-password').textContent==='123498760123'`), 'Wizard connection step did not show its new pairing password');
  await evaluate(`document.querySelector('[data-step="1"]').click()`);
  assert.equal(await evaluate(`document.getElementById('pairing-password').textContent`), '');
  assert.equal(await evaluate(`document.getElementById('pairing-result').hidden`), false);
  assert.equal(pairActive, true);
  checks.push('wizard connection step can generate pairing credentials and moving to another wizard step clears them');
  await navigate('advanced');
  assert.equal(await evaluate(`document.getElementById('pairing-password').textContent`), '');
  assert.equal(await evaluate(`document.getElementById('pairing-result').hidden`), false);
  assert.equal(pairActive, true);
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
  assert.match(await evaluate(`document.getElementById('pairing-status').textContent`), /显示已清除/);
  checks.push('leaving and returning before a delayed pairing response cannot restore the hidden password');
  // 自动发布 Demo 的交互覆盖见 smoke-demo-publication.cjs，本脚本继续检查断线清密。
  await click('create-pairing');
  await until(() => evaluate(`document.getElementById('pairing-password').textContent==='123498760123'`), 'Fresh pairing password not shown');
  await evaluate(`{const original=window.fetch.bind(window);window.fixtureOffline=true;window.fetch=(...args)=>window.fixtureOffline&&args[0]==='/api/state'?Promise.reject(new TypeError('Fixture connection lost')):original(...args);void 0;}`);
  await until(() => evaluate(`document.getElementById('connection-label').textContent==='连接已断开'`), 'State failure did not mark the console disconnected');
  assert.match(await evaluate(`document.getElementById('device-summary').textContent`), /状态待确认/);
  assert.match(await evaluate(`document.getElementById('demo-status').textContent`), /连接中断.*状态待确认/);
  for (const id of ['demo-start', 'demo-stop', 'demo-map', 'demo-apply-port', 'create-pairing', 'revoke-pairing']) assert.equal(await evaluate(`document.getElementById('${id}').disabled`), true);
  assert.equal(await evaluate(`document.getElementById('pairing-password').textContent`), '');
  await evaluate('window.fixtureOffline=false');
  await until(() => evaluate(`document.getElementById('connection-label').textContent==='本机已连接'&&!document.getElementById('create-pairing').disabled`), 'Console did not recover after the fixture connection returned');
  assert.equal(await evaluate(`document.getElementById('pairing-password').textContent`), '');
  checks.push('disconnection marks cached device and Demo status unknown, disables actions and clears pairing secrets; reconnection restores controls without resurrecting secrets');
  assert.equal(serviceWrites, 0); assert.ok(pairingRequests >= 2);
  await writeFile(join(output, 'result.json'), JSON.stringify({ passed: true, checks, realOperations: ['loopback-console-only'], deploymentExecuted: false, delegatedCoverage: [{ feature: 'Demo publication lifecycle', script: 'packages/launcher-bootstrap/scripts/smoke-demo-publication.cjs', executedByThisScript: false }] }, null, 2) + '\n');
  console.log(JSON.stringify({ passed: true, checks: checks.length, output }));
})().catch(async error => {
  await writeFile(join(output, 'result.json'), JSON.stringify({ passed: false, checks, error: error.stack }, null, 2)).catch(() => {});
  console.error(error.stack); process.exitCode = 1;
}).finally(async () => {
  if (window && !window.isDestroyed()) window.destroy();
  if (server) await server.close(); app.exit(process.exitCode || 0);
});
