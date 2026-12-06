import { app, BrowserWindow } from 'electron';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

// Real browser layout and native-dialog semantics; all service requests are fixtures.
async function main() {
const root = fileURLToPath(new URL('../../../', import.meta.url));
const output = resolve(process.argv[2] || '');
const within = relative(join(root, '.state'), output);
if (!process.argv[2] || !within || within.startsWith('..') || isAbsolute(within)) throw new Error('Provide a fresh output directory inside repository .state.');
await mkdir(output, { recursive: false });
app.setPath('userData', join(output, 'electron'));
app.disableHardwareAcceleration();
const source = new URL('../ui/services/', import.meta.url);
const fixture = `import {mountServices} from '/services.js';
const snapshot={revision:0,appliedRevision:0,services:[],appliedServices:[],capabilities:{protocols:['http','tcp','udp'],autoInternalPort:true,publicHttp:true},ports:{publicHost:'gateway.example',internalAddress:'10.203.0.2',internalHost:'launcher.lab.internal'},gateway:{phase:'ready'}};
let writes=0;
const ui=mountServices(document.getElementById('services-root'),{session:{authenticated:true,canManage:true},pollInterval:60000,request:async(_path,options)=>{if(options.method==='GET')return structuredClone(snapshot);writes++;throw new Error('Smoke never publishes services');}});
window.fixtureReady=ui.ready.then(()=>{window.fixture={ui,writes:()=>writes};});`;
const page = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/services.css"></head><body class="services-page"><main id="services-root"></main><script type="module" src="/fixture.mjs"></script></body></html>';
const files = new Map([
  ['/', ['text/html; charset=utf-8', page]],
  ['/fixture.mjs', ['text/javascript; charset=utf-8', fixture]],
  ['/services.js', ['text/javascript; charset=utf-8', await readFile(new URL('services.js', source))]],
  ['/services.css', ['text/css; charset=utf-8', await readFile(new URL('services.css', source))]],
]);
const server = createServer((request, response) => {
  const file = files.get(request.url);
  if (request.method !== 'GET' || !file) { response.writeHead(404).end(); return; }
  response.writeHead(200, { 'Content-Type': file[0], 'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; frame-ancestors 'none'" }).end(file[1]);
});
await new Promise(resolveReady => server.listen(0, '127.0.0.1', resolveReady));
let window, failed = false;
const screenshots = {};
try {
  await app.whenReady();
  window = new BrowserWindow({ width: 1100, height: 760, show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  await window.loadURL(`http://127.0.0.1:${server.address().port}/`);
  const screenshot = async file => {
    let timer;
    const visible = process.argv.includes('--show-for-capture');
    try {
      if (visible) {
        window.showInactive();
        await window.webContents.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        await new Promise(resolvePaint => setTimeout(resolvePaint, 150));
      }
      const bitmap = await Promise.race([window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Hidden capture timed out')), 2000); })]);
      const bytes = bitmap.toPNG();
      if (!bytes.length) throw new Error('Empty screenshot');
      await writeFile(join(output, file), bytes); screenshots[file] = 'captured';
    } catch { screenshots[file] = 'unavailable-in-this-renderer'; }
    finally { clearTimeout(timer); if (visible) window.hide(); }
  };
  const evaluate = source => window.webContents.executeJavaScript(source);
  await evaluate('window.fixtureReady');
  const checks = {};
  const hidden = await evaluate(`(()=>{const dialog=document.querySelector('[data-role="editor-dialog"]');return {exists:!!dialog,open:dialog?.open,display:dialog?getComputedStyle(dialog).display:null,node:typeof require};})()`);
  assert.deepEqual(hidden, { exists: true, open: false, display: 'none', node: 'undefined' });
  checks.closedDialogHiddenAndSandboxed = true;
  await evaluate(`document.querySelector('[data-action="add"]').click()`);
  const inspect = () => evaluate(`(()=>{const dialog=document.querySelector('[data-role="editor-dialog"]'),form=document.querySelector('[data-role="editor"]');const rect=element=>{const r=element.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,bottom:r.bottom,right:r.right};};return {modal:dialog.matches(':modal'),open:dialog.open,formHidden:form.hidden,focusInside:dialog.contains(document.activeElement),dialog:rect(dialog),form:rect(form),heading:rect(form.querySelector('.sv-form-heading')),footer:rect(form.querySelector('.sv-form-footer')),width:innerWidth,height:innerHeight,scrollHeight:form.scrollHeight,clientHeight:form.clientHeight,scrollY,overflow:document.documentElement.scrollWidth>innerWidth,overflowY:getComputedStyle(form).overflowY,columns:getComputedStyle(form.querySelector('.sv-fields')).gridTemplateColumns.split(' ').length,writes:window.fixture.writes()};})()`);
  const desktop = await inspect();
  assert.equal(desktop.modal, true); assert.equal(desktop.focusInside, true); assert.equal(desktop.formHidden, false);
  assert.equal(desktop.overflow, false); assert.equal(desktop.writes, 0);
  assert.ok(desktop.dialog.x >= 20 && desktop.dialog.right <= desktop.width - 20);
  assert.ok(Math.abs(desktop.dialog.x - (desktop.width - desktop.dialog.width) / 2) < 2);
  assert.ok(desktop.dialog.y >= 20 && desktop.dialog.bottom <= desktop.height - 20);
  assert.equal(await evaluate(`(()=>{const button=document.querySelector('[data-action="add"]');button.focus();return document.querySelector('[data-role="editor-dialog"]').contains(document.activeElement);})()`), true);
  checks.desktopModalCenteredAndBackgroundInert = desktop;
  await screenshot('desktop.png');
  await evaluate(`document.querySelector('[data-role="editor"] [data-action="cancel"]').click()`);
  assert.equal(await evaluate(`document.querySelector('[data-role="editor-dialog"]').open`), false);
  assert.equal(await evaluate('window.fixture.writes()'), 0);
  checks.cancelDoesNotPublish = true;
  window.setContentSize(390, 640);
  await evaluate(`window.fixture.ui.edit({id:'demo-fixture',name:'QP Tunnel Demo',protocol:'http',upstream:{host:'127.0.0.1',port:19063,scheme:'http'},internalPort:null,domesticPort:19063,access:'public',enabled:true});document.querySelector('[data-role="advanced"]').open=true`);
  await new Promise(resolveFrame => setTimeout(resolveFrame, 80));
  const mobile = await inspect();
  await writeFile(join(output, 'mobile-metrics.json'), JSON.stringify(mobile, null, 2));
  assert.equal(mobile.modal, true); assert.equal(mobile.columns, 1); assert.equal(mobile.overflow, false);
  assert.equal(mobile.overflowY, 'auto'); assert.ok(mobile.scrollHeight > mobile.clientHeight);
  assert.ok(mobile.dialog.x >= 10 && mobile.dialog.right <= mobile.width - 10);
  assert.ok(mobile.dialog.y >= 10 && mobile.dialog.bottom <= mobile.height - 10);
  assert.ok(mobile.footer.bottom <= mobile.height - 10, 'confirmation actions must remain inside the viewport');
  await evaluate(`document.querySelector('[data-role="editor"]').scrollTop=100000`);
  const scrolled = await inspect();
  assert.equal(scrolled.scrollY, mobile.scrollY); assert.ok(scrolled.heading.y >= scrolled.dialog.y - 1);
  assert.ok(scrolled.footer.bottom <= scrolled.dialog.bottom + 1);
  assert.equal(scrolled.writes, 0);
  checks.mobileInternalScrollAndVisibleActions = scrolled;
  await screenshot('mobile.png');
  await evaluate(`document.querySelector('[data-role="editor"] [data-action="cancel"]').click();window.fixture.ui.destroy()`);
  await writeFile(join(output, 'result.json'), JSON.stringify({ status: 'passed', checks, screenshots, serviceRequests: 'fixture-only', deploymentExecuted: false }, null, 2) + '\n');
} catch (error) {
  await writeFile(join(output, 'error.json'), JSON.stringify({ message: error.message, stack: error.stack }, null, 2) + '\n');
  failed = true;
} finally {
  window?.destroy();
  await new Promise(resolveClosed => server.close(resolveClosed));
  app.exit(failed ? 1 : 0);
}
}
void main().catch(error => { console.error(error.stack); app.exit(1); });
