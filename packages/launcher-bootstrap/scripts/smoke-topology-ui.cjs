// Isolated UI: fake service records, no host inspection, deployment or network changes.
const { app, BrowserWindow } = require('electron');
const { resolve, join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { mkdir, readFile, writeFile } = require('node:fs/promises');
const assert = require('node:assert/strict');
const output = resolve(process.argv[2] || `.state/qp1-topology-ui-${Date.now()}`);
app.setPath('userData', join(output, 'electron')); app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
let server, window, mutations = 0; const checks = [], errors = [];
const evaluate = code => window.webContents.executeJavaScript(code);
async function until(check, message) {
  const deadline = Date.now() + 8000;
  do { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 80)); } while (Date.now() < deadline);
  throw new Error(message);
}
const navigate = view => evaluate(`document.querySelector('.primary-nav [data-view="${view}"]').click()`);
async function screenshot(name) {
  await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
  const capture = await window.webContents.capturePage();
  assert.equal(capture.isEmpty(), false, 'Screenshot must contain the actual UI');
  await writeFile(join(output, name), capture.toPNG());
}
async function failSmoke(error) {
  // Windows GUI launchers can outlive their stdout/stderr pipes. Persist the
  // original failure without console writes, which can raise another EPIPE.
  const deadline = setTimeout(() => app.exit(1), 5000);
  try {
    await mkdir(output, { recursive: true });
    await writeFile(join(output, 'error.txt'), String(error?.stack || error) + '\n' + JSON.stringify(errors));
  } catch { /* A log failure must not prevent shutting down this test. */ }
  try { if (window && !window.isDestroyed()) window.destroy(); } catch { /* Continue server cleanup. */ }
  try { await server?.close(); } catch { /* The original failure remains on disk. */ }
  clearTimeout(deadline); app.exit(1);
}
(async () => {
  await mkdir(output, { recursive: true }); await app.whenReady();
  const { startBootstrapServer } = await import(pathToFileURL(resolve(__dirname, '../src/server.mjs')));
  const { validateProfile } = await import(pathToFileURL(resolve(__dirname, '../src/profile.mjs')));
  const forbidden = async () => { mutations++; throw new Error('Real operation forbidden in topology smoke'); };
  server = await startBootstrapServer({ stateDir: join(output, 'state'), port: 0,
    inspectors: { local: forbidden, domestic: forbidden }, sshDependencies: { probe: forbidden } });
  server.installation.submit = forbidden; server.runtime.submit = forbidden; server.runtime.saveServices = forbidden;
  const profile = JSON.parse(await readFile(resolve(__dirname, '../examples/windows-internal.example.json'), 'utf8'));
  profile.internal.dataDir = join(output, 'runtime'); profile.domestic.ssh.host = '203.0.113.8';
  profile.access.publicBaseUrl = 'https://entry.example.test';
  profile.access.issuer = 'https://entry.example.test/identity';
  const checked = validateProfile(profile); assert.equal(checked.valid, true, JSON.stringify(checked.errors));
  await server.state.saveProfile(checked.profile, 0);
  const rule = { id: 'web-fixture', name: '团队网页', protocol: 'http', upstream: { host: '127.0.0.1', port: 3000, scheme: 'http' },
    internalPort: 65200, domesticPort: 13001, access: 'public', enabled: true };
  const records = { revision: 2, appliedRevision: 1, services: [{ ...rule, domesticPort: 13002 }], appliedServices: [rule], task: null,
    gateway: { phase: 'unknown' }, ports: { publicHost: 'entry.example.test', internalAddress: profile.network.internalAddress },
    capabilities: { readOnly: true }, readState: { source: 'cache', readOnly: true, checkedAt: '2026-12-05T01:00:00Z' } };
  server.runtime.services = async () => structuredClone(records);
  window = new BrowserWindow({ show: false, width: 1360, height: 1060, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  window.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
  await window.loadURL(`${server.url}/#token=${server.token}`);
  await until(() => evaluate(`document.getElementById('connection-label').textContent==='本机已连接'`), 'Initialization failed');
  window.showInactive();
  await navigate('topology');
  await until(() => evaluate(`document.querySelectorAll('#topology-panel tbody tr').length===2`), 'Port records were not displayed');
  assert.match(await evaluate(`document.getElementById('topology-panel').textContent`), /历史配置.*当前状态待核对/s);
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('#topology-panel tbody tr')).map(row=>row.lastChild.textContent)`), ['上次应用记录', '待应用']);
  assert.equal(await evaluate(`document.getElementById('setup-history').hidden`), true);
  assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'), true);
  await screenshot('topology-desktop.png'); checks.push('saved topology and distinct historical / pending port paths');
  await navigate('setup');
  await evaluate(`{const field=document.querySelector('[name="domestic.ssh.host"]');field.value='203.0.113.99';field.dispatchEvent(new Event('input',{bubbles:true}));}`);
  await navigate('topology');
  assert.equal(await evaluate(`document.querySelector('[data-topology="ssh"]').textContent`), '203.0.113.8:22');
  checks.push('unsaved server changes do not replace the saved topology');
  window.setContentSize(390, 844);
  await until(() => evaluate('innerWidth===390'), 'Mobile viewport not set');
  assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'), true);
  await screenshot('topology-mobile.png'); checks.push('390px layout contains diagram and scrolls only the port table');
  window.setContentSize(1360, 1060);
  await evaluate(`document.querySelector('#topology-panel [data-topology-view="services"]').click()`);
  assert.equal(await evaluate('document.body.dataset.view'), 'services');
  assert.equal(await evaluate(`document.querySelector('#local-services-root [data-action="add"]').disabled`), true);
  await navigate('topology');
  await evaluate(`document.querySelector('#topology-panel [data-topology-view="setup"]').click()`);
  assert.equal(await evaluate('document.body.dataset.view'), 'setup');
  checks.push('step actions navigate to real setup and read-only service views');
  assert.equal(mutations, 0); assert.deepEqual(errors, []);
  await writeFile(join(output, 'result.json'), JSON.stringify({ passed: true, checks, mutations, errors }, null, 2));
  window.destroy(); await server.close(); app.exit(0);
})().catch(failSmoke);
