// Isolated real Electron UI. Authorization, installation and upgrade are fixtures;
// no UAC, SSH, service control or network deployment is permitted.
const {app,BrowserWindow}=require('electron');
const {resolve,join}=require('node:path');
const {pathToFileURL}=require('node:url');
const {mkdir,readFile,writeFile}=require('node:fs/promises');
const assert=require('node:assert/strict');
const output=resolve(process.argv[2]||`.state/elevation-timeout-ui-${Date.now()}`);
app.setPath('userData',join(output,'electron'));app.disableHardwareAcceleration();app.on('window-all-closed',()=>{});
let server,window;const checks=[];
const get=code=>window.webContents.executeJavaScript(code);
const click=id=>get(`document.getElementById(${JSON.stringify(id)}).click()`);
async function until(check,message){const end=Date.now()+10000;do{if(await check())return;await new Promise(resolve=>setTimeout(resolve,80));}while(Date.now()<end);throw new Error(message);}
async function openWindow(){
  if(window&&!window.isDestroyed())window.destroy();
  window=new BrowserWindow({show:false,width:1224,height:900,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false,partition:`elevation-${Date.now()}`}});
  await window.loadURL(`${server.url}/#token=${server.token}`);
  await until(()=>get(`document.getElementById('connection-label').textContent==='本机已连接'&&document.querySelector('[name="deploymentId"]').value==='lab'`),'UI did not initialize');
}
async function capture(name){await get('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');await writeFile(join(output,name),(await window.webContents.capturePage()).toPNG());}
(async()=>{
  await mkdir(output,{recursive:true});await app.whenReady();
  const {startBootstrapServer}=await import(pathToFileURL(resolve(__dirname,'../src/server.mjs')));
  const {validateProfile}=await import(pathToFileURL(resolve(__dirname,'../src/profile.mjs')));
  const forbidden=async()=>{throw new Error('Live operation forbidden in authorization UI smoke');};
  server=await startBootstrapServer({stateDir:join(output,'state'),port:0,inspectors:{local:forbidden,domestic:forbidden},sshDependencies:{probe:forbidden}});
  const profile=JSON.parse(await readFile(resolve(__dirname,'../examples/windows-internal.example.json'),'utf8'));
  profile.internal.dataDir=join(output,'never-run-runtime');profile.internal.ports.dns=15353;profile.domestic.ssh.identityFile=join(output,'unused-fixture-key');
  const validated=validateProfile(profile);assert.equal(validated.valid,true,JSON.stringify(validated.errors));
  const saved=await server.state.saveProfile(validated.profile,0),setup=await server.state.setup();
  await server.state.saveSetup({expectedRevision:setup.revision,expectedProfileRevision:saved.revision,view:'setup',step:1,auth:'key',adminAccount:'admin',draft:null});
  let elevated=false,mode='consent-timeout',authorizations=0,installs=0,upgrades=0;
  const originalRuntime=server.runtime.snapshot.bind(server.runtime),originalInstall=server.installation.snapshot.bind(server.installation);
  server.runtime.elevationStatus=()=>({available:true,elevated,requesting:false,authorization:{appName:'QP Tunnel',publisher:'unknown',development:true}});
  server.runtime.ensureElevated=async()=>{
    if(elevated)return server.runtime.elevationStatus();
    authorizations++;
    if(mode!=='success')throw Object.assign(new Error(mode==='consent-timeout'?'等待 Windows 管理员授权超时，尚未提交操作。请手动重试。':'管理员授权已完成，但组件未能及时就绪，尚未提交操作。请手动重试。'),{status:503,code:mode==='consent-timeout'?'ELEVATION_CONSENT_TIMEOUT':'ELEVATION_STARTUP_TIMEOUT'});
    elevated=true;return server.runtime.elevationStatus();
  };
  server.runtime.snapshot=async(...args)=>{const value=await originalRuntime(...args);value.status={...value.status,phase:elevated?'prepared':'unknown',busy:false,prepared:elevated,profileMatches:elevated,profileRevision:saved.revision,deploymentId:saved.profile.deploymentId};value.capabilities.prepare=true;value.gatewayUpgrade={available:true};return value;};
  server.installation.snapshot=async(...args)=>{const value=await originalInstall(...args);value.capabilities.start=true;value.status={...value.status,phase:'interrupted',profileMatches:true,busy:false,taskId:'fixture-interrupted'};return value;};
  server.runtime.submit=forbidden;
  server.installation.submit=async()=>{assert.equal(elevated,true);installs++;return {taskId:'fixture-install-only',status:'queued'};};
  server.runtime.upgradeGateway=async()=>{assert.equal(elevated,true);upgrades++;return {taskId:'fixture-upgrade-only',status:'queued'};};
  server.runtime.diagnostics=async()=>({runtime:{availability:{status:'unavailable',reason:'isolated fixture'}},logs:[]});
  await openWindow();await get(`document.querySelector('[data-step="1"]').click()`);await click('install-button');
  await until(()=>get(`document.getElementById('message').textContent.includes('等待 Windows 管理员授权超时')`),'Consent timeout not shown');
  assert.equal(authorizations,1);assert.equal(installs,0);assert.equal(upgrades,0);await capture('consent-timeout.png');
  checks.push('consent timeout names authorization and never submits installation or auto-retries UAC');
  mode='startup-timeout';await get(`document.querySelector('[data-view="advanced"]').click();document.getElementById('gateway-upgrade-panel').open=true`);await click('gateway-upgrade');
  await until(()=>get(`document.getElementById('message').textContent.includes('组件未能及时就绪')`),'Startup timeout not shown');
  assert.equal(authorizations,2);assert.equal(installs,0);assert.equal(upgrades,0);
  checks.push('authorized component startup timeout cannot submit gateway upgrade');
  mode='success';await openWindow();await get(`document.querySelector('[data-step="1"]').click();const originalFetch=window.fetch.bind(window);let failStatus=false;window.fetch=async(path,options)=>{if(path==='/api/state'&&failStatus){failStatus=false;throw new DOMException('fixture status timeout','TimeoutError');}const response=await originalFetch(path,options);if(path==='/api/elevation'&&response.ok)failStatus=true;return response;};void 0;`);
  await click('install-button');
  await until(()=>get(`document.getElementById('message').textContent.includes('授权已完成，但未能读取运行状态')`),'Successful authorization was mislabeled after status read failed');
  assert.equal(authorizations,3);assert.equal(installs,0);assert.equal(upgrades,0);await capture('authorized-status-read-failed.png');
  checks.push('POST success followed by status TimeoutError remains explicitly authorized without task submission or another UAC');
  await until(()=>get(`document.getElementById('admin-password-field').hidden&&!document.getElementById('install-button').disabled`),'Periodic state reread did not confirm prepared authorized session');
  await click('install-button');await until(()=>installs===1,'Manual continuation did not reuse authorized session');
  assert.equal(authorizations,3);await until(()=>get(`!document.getElementById('install-button').disabled`),'Installation action did not settle');
  checks.push('after a successful state reread, manual installation continues through the existing path with the same authorization');
  await get(`document.querySelector('[data-view="advanced"]').click();document.getElementById('gateway-upgrade-panel').open=true`);await click('gateway-upgrade');
  await until(()=>upgrades===1,'Manual gateway upgrade did not reuse the session');assert.equal(authorizations,3);
  checks.push('manual gateway upgrade also reuses the confirmed session without a second authorization');
  await writeFile(join(output,'result.json'),JSON.stringify({passed:true,checks,authorizations,installs,upgrades},null,2)+'\n');console.log(JSON.stringify({passed:true,checks:checks.length,output}));
})().catch(async error=>{await writeFile(join(output,'result.json'),JSON.stringify({passed:false,checks,error:error.stack},null,2)).catch(()=>{});console.error(error.stack);process.exitCode=1;}).finally(async()=>{if(window&&!window.isDestroyed())window.destroy();if(server)await server.close();app.exit(process.exitCode||0);});
