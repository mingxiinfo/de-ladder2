import { randomUUID,randomBytes } from 'node:crypto';
import { createPinnedFetch } from './transport.mjs';
import { checkedSnapshot,applyWithLauncherEngine } from './engine.mjs';

function applications(values) {
  if(!Array.isArray(values))return [];
  return values.filter(value=>{try{const url=new URL(value.url);return typeof value.id==='string'&&typeof value.name==='string'&&['http:','https:'].includes(url.protocol)&&!url.username&&!url.password;}catch{return false;}})
    .map(({id,name,url,category,icon,color})=>({id,name,url,category,icon,color}));
}

/** Passwords and access tokens stay in this main-process closure and are never persisted. */
export function createNativeH2iClient({imported,core,wireguard,fetchImpl=createPinnedFetch(imported),now=Date.now}) {
  for(const name of ['createLauncherClient','createLauncherNetworkSession','routePlanFromSnapshot'])if(typeof core?.[name]!=='function')throw new Error(`Launcher core export is missing: ${name}`);
  const api=core.createLauncherClient({baseUrl:imported.profile.config.bootstrapApiBaseUrl,fetchImpl});
  let auth=null,session=null,network=null,access=null,busy=false,monitor=null,lastRenewed=0,sessionPlatform=process.platform;
  const state=()=>({deploymentId:imported.profile.deploymentId,authenticated:!!auth&&auth.expiresAt>now(),userId:auth?.userId??null,
    access:access?{...access,applications:access.applications.map(value=>({...value}))}:null,network:network?{...network.evidence}:null,leasePending:!!session,busy});
  const active=()=>{if(!auth||auth.expiresAt<=now())throw new Error('A current local account login is required');return auth;};
  async function json(path,{body,authorization=true,capability}={}) {
    const headers={'content-type':'application/json'};
    if(authorization)headers.authorization=`Bearer ${active().token}`;
    if(capability)headers['x-mx-lease-capability']=capability;
    const response=await fetchImpl(new URL(path,imported.profile.config.bootstrapApiBaseUrl).href,{method:body===undefined?'GET':'POST',headers,...(body===undefined?{}:{body:JSON.stringify(body)}),redirect:'error'});
    if(!response.ok)throw Object.assign(new Error(`Native H2I request failed (${response.status})`),{status:response.status});
    return response.json();
  }
  async function refreshAccess(device) {
    const current=active(),result=await json('/internal/v1/mincave/session',{body:device?{device}:{}});
    if(result.allowed!==true||result.userId!==current.userId||result.authProvider!=='local-password'||!['admin','employee'].includes(result.role))throw new Error('The QPJoy session does not match the authenticated local user');
    access={allowed:true,userId:result.userId,role:result.role,canManage:result.canManage===true,applications:applications(result.applications)};
    return state();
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
    async login(account,password,{device}={}) {
      if(busy||network||session)throw new Error('Disconnect the previous network session before changing accounts');
      if(typeof account!=='string'||!account.trim()||typeof password!=='string'||!password)throw new Error('Account and password are required');
      busy=true;auth=null;access=null;
      try {
        const response=await json('/internal/v1/sdk/oauth/token',{authorization:false,body:{grant_type:'password',appId:'mx-h2i',audience:'mx-sdk',scope:'auth.read',username:account.trim(),password}});
        const token=response?.token,userId=token?.principal?.kind==='user'?token.principal.userId:null;
        const expiresAt=Date.parse(token?.expires_at);
        if(typeof token?.access_token!=='string'||!token.access_token||token.token_type!=='Bearer'||token.auth_provider!=='local-password'
          ||token.audience!=='mx-sdk'||typeof userId!=='string'||!userId||token.subject!==`user:${userId}`
          ||!Number.isFinite(expiresAt)||expiresAt<=now())throw new Error('The SDK did not return a valid local user token');
        auth={token:token.access_token,userId,expiresAt};
        await refreshAccess(device);
      } catch(error){auth=null;access=null;throw error;}finally{busy=false;password='';}
      return state();
    },
    refreshAccess,
    async devices(){const result=await json('/internal/v1/mincave/devices');if(result.userId!==active().userId||!Array.isArray(result.devices))throw new Error('Device response belongs to another user');return result.devices;},
    async connect({installation,context,engineOptions={}}) {
      if(busy||session||network)throw new Error('A network operation is already active');
      const current=active();
      if(!installation?.installId||!installation?.deviceId||!installation?.keyPair)throw new Error('Use the existing Launcher installation identity and key pair');
      busy=true;
      try {
        sessionPlatform=installation.platform??process.platform;
        session=await core.createLauncherNetworkSession(api,{productId:'mx-h2i',appId:'mx-h2i',mode:'standalone',identityKind:'user',leaseProfile:'employee',
          userId:current.userId,accessToken:current.token,installId:installation.installId,deviceId:installation.deviceId,keyPair:installation.keyPair,
          newLeaseCapability:`mxlc1.${randomBytes(32).toString('base64url')}`,deviceLabel:installation.deviceLabel,platform:installation.platform,requestId:randomUUID(),requestedBy:'native-h2i-client'});
        if(session?.lease?.userId!==current.userId)throw new Error('The network lease belongs to another user');
        checkedSnapshot(imported,session,core);
        const synchronized=await json(`/internal/v1/launcher-network/leases/${encodeURIComponent(session.lease.leaseId)}/domestic-peer/sync`,
          {body:{requestedBy:'native-h2i-client'},capability:session.lease.capability});
        if(synchronized.domesticPeerSync?.status!=='passed'||synchronized.domesticPeerSync?.execution!=='executed')throw new Error('The Domestic peer generation has not been applied');
        network=await applyWithLauncherEngine({imported,session,core,wireguard,context,...engineOptions});
        lastRenewed=now();
        monitor=setInterval(()=>{if(!busy&&network)void client.refreshNetwork().catch(()=>{});},10000);monitor.unref?.();
      } catch(error){if(typeof error.recovery==='function')network={stop:error.recovery,evidence:{connected:false,cleanupPending:true}};try{await releaseLease();}catch{}throw error;}finally{busy=false;}
      return state();
    },
    async disconnect() {
      if(busy)throw new Error('Wait for the current network operation to finish');busy=true;
      clearInterval(monitor);monitor=null;
      try{if(network){await network.stop();network=null;}await releaseLease();}finally{busy=false;}
      return state();
    },
    async refreshNetwork(){
      if(busy||!network)return state();busy=true;
      try{await refreshAccess();await renewLease();if(network.check)network.evidence=await network.check();}
      catch(error){if(network)network.evidence={...network.evidence,connected:false,checkedAt:new Date().toISOString()};
        if(error.status===401||error.status===403||error.code==='native_lease_changed'||!auth||auth.expiresAt<=now()||Date.parse(session?.lease?.expiresAt)<=now()){
          clearInterval(monitor);monitor=null;
          try{await network.stop();network=null;await releaseLease();}catch(cleanup){if(network)network.evidence={connected:false,cleanupPending:true};throw cleanup;}
        }throw error;
      }finally{busy=false;}return state();
    },
    async logout() {if(busy)throw new Error('Wait for the current network operation to finish');try{await this.disconnect();}finally{auth=null;access=null;}return state();},
    async close() {
      if(busy)throw new Error('Wait for the current network operation to finish');
      try{await this.logout();fetchImpl.close?.();return {closed:true,remoteReleasePending:false};}
      catch(error){if(network||busy)throw error;auth=null;access=null;fetchImpl.close?.();return {closed:true,remoteReleasePending:!!session};}
    }
  };return client;
}
