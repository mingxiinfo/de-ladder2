import { importClientProfileFiles } from './profile.mjs';
import { createNativeH2iClient } from './client.mjs';

export const ipcChannel='launcher-native-h2i';

/** Only the trusted local main frame may invoke the narrow, token-free bridge. */
export function registerNativeH2iBridge({ipcMain,window,dialog,pageUrl,core,wireguard,networkHost,openApplication,
  importer=importClientProfileFiles,clientFactory=createNativeH2iClient}) {
  let imported=null,client=null,operation=false;
  let networkStatus={available:false,reason:'尚未接入经过所有权验证的独立网络服务。登录与应用列表可用；隧道连接暂不可用。'};
  const ready=networkHost?.status?networkHost.status().then(value=>{networkStatus=value;}):Promise.resolve();
  const view=()=>({profile:imported?{deploymentId:imported.profile.deploymentId,origin:imported.profile.config.bootstrapApiBaseUrl,
    dns:imported.profile.dns,caFingerprint:imported.profile.trust.caFingerprint}:null,
    client:client?.state()??null,networkAvailable:networkStatus.available,
    networkReason:networkStatus.reason});
  async function dispatch(event,action,input={}) {
    if(event.sender!==window.webContents||event.senderFrame!==window.webContents.mainFrame
      ||event.senderFrame.url!==pageUrl)throw new Error('Native client IPC sender is not trusted');
    await ready;
    if(action==='state')return view();
    if(operation)throw new Error('请等待当前操作完成。');
    operation=true;
    try {
      if(action==='import') {
        if(client?.state().leasePending)throw new Error('请先断开当前连接。');
        const selected=await dialog.showOpenDialog(window,{title:'导入 Native H2I 连接资料',properties:['openFile'],filters:[{name:'连接资料',extensions:['json']}]});
        if(selected.canceled||selected.filePaths.length!==1)return view();
        const candidate=await importer(selected.filePaths[0]);
        const confirm=await dialog.showMessageBox(window,{type:'question',buttons:['取消','信任并导入'],defaultId:0,cancelId:0,
          title:'核对连接资料',message:`${candidate.profile.deploymentId}\n${candidate.profile.config.bootstrapApiBaseUrl}`,
          detail:`仅在连接资料来自可信管理员时导入。请通过可信渠道核对 CA SHA256：\n${candidate.profile.trust.caFingerprint}\n此 CA 只用于本客户端的该入口，不安装至系统。${candidate.profile.config.apiAddresses?.length?`\nAPI 备用地址：${candidate.profile.config.apiAddresses.join('、')}；仍校验同一域名和 CA，不自动切换 VPN。`:''}`});
        if(confirm.response!==1)return view();
        await client?.close();
        imported=candidate;client=clientFactory({imported,core,wireguard});
      } else {
        if(!client)throw new Error('请先导入连接资料。');
        if(action==='login')await client.login(input.account,input.password);
        else if(action==='refresh'){await client.refreshAccess();await client.refreshNetwork?.();}
        else if(action==='devices')return {devices:await client.devices()};
        else if(action==='logout')await client.logout();
        else if(action==='connect') {
          if(!networkHost||!networkStatus.available)throw new Error(view().networkReason);
          const approval=await dialog.showMessageBox(window,{type:'question',buttons:['取消','连接此部署'],defaultId:0,cancelId:0,
            title:'连接本部署内网',message:`连接 ${imported.profile.deploymentId}`,
            detail:`将注册此部署独立的 WireGuard 隧道服务，并为 ${imported.profile.dns.matchDomains.join(', ')} 设置 split DNS ${imported.profile.dns.server}。已有其他隧道不受接管；断开或正常退出时撤除本次规则和服务。`});
          if(approval.response!==1)return view();
          const host=await networkHost.prepare(imported);
          await client.connect(host);
        } else if(action==='disconnect')await client.disconnect();
        else if(action==='recover-network') {
          if(!networkHost?.recover||!networkStatus.available)throw new Error(view().networkReason);
          if(client.state().leasePending||client.state().network)throw new Error('请先断开当前连接，再清理上次连接。');
          const approval=await dialog.showMessageBox(window,{type:'warning',buttons:['取消','清理本部署连接'],defaultId:0,cancelId:0,title:'清理上次异常退出的连接',message:`只清理 ${imported.profile.deploymentId} 的专属隧道和 DNS 规则`,detail:'会核对受保护的归属记录、配置摘要及原客户端进程已退出。不匹配或仍由其他进程持有时拒绝清理。'});
          if(approval.response===1)await networkHost.recover(imported);
        }
        else if(action==='open-app') {
          await client.refreshAccess();
          const application=client.state().access?.applications.find(value=>value.id===input.id);
          if(!application)throw new Error('当前账号没有此应用的访问权限。');
          if(new URL(application.url).hostname===`launcher.${imported.profile.dns.matchDomains[0]}`&&!client.state().network?.connected)throw new Error('请先连接内网，再打开此应用。');
          await openApplication(application,imported);
        } else throw new Error('Unsupported native client action');
      }
      return view();
    } finally {operation=false;}
  }
  ipcMain.handle(ipcChannel,dispatch);
  return {view,async close(){const result=await client?.close();ipcMain.removeHandler(ipcChannel);return result;}};
}
