import { randomUUID,randomBytes } from 'node:crypto';
import { createPinnedFetch } from './transport.mjs';
import { checkedSnapshot,applyWithLauncherEngine } from './engine.mjs';
import { createDiagnosticTracker,freshNetworkEvidence,networkStepIds } from './diagnostics.mjs';

function applications(values) {
  if(!Array.isArray(values))return [];
  return values.filter(value=>{try{const url=new URL(value.url);return typeof value.id==='string'&&typeof value.name==='string'&&['http:','https:'].includes(url.protocol)&&!url.username&&!url.password;}catch{return false;}})
    .map(({id,name,url,category,icon,color})=>({id,name,url,category,icon,color}));
}

/** Passwords and access tokens stay in this main-process closure and are never persisted. */
export function createNativeH2iClient({imported,core,wireguard,fetchImpl=createPinnedFetch(imported),now=Date.now}) {
  for(const name of ['createLauncherClient','createLauncherNetworkSession','routePlanFromSnapshot'])if(typeof core?.[name]!=='function')throw new Error(`Launcher core export is missing: ${name}`);
  const api=core.createLauncherClient({baseUrl:imported.profile.config.bootstrapApiBaseUrl,fetchImpl});
  const diagnostics=createDiagnosticTracker(now);
  let auth=null,session=null,network=null,access=null,busy=false,monitor=null,lastRenewed=0,sessionPlatform=process.platform,sessionError=null;
  const invalidate=message=>{auth=null;access=null;sessionError=message;diagnostics.set('account','failed',message,'重新验证设备密码或使用兼容账号登录；如授权被撤销，请联系目标电脑的管理员。');if(network)network.evidence={...network.evidence,connected:false};};
  const expire=()=>{if(auth&&auth.expiresAt<=now())invalidate(auth.provider==='native-device'?'设备访问会话已过期，请重新输入设备密码。':'登录已过期，请重新登录。');};
  const state=()=>{expire();const evidence=network?structuredClone(network.evidence):null;
    if(evidence&&!freshNetworkEvidence(evidence,now())){evidence.connected=false;evidence.stale=true;}
    return {deploymentId:imported.profile.deploymentId,authenticated:!!auth,authKind:auth?(auth.provider==='native-device'?'device':'account'):null,userId:auth?.userId??null,sessionError,
      access:access?{...access,applications:access.applications.map(value=>({...value}))}:null,network:evidence,leasePending:!!session,busy,
      diagnostics:diagnostics.snapshot({network:network?.evidence,busy,authenticated:!!auth})};};
  const failed=(id,error)=>{if(error.networkEvidence){for(const key of networkStepIds)if(!error.networkEvidence.steps?.some(item=>item.id===key))diagnostics.set(key,'unknown','本轮检查未完成此阶段。','处理前面的失败项后重新检查。');diagnostics.evidence(error.networkEvidence);}diagnostics.fail(error.diagnosticStage??id,error);};
  const active=()=>{expire();if(!auth)throw Object.assign(new Error('A current local account login is required'),{status:401});return auth;};
  async function json(path,{body,authorization=true,capability}={}) {
    const headers={'content-type':'application/json'};
    if(authorization)headers.authorization=`Bearer ${active().token}`;
    if(capability)headers['x-mx-lease-capability']=capability;
    const response=await fetchImpl(new URL(path,imported.profile.config.bootstrapApiBaseUrl).href,{method:body===undefined?'GET':'POST',headers,...(body===undefined?{}:{body:JSON.stringify(body)}),redirect:'error'});
    if(response.ok||[401,403].includes(response.status))diagnostics.set('identity','passed','已从配置的 HTTPS 公网入口取得响应。','公网身份入口可响应；内网连接仍需以下各项检查。');
    if(!response.ok)throw Object.assign(new Error(`Native H2I request failed (${response.status})`),{status:response.status});
    return response.json();
  }
  async function refreshAccess(device) {
    try {
      const current=active(),result=await json('/internal/v1/mincave/session',{body:device?{device}:{}});
      if(result.allowed!==true||result.userId!==current.userId||result.authProvider!==current.provider||!['admin','employee'].includes(result.role)
        ||current.provider==='native-device'&&(result.role!=='employee'||result.canManage!==false))throw Object.assign(new Error('The QPJoy session does not match the authenticated local user'),{status:403});
      access={allowed:true,userId:result.userId,role:result.role,canManage:result.canManage===true,applications:applications(result.applications)};
      diagnostics.set('account','passed',current.provider==='native-device'?'已验证设备密码授予的服务访问权限。':'已核对当前账号身份与 H2I 访问权限。','访问授权已确认，继续检查网络连接。');
      return state();
    } catch(error) {
      // Only this full H2I session check establishes revoked account access.
      // A 403 from an individual resource must not log out the whole account.
      if(error.status===401||error.status===403)invalidate(auth?.provider==='native-device'?'设备访问授权已失效，请核对目标电脑的设备密码并重新连接。':error.status===401?'登录已失效，请重新登录。':'当前账号的 H2I 访问权限已失效，请联系管理员后重新登录。');
      else failed('identity',error);
      error.diagnosticStage=error.status===401||error.status===403?'account':'identity';
      throw error;
    }
  }
  async function releaseLease() {
    if(!session)return;
    const lease=session.lease;
    await json(`/internal/v1/launcher-network/leases/${encodeURIComponent(lease.leaseId)}/release`,{body:{requestedBy:'native-h2i-client'},authorization:!!auth&&auth.expiresAt>now(),capability:lease.capability});
    session=null;
  }
  async function renewLease(){
    if(!session)return;const current=active(),old=session.lease,expiresAt=Date.parse(old.expiresAt);
    if(now()-lastRenewed<3600000&&Number.isFinite(expiresAt)&&expiresAt-now()>3600000)return;
    const next=await api.enrollLease({productId:'mx-h2i',appId:'mx-h2i',mode:'standalone',identityKind:'user',leaseProfile:'employee',
      userId:current.userId,accessToken:current.token,leaseCapability:old.capability,newLeaseCapability:old.capability,
      installId:old.installId,deviceId:old.deviceId,publicKey:session.wireGuard.publicKey,platform:sessionPlatform,requestedBy:'native-h2i-renewal',requestId:randomUUID()});
    const changed=['leaseId','userId','installId','deviceId','leaseIp','publicKey','productId'].some(key=>next[key]!==old[key]);
    if(changed||next.status!=='active'||!Number.isFinite(Date.parse(next.expiresAt))||Date.parse(next.expiresAt)<=now())throw Object.assign(new Error('Renewed lease identity or lifetime changed; reconnect is required'),{code:'native_lease_changed'});
    session.lease={...next,capability:next.capability??old.capability};lastRenewed=now();
  }
  const client={
    state,
    reportPreparation(status,error){if(status==='failed')diagnostics.fail('preparation',error);else diagnostics.set('preparation',status,
      status==='passed'?'本机网络组件准备完成，连接时仍会核对资源所有权。':status==='pending'?'正在准备本机网络组件并等待系统授权。':undefined);return state();},
    reportApplication(status,error){if(status==='failed')diagnostics.set('application','failed','应用页面未能打开。','核对前面的网络检查；请管理员检查该应用服务、地址和端口。');
      else diagnostics.set('application',status==='passed'?'unknown':status,status==='passed'?'应用页面已打开，业务功能仍需自行验证。':'正在打开当前账号已获授权的应用。');return state();},
    async login(account,password,{device}={}) {
      if(busy||network||session)throw new Error('Disconnect the previous network session before changing accounts');
      if(typeof account!=='string'||!account.trim()||typeof password!=='string'||!password)throw new Error('Account and password are required');
      busy=true;auth=null;access=null;sessionError=null;
      diagnostics.resetAccount();diagnostics.set('identity','pending','正在连接配置的 HTTPS 身份入口。');diagnostics.set('account','pending','正在验证账号与 H2I 访问权限。');
      let loginStage='identity';
      try {
        const response=await json('/internal/v1/sdk/oauth/token',{authorization:false,body:{grant_type:'password',appId:'mx-h2i',audience:'mx-sdk',scope:'auth.read',username:account.trim(),password}});
        loginStage='account';
        const token=response?.token,userId=token?.principal?.kind==='user'?token.principal.userId:null;
        const expiresAt=Date.parse(token?.expires_at);
        if(typeof token?.access_token!=='string'||!token.access_token||token.token_type!=='Bearer'||token.auth_provider!=='local-password'
          ||token.audience!=='mx-sdk'||typeof userId!=='string'||!userId||token.subject!==`user:${userId}`
          ||!Number.isFinite(expiresAt)||expiresAt<=now())throw new Error('The SDK did not return a valid local user token');
        auth={token:token.access_token,userId,expiresAt,provider:'local-password'};
        await refreshAccess(device);
      } catch(error){auth=null;access=null;failed([401,403].includes(error.status)?'account':loginStage,error);
        if(loginStage==='identity'&&![401,403].includes(error.status))diagnostics.set('account','blocked','身份入口尚未验证，无法检查账号授权。');throw error;}finally{busy=false;password='';}
      return state();
    },
    async authenticateDeviceSession(token,{device}={}) {
      if(busy||network||session)throw new Error('Disconnect the previous network session before changing credentials');
      busy=true;auth=null;access=null;sessionError=null;diagnostics.resetAccount();
      diagnostics.set('account','pending','正在验证设备密码授予的服务访问权限。');
      try {
        const userId=token?.principal?.kind==='user'?token.principal.userId:null,expiresAt=Date.parse(token?.expires_at);
        const scopes=typeof token?.scope==='string'?token.scope.split(/\s+/).filter(Boolean):[];
        if(typeof token?.access_token!=='string'||!token.access_token||token.access_token.length>4096||token.token_type!=='Bearer'
          ||token.auth_provider!=='native-device'||token.audience!=='mx-sdk'||typeof userId!=='string'||!userId||token.subject!==`user:${userId}`
          ||scopes.length!==1||scopes[0]!=='auth.read'||!Array.isArray(token.principal.roles)||token.principal.roles.some(role=>/admin/i.test(role))
          ||!Array.isArray(token.principal.scopes)||token.principal.scopes.length!==1||token.principal.scopes[0]!=='auth.read'
          ||!Number.isFinite(expiresAt)||expiresAt<=now()||expiresAt>now()+8*3600000+30000)throw new Error('The device credential did not return a restricted access session');
        auth={token:token.access_token,userId,expiresAt,provider:'native-device'};
        await refreshAccess(device);
      }catch(error){auth=null;access=null;failed('account',error);throw error;}finally{busy=false;token=null;}
      return state();
    },
    refreshAccess,
    async devices(){const result=await json('/internal/v1/mincave/devices');if(result.userId!==active().userId||!Array.isArray(result.devices))throw new Error('Device response belongs to another user');return result.devices;},
    async connect({installation,context,engineOptions={}}) {
      if(busy||session||network)throw new Error('A network operation is already active');
      const current=active();
      if(!installation?.installId||!installation?.deviceId||!installation?.keyPair)throw new Error('Use the existing Launcher installation identity and key pair');
      busy=true;
      diagnostics.resetNetwork({keepPreparation:true});diagnostics.set('lease','pending','正在申请并核对本设备的网络租约。');
      let connectStage='lease';
      try {
        sessionPlatform=installation.platform??process.platform;
        session=await core.createLauncherNetworkSession(api,{productId:'mx-h2i',appId:'mx-h2i',mode:'standalone',identityKind:'user',leaseProfile:'employee',
          userId:current.userId,accessToken:current.token,installId:installation.installId,deviceId:installation.deviceId,keyPair:installation.keyPair,
          newLeaseCapability:`mxlc1.${randomBytes(32).toString('base64url')}`,deviceLabel:installation.deviceLabel,platform:installation.platform,requestId:randomUUID(),requestedBy:'native-h2i-client'});
        if(session?.lease?.userId!==current.userId)throw new Error('The network lease belongs to another user');
        if(session.lease.status!=='active'||!Number.isFinite(Date.parse(session.lease.expiresAt))||Date.parse(session.lease.expiresAt)<=now())throw new Error('The network lease is not active or has expired');
        checkedSnapshot(imported,session,core);
        diagnostics.set('lease','passed','租约身份、地址与允许路由已通过此部署的范围校验。','连接期间会按现有机制续期；身份变化时将断开。');
        connectStage='domestic';diagnostics.set('domestic','pending','正在等待 Domestic 应用本设备的连接配置。');
        const synchronized=await json(`/internal/v1/launcher-network/leases/${encodeURIComponent(session.lease.leaseId)}/domestic-peer/sync`,
          {body:{requestedBy:'native-h2i-client'},capability:session.lease.capability});
        if(synchronized.domesticPeerSync?.status!=='passed'||synchronized.domesticPeerSync?.execution!=='executed')throw new Error('The Domestic peer generation has not been applied');
        diagnostics.set('domestic','passed','Domestic 已确认执行本次设备配置同步。','此项记录配置同步结果；实际连通性以近期握手为准。');
        connectStage='preparation';diagnostics.set('preparation','pending','正在核对本机网络组件和资源所有权。');
        network=await applyWithLauncherEngine({imported,session,core,wireguard,context,...engineOptions,now});
        diagnostics.set('preparation','passed','本机网络组件与资源所有权检查通过。','正常断开时将撤除本次拥有的隧道和 DNS 规则。');diagnostics.evidence(network.evidence);
        lastRenewed=now();
        monitor=setInterval(()=>{if(!busy&&network)void client.refreshNetwork().catch(()=>{});},10000);monitor.unref?.();
      } catch(error){if(connectStage==='preparation'&&error.diagnosticStage&&error.diagnosticStage!=='preparation')diagnostics.set('preparation','passed','本机网络组件与资源所有权检查通过。');
        failed(connectStage,error);if(typeof error.recovery==='function')network={stop:error.recovery,evidence:{...error.networkEvidence,connected:false,cleanupPending:true,checkedAt:new Date(now()).toISOString()}};
        // Keep the remote lease while local cleanup is unconfirmed so retries retain ownership.
        if(!network)try{await releaseLease();}catch{}throw error;}finally{busy=false;}
      return state();
    },
    async disconnect() {
      if(busy)throw new Error('Wait for the current network operation to finish');busy=true;
      clearInterval(monitor);monitor=null;
      try{if(network){try{await network.stop();network=null;}catch(error){network.evidence={...network.evidence,connected:false,cleanupPending:true,checkedAt:new Date(now()).toISOString()};
          diagnostics.set('tunnel','failed','本机隧道或 DNS 规则的清理未获确认。','请重试断开；完成清理前不要切换设备或删除资源归属记录。');throw error;}}
        try{await releaseLease();}catch(error){failed('lease',error);throw error;}diagnostics.resetNetwork();}finally{busy=false;}
      return state();
    },
    async refreshNetwork(){
      if(busy||!network||network.evidence.cleanupPending)return state();busy=true;
      let refreshStage='identity';
      try{await refreshAccess();refreshStage='lease';await renewLease();if(session)diagnostics.set('lease','passed','当前租约仍在有效期内，身份与本次连接一致。','按现有机制续期；身份变化时会停止连接。');
        refreshStage='tunnel';if(network.check){network.evidence=await network.check();diagnostics.evidence(network.evidence);}}
      catch(error){if(refreshStage!=='identity'||error.status!==401&&error.status!==403)failed(refreshStage,error);
        if(network)network.evidence={...network.evidence,...error.networkEvidence,connected:false};
        if(!error.networkEvidence)for(const id of networkStepIds)diagnostics.set(id,'unknown','本轮检查未到达此阶段，保留的历史结果不能证明当前连接。','处理前面的失败项后重新检查。');
        if(error.status===401||error.status===403||error.code==='native_lease_changed'||!auth||auth.expiresAt<=now()||Date.parse(session?.lease?.expiresAt)<=now()){
          clearInterval(monitor);monitor=null;
          try{await network.stop();network=null;await releaseLease();}catch(cleanup){if(network){network.evidence={...network.evidence,connected:false,cleanupPending:true,checkedAt:new Date(now()).toISOString()};diagnostics.set('tunnel','failed','授权失效后的本机网络清理未获确认。','请重试断开，完成清理后再登录。');}throw cleanup;}
        }throw error;
      }finally{busy=false;}return state();
    },
    async logout() {if(busy)throw new Error('Wait for the current network operation to finish');try{await this.disconnect();}finally{auth=null;access=null;sessionError=null;diagnostics.resetAccount();}return state();},
    async close() {
      if(busy)throw new Error('Wait for the current network operation to finish');
      try{await this.logout();fetchImpl.close?.();return {closed:true,remoteReleasePending:false};}
      catch(error){if(network||busy)throw error;auth=null;access=null;fetchImpl.close?.();return {closed:true,remoteReleasePending:!!session};}
    }
  };return client;
}
