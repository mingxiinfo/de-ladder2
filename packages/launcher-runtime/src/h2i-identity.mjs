import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { preserveMethodMetadata } from './method-metadata.mjs';
import { readServiceJson,validateServicesState } from './service-state.mjs';
import { serviceGeneration } from './service-rules.mjs';

const denied=(message,statusCode=403)=>Object.assign(new Error(message),{statusCode,code:'native_h2i_identity_denied'});
const unsupported=async()=>{throw Object.assign(new Error('QPJoy 成员管理尚未接入；请在服务端管理明确的 H2I 访问授权。'),{statusCode:503,code:'native_mincave_management_unavailable'});};
const marker=Symbol.for('qpjoy.launcher.nativeH2iIdentity');

export async function nativeServiceApplications(runtime,{read=readServiceJson}={}) {
  if(!runtime.profile.internal?.dataDir)return [];
  try {
    const directory=join(runtime.profile.internal.dataDir,'services');
    const state=validateServicesState(runtime,await read(join(directory,'services.json'))),gateway=await read(join(directory,'gateway-status.json'));
    const age=Date.now()-Date.parse(gateway.checkedAt);
    if(gateway.deploymentId!==runtime.profile.deploymentId||gateway.phase!=='ready'||!Number.isFinite(age)||age< -1000||age>5000||gateway.generation!==serviceGeneration(state.appliedServices))return [];
    return state.appliedServices.filter(service=>service.enabled&&service.protocol==='http').map(service=>({id:`qp-${service.id}`,name:service.name,
      url:`https://launcher.${runtime.profile.access.dns.zone}:${service.internalPort}/`,category:'本机服务',icon:'globe',color:'#6955ff'}));
  }catch{return [];}
}

async function loadHelpers(runtime) {
  const from=path=>import(pathToFileURL(join(runtime.coreDir,'dist','src','lib',path)).href);
  const [security,workspace,devices]=await Promise.all([from('web-session-security.js'),from('mincave-workspace.js'),from('mincave-devices.js')]);
  return {...security,...workspace,...devices};
}

/** Local accounts keep their existing IAM userId; no Feishu claim or externalId is fabricated. */
export function installNativeH2iIdentityPolicy({SdkGatewayController,MinCaveService,runtime,helpers}) {
  if(SdkGatewayController) {
    const prototype=SdkGatewayController.prototype;
    if(typeof prototype?.token!=='function'||prototype[marker])throw new Error('Native SDK token hook is unavailable');
  }
  if(MinCaveService) {
    const prototype=MinCaveService.prototype;
    for(const name of ['identity','session','devices','members','updateWorkspace','update'])if(typeof prototype?.[name]!=='function')throw new Error(`Native MinCave hook is missing: ${name}`);
    if(prototype[marker])throw new Error('Native MinCave hook is already installed');
    if(!helpers&&typeof runtime.coreDir!=='string')throw new Error('Native MinCave requires the verified v1 helper artifact');
  }
  if(SdkGatewayController) {
    const prototype=SdkGatewayController.prototype,original=prototype.token;
    prototype.token=async function nativePasswordToken(rawBody,sourceIp) {
      if(!rawBody||typeof rawBody!=='object'||Array.isArray(rawBody))throw denied('A password grant request is required',400);
      const grant=rawBody.grant_type??rawBody.grantType??'password';
      if(grant!=='password'||rawBody.appId!=='mx-h2i'||(rawBody.audience&&rawBody.audience!=='mx-sdk')
        ||(rawBody.grant_type&&rawBody.grantType&&rawBody.grant_type!==rawBody.grantType))throw denied('Native SDK only permits password grants for mx-h2i');
      // Preserve v1 password verification, rate limiting, signed token issuance and audit.
      return original.call(this,{...rawBody,grant_type:'password',appId:'mx-h2i',audience:'mx-sdk',scope:'auth.read',scopes:['auth.read']},sourceIp,undefined);
    };
    preserveMethodMetadata(original,prototype.token);
    Object.defineProperty(prototype,marker,{value:true});
  }
  if(MinCaveService) {
    const prototype=MinCaveService.prototype,tenantKey=`native-${runtime.profile.deploymentId}`;
    let helperPromise;
    const getHelpers=()=>helperPromise??=(helpers?Promise.resolve(helpers):loadHelpers(runtime)).then(value=>{
      for(const name of ['passwordSessionActive','mincaveApplications','mincaveSessionDevice'])if(typeof value[name]!=='function')throw new Error(`Native MinCave v1 helper is missing: ${name}`);
      return value;
    });
    prototype.identity=async function nativeLocalIdentity(authorization) {
      if(typeof authorization!=='string'||!/^Bearer [^\s]{1,4096}$/.test(authorization))throw denied('A signed local user access token is required',401);
      const auth=await this.store.introspectToken({token:authorization.slice(7),audience:'mx-sdk'});
      if(!auth.active||auth.tokenKind!=='jwt'||!['local-password','native-device'].includes(auth.authProvider)||auth.appId!=='mx-h2i'
        ||!Array.isArray(auth.scopes)||!auth.scopes.includes('auth.read')||auth.principal?.kind!=='user'
        ||typeof auth.principal.userId!=='string'||!auth.principal.userId||!Number.isFinite(Date.parse(auth.issuedAt)))throw denied('A signed local H2I user token is required',401);
      const [user,access]=await Promise.all([this.store.getUserCenterUser(auth.principal.userId),this.store.getLauncherProductUserAccess('mx-h2i',auth.principal.userId)]);
      const library=await getHelpers();
      if(auth.authProvider==='native-device'&&(!user?.nativeDevice||user.nativeDevice.deploymentId!==runtime.profile.deploymentId
        ||!(Date.parse(user.nativeDevice.accessExpiresAt)>Date.now())||auth.scopes.length!==1||auth.scopes[0]!=='auth.read'))throw denied('设备访问会话已失效，请重新输入设备密码。',401);
      if(!user||user.userId!==auth.principal.userId||user.status!=='active'||user.appAccess?.deniedAppIds?.includes('mx-h2i')
        ||access?.blocked!==false||access.productId!=='mx-h2i'||access.userId!==user.userId
        ||!library.passwordSessionActive(user,Date.parse(auth.issuedAt)/1000))throw denied('此本机账号没有有效的 QPJoy / H2I 访问权限。');
      return {user,tenantKey,authProvider:auth.authProvider,nativeSubject:`${tenantKey}:${user.userId}`};
    };
    prototype.session=async function nativeLocalSession(authorization,body) {
      const {user,nativeSubject,authProvider}=await this.identity(authorization),library=await getHelpers();
      const device=library.mincaveSessionDevice(body),now=new Date().toISOString();
      const previous=await this.store.getRecord('mincave-member',user.userId);
      if(previous&&(previous.tenantKey!==tenantKey||previous.authProvider!==authProvider||previous.nativeSubject!==nativeSubject))throw denied('已有账号关系需要先完成身份迁移。');
      const member={...previous,userId:user.userId,tenantKey,authProvider,nativeSubject,
        // Keep the legacy JSON model field empty, never impersonate a Feishu subject.
        feishuSubject:'',firstSeenAt:previous?.firstSeenAt??now,lastSeenAt:now};
      await this.store.upsertRecord('mincave-member',user.userId,member,this.config.siteId);
      if(device)await this.store.recordMinCaveDevice(user.userId,device);
      const workspace=await this.store.getMinCaveWorkspace(tenantKey);
      return {allowed:true,role:authProvider!=='native-device'&&user.roleIds?.includes('mx-admin')?'admin':'employee',canManage:false,companyName:runtime.profile.deploymentId,
        userId:user.userId,authProvider,applications:[...(authProvider==='native-device'?[]:library.mincaveApplications(workspace,user.profile?.department??'',member.appIds)),...await nativeServiceApplications(runtime)],
        management:{available:false,code:'native_mincave_management_unavailable'}};
    };
    prototype.devices=async function nativeLocalDevices(authorization) {
      const {user}=await this.identity(authorization);
      const devices=await this.store.listMinCaveDevices(user.userId);
      return {userId:user.userId,devices:devices.map(({userId:_owner,...device})=>device)};
    };
    // Existing management invariants assume verified Feishu subjects. Fail closed
    // until those transitions have a native implementation and dedicated tests.
    prototype.members=unsupported;prototype.updateWorkspace=unsupported;prototype.update=unsupported;
    Object.defineProperty(prototype,marker,{value:true});
  }
  return {sdkGrant:'password:mx-h2i',mincaveLocalSession:Boolean(MinCaveService),mincaveManagement:false};
}
