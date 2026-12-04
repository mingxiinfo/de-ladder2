import { app,BrowserWindow,dialog,ipcMain,session } from 'electron';
import { fileURLToPath } from 'node:url';
import { join,dirname } from 'node:path';
import { mkdir,writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { loadClientEngine } from '../src/development-engine.mjs';
import { registerNativeH2iBridge } from '../src/electron.mjs';
import { installElectronProfileTrust,applicationTrustOrigin } from '../src/transport.mjs';
import { createWindowsNetworkHost } from '../src/windows-host.mjs';
import { createMacNetworkHost } from '../src/macos-host.mjs';
import { clientRuntimeMode,prepareClientUserData } from '../src/runtime-mode.mjs';
import { createConnectionStore } from '../src/connection-store.mjs';
import { clearOwnedApplicationSessions } from '../src/application-sessions.mjs';

const directory=dirname(fileURLToPath(import.meta.url));
const runtimeMode=clientRuntimeMode({packaged:app.isPackaged,args:process.argv.slice(1)});
for(const notice of runtimeMode.notices)console.log(notice);
console.log(runtimeMode.packaged?'QP Tunnel Connect：成品模式，使用包内依赖。':runtimeMode.sourceRoot?'QP Tunnel Connect：显式旧制品兼容开发模式。':'QP Tunnel Connect：本仓源码开发模式。');
const {core,wireguard,wireguardCore}=await loadClientEngine({sourceRoot:runtimeMode.sourceRoot,packaged:runtimeMode.packaged});
app.setName('QP Tunnel Connect');
// Branding must not create a second profile or bypass the existing instance lock.
if(process.platform==='win32')app.setAppUserModelId('com.qpjoy.connect');
const smokeOutput=process.argv.find(value=>value.startsWith('--native-ui-smoke-output='))?.slice('--native-ui-smoke-output='.length);
app.setPath('userData',await prepareClientUserData({appData:app.getPath('appData'),...(smokeOutput!==undefined?{smokeOutput}:{})}));
if(smokeOutput)app.disableHardwareAcceleration();
if(!app.requestSingleInstanceLock()){app.quit();}else{
  void app.whenReady().then(async()=>{
  const window=new BrowserWindow({width:1100,height:780,minWidth:800,minHeight:620,show:false,
    title:'QP Tunnel Connect',backgroundColor:'#f7f8fd',icon:join(directory,process.platform==='win32'?'../ui/assets/qpjoy-icon.ico':'../ui/assets/qpjoy-icon.png'),
    webPreferences:{preload:join(directory,'preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true}});
  const pageUrl=new URL('../ui/index.html',import.meta.url).href;
  window.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  window.webContents.on('will-navigate',event=>event.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_contents,_permission,callback)=>callback(false));
  const applicationWindows=new Set(),trustedSessions=new Map();let applicationEpoch=0;
  async function onConnectionChanged(){applicationEpoch++;await clearOwnedApplicationSessions(applicationWindows,trustedSessions);}
  async function openApplication(application,imported){
    const url=new URL(application.url);
    if(!['https:','http:'].includes(url.protocol)||url.username||url.password)throw new Error('不支持的应用地址。');
    const sessionKey=createHash('sha256').update(`${applicationEpoch}|${imported.profileId}|${url.origin}`).digest('hex');
    let appSession=trustedSessions.get(sessionKey);
    if(!appSession){appSession=session.fromPartition(`native-h2i-${sessionKey}`);
      const approvedApplicationOrigin=applicationTrustOrigin(imported,url.href);
      if(approvedApplicationOrigin)installElectronProfileTrust(appSession,imported,{dedicatedSession:true,approvedApplicationOrigin});
      appSession.setPermissionRequestHandler((_contents,_permission,callback)=>callback(false));trustedSessions.set(sessionKey,appSession);}
    const child=new BrowserWindow({width:1120,height:800,parent:window,title:application.name,
      webPreferences:{session:appSession,contextIsolation:true,nodeIntegration:false,sandbox:true}});
    child.webContents.setWindowOpenHandler(()=>({action:'deny'}));
    child.webContents.on('will-navigate',(event,next)=>{try{if(new URL(next).origin!==url.origin)event.preventDefault();}catch{event.preventDefault();}});
    applicationWindows.add(child);child.on('closed',()=>applicationWindows.delete(child));await child.loadURL(url.href);
  }
  const macTarget=`darwin-${process.arch}`;
  const macToolsDirectory=app.isPackaged?join(process.resourcesPath,'wireguard',macTarget):join(directory,'../../..','.state/client-network-resources',macTarget,'electron-plugin/packages/wireguard-engines',macTarget,'resources/wireguard',macTarget);
  const networkHost=process.platform==='darwin'?createMacNetworkHost({core,userDataDir:join(app.getPath('userData'),'native-network'),bundledToolsDirectory:macToolsDirectory,arch:process.arch}):createWindowsNetworkHost({core,wireguard,wireguardCore});
  const connectionStore=createConnectionStore({directory:app.getPath('userData')});
  const bridge=registerNativeH2iBridge({ipcMain,window,dialog,pageUrl,core,wireguard,networkHost,openApplication,connectionStore,onConnectionChanged});
  let quitting=false,closing=false;
  window.on('close',event=>{if(quitting)return;event.preventDefault();if(closing)return;closing=true;
    void bridge.close().then(async result=>{if(result?.remoteReleasePending)await dialog.showMessageBox(window,{type:'info',message:'本机隧道与 DNS 已清理',detail:'远端暂不可达，租约释放尚未确认。客户端将退出；服务端租约仍按原授权和有效期管理。'});quitting=true;for(const child of applicationWindows)child.destroy();window.destroy();app.quit();})
      .catch(error=>dialog.showMessageBox(window,{type:'error',message:'暂不能退出：连接清理尚未确认',detail:error.message})).finally(()=>{closing=false;});});
  app.on('second-instance',()=>{if(window.isMinimized())window.restore();window.focus();});
  await window.loadURL(pageUrl);
  if(smokeOutput){
    const keyPair=core.createLauncherWireGuardKeyPair();if(core.wireGuardPublicKeyFromPrivateKey(keyPair.privateKey)!==keyPair.publicKey)throw new Error('Bundled Launcher key generation failed');
    const result=await window.webContents.executeJavaScript(`(async()=>{const state=await window.nativeH2i.state();await new Promise(resolve=>setTimeout(resolve,150));return {title:document.title,state,bridge:typeof window.nativeH2i.login,notice:document.getElementById('notice').textContent,loginDisabled:document.getElementById('login-button').disabled,nodeRequire:typeof require,scrollWidth:document.body.scrollWidth,viewport:innerWidth};})()`);
    if(result.title!=='QP Tunnel Connect'||result.state.profile!==null||typeof result.state.networkAvailable!=='boolean'||result.bridge!=='function'||!result.loginDisabled||result.nodeRequire!=='undefined'||result.scrollWidth>result.viewport||result.notice==='正在初始化…')throw new Error('Electron UI/IPC smoke failed');
    await mkdir(smokeOutput,{recursive:true});await writeFile(join(smokeOutput,'client.png'),(await window.webContents.capturePage()).toPNG());
    await writeFile(join(smokeOutput,'result.json'),JSON.stringify(result,null,2)+'\n');
    await bridge.close();quitting=true;window.destroy();app.exit(0);
  }else window.show();
  }).catch(error=>{console.error(error.stack);app.exit(1);});
}
