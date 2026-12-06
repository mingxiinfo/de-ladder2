import { importClientProfileFiles } from './profile.mjs';
import { createNativeH2iClient } from './client.mjs';
import { pairClientProfile, pairDeviceSession } from './pairing.mjs';

export const ipcChannel='launcher-native-h2i';

/** Only the trusted local main frame may invoke the narrow, token-free bridge. */
export function registerNativeH2iBridge({ipcMain,window,webContents,ownerWindow,dialog,pageUrl,core,wireguard,networkHost,openApplication,connectionStore,onConnectionChanged,acceptOperations=()=>true,
  importer=importClientProfileFiles,pairer=pairClientProfile,devicePairer=pairDeviceSession,clientFactory=createNativeH2iClient}) {
  const contents=webContents??window?.webContents,dialogOwner=ownerWindow??window;
  if(!contents)throw new Error('Native client requires its own trusted web contents');
  let imported=null,client=null,operation=false,selectedId=null,selectedName=null,storeError=null,initialized=false,closing=false,disposed=false;
  let networkStatus={available:false,reason:'尚未接入经过所有权验证的独立网络服务。登录与应用列表可用；隧道连接暂不可用。'};
  async function checkNetwork(){if(!networkHost?.status)return;try{networkStatus=await networkHost.status();}
    catch{networkStatus={available:false,reason:'无法检查本机网络组件。仍可添加电脑、登录和查看应用；修复组件或权限后可点击刷新重试。'};}}
  const restored=connectionStore?connectionStore.load().then(saved=>{
    if(!saved.currentId)return;try{const selected=connectionStore.get(saved.currentId);imported=selected.imported;selectedId=selected.id;selectedName=selected.name;client=clientFactory({imported,core,wireguard});}
    catch{storeError='上次连接资料已失效或损坏，请选择其他连接或重新导入。';}
  }).catch(()=>{storeError='无法恢复保存的连接资料。原文件保持不变，可以重新导入或配对。';}):Promise.resolve();
  const ready=Promise.all([checkNetwork(),restored]).then(()=>{initialized=true;});
  const view=()=>({profile:imported?{id:selectedId,name:selectedName??imported.profile.deploymentId,deploymentId:imported.profile.deploymentId,origin:imported.profile.config.bootstrapApiBaseUrl,
    deviceCode:imported.profile.deviceAccess?.deviceCode??null,
    dns:imported.profile.dns,caFingerprint:imported.profile.trust.caFingerprint}:null,
    client:client?.state()??null,networkAvailable:networkStatus.available,
    networkReason:networkStatus.reason,connections:connectionStore?.list(selectedId)??[],connectionStoreError:storeError??connectionStore?.snapshot().error??null});
  const assertSwitchable=()=>{const state=client?.state();if(state?.busy||state?.network||state?.leasePending)throw new Error('请等待当前操作完成并断开当前连接，再更换或移除连接资料。');};
  async function endApplicationSessions(){try{await onConnectionChanged?.();}catch{throw Object.assign(new Error('旧应用窗口或会话未能完全清理，请重试操作。'),{code:'APPLICATION_SESSION_CLEANUP_FAILED'});}}
  async function replace(candidate){
    assertSwitchable();await endApplicationSessions();await client?.close();imported=candidate;client=clientFactory({imported,core,wireguard});selectedId=null;selectedName=null;storeError=null;
    if(connectionStore){try{const saved=await connectionStore.save(candidate);selectedId=saved.id;selectedName=saved.name;}catch{storeError='连接资料已添加，但最近连接未能保存。本次仍可使用，请检查数据目录或移除无效记录后重试。';}}
  }
  async function dispatch(event,action,input={}) {
    if(event.sender!==contents||event.senderFrame!==contents.mainFrame
      ||event.senderFrame.url!==pageUrl)throw new Error('Native client IPC sender is not trusted');
    await ready;
    if(disposed||closing)throw new Error('连接窗口正在关闭，请稍后重试。');
    if(action==='state')return view();
    if(!acceptOperations())throw new Error('正在退出，请稍候。');
    if(operation)throw new Error('请等待当前操作完成。');
    operation=true;
    try {
      if(action==='device-pair') {
        assertSwitchable();
        let trusted;try{if(imported?.profile.config.bootstrapApiBaseUrl===new URL(input.origin).origin)trusted=imported;}catch{}
        const candidate=await devicePairer(input,{imported:trusted});
        await replace(candidate.imported);
        try{await client.authenticateDeviceSession(candidate.token);}finally{candidate.token=null;}
      } else if(action==='pair') {
        assertSwitchable();
        const candidate=await pairer(input);
        await replace(candidate);
      } else if(action==='import') {
        assertSwitchable();
        const selected=await dialog.showOpenDialog(dialogOwner,{title:'导入 Native H2I 连接资料',properties:['openFile'],filters:[{name:'连接资料',extensions:['json']}]});
        if(selected.canceled||selected.filePaths.length!==1)return view();
        const candidate=await importer(selected.filePaths[0]);
        const confirm=await dialog.showMessageBox(dialogOwner,{type:'question',buttons:['取消','信任并导入'],defaultId:0,cancelId:0,
          title:'核对连接资料',message:`${candidate.profile.deploymentId}\n${candidate.profile.config.bootstrapApiBaseUrl}`,
          detail:`仅在连接资料来自可信管理员时导入。请通过可信渠道核对 CA SHA256：\n${candidate.profile.trust.caFingerprint}\n${candidate.profile.trust.publicTls==='system'?'公网入口使用系统受信 HTTPS；此 CA 仅用于本部署内网应用。':'此 CA 只用于本客户端的该部署。'}不安装至系统。${candidate.profile.config.apiAddresses?.length?`\nAPI 备用地址：${candidate.profile.config.apiAddresses.join('、')}；仍校验同一域名与证书信任，不自动切换 VPN。`:''}`});
        if(confirm.response!==1)return view();
        await replace(candidate);
      } else if(action==='select-connection'){
        if(!connectionStore)throw new Error('当前客户端未启用最近连接。');assertSwitchable();const selected=connectionStore.get(input.id);
        await endApplicationSessions();await client?.close();const replacement=clientFactory({imported:selected.imported,core,wireguard});
        imported=selected.imported;client=replacement;selectedId=selected.id;selectedName=selected.name;storeError=null;
        await connectionStore.select(selected.id);
      } else if(action==='forget-connection'){
        if(!connectionStore)throw new Error('当前客户端未启用最近连接。');
        const record=connectionStore.list(selectedId).find(value=>value.id===input.id);if(!record)throw new Error('这条连接记录已不存在。');
        if(record.current)assertSwitchable();
        const approval=await dialog.showMessageBox(dialogOwner,{type:'question',buttons:['取消','移除本机记录'],defaultId:0,cancelId:0,
          title:'移除最近连接',message:`移除 ${record.name}？`,detail:'只删除这台电脑保存的连接入口。不会撤销服务器上的账号授权，也不会删除目标电脑或服务。'});
        if(approval.response!==1)return view();
        if(record.current){assertSwitchable();await endApplicationSessions();await client?.close();client=null;imported=null;selectedId=null;selectedName=null;}
        await connectionStore.forget(record.id);storeError=null;
      } else {
        if(!client)throw new Error('请先用连接码配对或导入连接资料。');
        if(action==='login'){assertSwitchable();await endApplicationSessions();await client.login(input.account,input.password);}
        else if(action==='refresh'){
          await checkNetwork();
          // A network refresh checks account access and tears down revoked leases.
          // Calling refreshAccess first would skip that cleanup on a denial.
          const current=client.state();if(current.network&&client.refreshNetwork)await client.refreshNetwork();else if(current.authenticated)await client.refreshAccess();
        }
        else if(action==='devices')return {devices:await client.devices()};
        else if(action==='logout'){
          let failure;try{await client.logout();}catch(error){failure=error;}
          try{await endApplicationSessions();}catch(error){failure??=error;}
          if(failure)throw failure;
        }
        else if(action==='connect') {
          if(!networkHost||!networkStatus.available){client.reportPreparation?.('blocked');throw new Error(view().networkReason);}
          const approval=await dialog.showMessageBox(dialogOwner,{type:'question',buttons:['取消','连接此部署'],defaultId:0,cancelId:0,
            title:'连接本部署内网',message:`连接 ${imported.profile.deploymentId}`,
            detail:`将注册此部署独立的 WireGuard 隧道服务，并为 ${imported.profile.dns.matchDomains.join(', ')} 设置 split DNS ${imported.profile.dns.server}。已有其他隧道不受接管；断开或正常退出时撤除本次规则和服务。`});
          if(approval.response!==1)return view();
          let host;client.reportPreparation?.('pending');
          try{host=await networkHost.prepare(imported);client.reportPreparation?.('passed');}catch(error){client.reportPreparation?.('failed',error);throw error;}
          await client.connect(host);
        } else if(action==='disconnect')await client.disconnect();
        else if(action==='recover-network') {
          if(!networkHost?.recover||!networkStatus.available)throw new Error(view().networkReason);
          if(client.state().leasePending||client.state().network)throw new Error('请先断开当前连接，再清理上次连接。');
          const approval=await dialog.showMessageBox(dialogOwner,{type:'warning',buttons:['取消','清理本部署连接'],defaultId:0,cancelId:0,title:'清理上次异常退出的连接',message:`只清理 ${imported.profile.deploymentId} 的专属隧道和 DNS 规则`,detail:'会核对受保护的归属记录、配置摘要及原客户端进程已退出。不匹配或仍由其他进程持有时拒绝清理。'});
          if(approval.response===1)await networkHost.recover(imported);
        }
        else if(action==='open-app') {
          await client.refreshAccess();
          const application=client.state().access?.applications.find(value=>value.id===input.id);
          if(!application)throw new Error('当前账号没有此应用的访问权限。');
          if(new URL(application.url).hostname===`launcher.${imported.profile.dns.matchDomains[0]}`&&!client.state().network?.connected)throw new Error('请先连接内网，再打开此应用。');
          client.reportApplication?.('pending');
          try{await openApplication(application,imported);client.reportApplication?.('passed');}catch(error){client.reportApplication?.('failed',error);throw error;}
        } else throw new Error('Unsupported native client action');
      }
      return view();
    } finally {operation=false;}
  }
  ipcMain.handle(ipcChannel,dispatch);
  const remove=()=>{if(!disposed){ipcMain.removeHandler(ipcChannel);disposed=true;}};
  const idle=()=>{if(!initialized||operation||closing)throw new Error('请等待当前连接操作完成后再关闭窗口。');};
  return {view,lifecycle:()=>({busy:operation,ready:initialized&&!disposed,closing}),
    async close({dispose=true}={}){
      if(disposed)return;
      idle();closing=true;
      try{
        const result=await client?.close();
        if(dispose)remove();
        else client=imported?clientFactory({imported,core,wireguard}):null;
        return result;
      }finally{closing=false;}
    },
    dispose(){if(disposed)return;idle();assertSwitchable();remove();}
  };
}
