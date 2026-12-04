import { Resolver,lookup } from 'node:dns/promises';
import { containsCidr } from './profile.mjs';
import { diagnosticStep,diagnosticFailure } from './diagnostics.mjs';

export function checkedSnapshot(imported,session,core) {
  const {profile}=imported,{snapshot,lease}=session;
  if(!snapshot||snapshot.appId!=='mx-h2i'||snapshot.userId!==lease.userId||snapshot.mode!=='user'
    ||snapshot.overlayPolicy?.productId!=='mx-h2i'||snapshot.overlayPolicy.identityKind!=='user'
    ||snapshot.overlayPolicy.leaseIp!==lease.leaseIp||!containsCidr(profile.network.clientSubnet,`${lease.leaseIp}/32`))throw new Error('The H2I snapshot does not match the authenticated lease');
  const plan=core.routePlanFromSnapshot(snapshot),expectedEndpoint=`${profile.config.domesticRelayHost}:${profile.config.domesticRelayPort}`;
  if(plan.internalBaseUrl!==profile.config.internalApiBaseUrl||plan.internalControlIp!==profile.network.internalAddress
    ||plan.domesticGatewayIp!==profile.network.domesticAddress||plan.dnsServer!==profile.dns.server
    ||plan.domesticRelayEndpoint!==expectedEndpoint||plan.h2iDirectEnabled
    ||typeof plan.domesticRelayPublicKey!=='string'||!/^[A-Za-z0-9+/]{43}=$/.test(plan.domesticRelayPublicKey))throw new Error('The snapshot relay or control endpoint does not match the imported deployment');
  if(JSON.stringify(snapshot.dns?.matchDomains)!==JSON.stringify(profile.dns.matchDomains))throw new Error('The snapshot split DNS scope does not match the imported deployment');
  const permitted=[profile.network.subnet,profile.network.clientSubnet,...profile.network.lanCidrs];
  if(!Array.isArray(plan.routeCidrs)||!plan.routeCidrs.length||plan.routeCidrs.some(route=>!permitted.some(scope=>containsCidr(scope,route))))throw new Error('The snapshot contains a route outside the imported deployment');
  if(!Array.isArray(plan.allowedIps)||plan.allowedIps.length!==1||plan.allowedIps[0]!==`${lease.leaseIp}/32`)throw new Error('The snapshot peer identity does not match the current lease');
  return {routePlan:plan,dnsDomains:[...snapshot.dns.matchDomains]};
}

async function dnsProof(profile) {
  const resolver=new Resolver({timeout:2500,tries:1});resolver.setServers([profile.dns.server]);
  const host=`launcher.${profile.dns.matchDomains[0]}`;
  const [direct,system]=await Promise.allSettled([resolver.resolve4(host),lookup(host,{all:true,family:4})]);
  return {directReady:direct.status==='fulfilled'&&direct.value.includes(profile.network.internalAddress),
    systemReady:system.status==='fulfilled'&&system.value.some(item=>item.address===profile.network.internalAddress)};
}

/** The host must supply its existing Launcher ownership gate and privileged executor. */
export async function applyWithLauncherEngine({imported,session,core,wireguard,context,platform=process.platform,verifyDns=dnsProof,now=Date.now}) {
  const failure=(message,id)=>Object.assign(new Error(message),{diagnosticStage:id});
  if(typeof context?.acquireOwnership!=='function'||typeof context?.userDataDir!=='string'||typeof context?.profileName!=='string')throw failure('The existing Launcher ownership gate and runtime context are required','preparation');
  if(platform==='win32'&&typeof context.windowsNetworkService?.tunnel!=='function')throw failure('The QPJoy Windows network service is required','preparation');
  for(const name of ['connectLauncherWireGuardPeer','stopLauncherWireGuardPeer','getLauncherWireGuardPeerStatus','probeLauncherWireGuardRoute'])if(typeof wireguard?.[name]!=='function')throw failure(`Launcher WireGuard export is missing: ${name}`,'preparation');
  const checked=checkedSnapshot(imported,session,core);
  let ownership;
  try{ownership=await context.acquireOwnership({profileId:imported.profileId,leaseId:session.lease.leaseId,installId:session.lease.installId});}
  catch(error){error.diagnosticStage='preparation';throw error;}
  if(typeof ownership?.release!=='function')throw failure('Launcher ownership was not acquired','preparation');
  const options={...context,routePlan:checked.routePlan,privateKey:session.wireGuard.privateKey,dnsDomains:checked.dnsDomains,
    pathPreference:'relay',allowSystemFallback:false,fallbackToAppManaged:false,action:'up'};
  delete options.acquireOwnership;
  let stopped=false;
  const stop=async()=>{if(stopped)return;const result=await wireguard.stopLauncherWireGuardPeer(options);if(result?.ok!==true)throw new Error('Launcher could not confirm network cleanup');await ownership.release();stopped=true;};
  try {
    let applied;
    try{applied=await wireguard.connectLauncherWireGuardPeer(options);}catch(error){error.diagnosticStage='tunnel';throw error;}
    if(applied?.ok!==true)throw failure('Launcher could not apply the requested tunnel','tunnel');
    const check=async()=>{
    const evidence={tunnelApplied:false,handshakeReady:false,routeReady:false,splitDnsReady:false,dnsReady:false,connected:false,checkedAt:new Date(now()).toISOString(),steps:[]};
    const record=(id,status,message,action)=>evidence.steps.push(diagnosticStep(id,status,message,action,evidence.checkedAt));
    const inspect=async(id,operation)=>{try{return await operation();}catch(error){const detail=diagnosticFailure(error,id);record(id,'failed',detail.message,detail.action);error.diagnosticStage=id;error.networkEvidence=evidence;throw error;}};
    // A real DNS query also produces traffic before reading the handshake age.
    let dns=false;try{dns=await verifyDns(imported.profile);}catch{}
    evidence.dnsReady=dns===true||dns?.directReady===true&&dns?.systemReady===true;
    record('dns',evidence.dnsReady?'passed':'failed',evidence.dnsReady?'内网 DNS 与系统解析均返回本部署的预期地址。'
      :dns?.directReady===true?'内网 DNS 查询正确，但系统解析未返回预期地址。':'未确认内网 DNS 与系统解析均返回预期地址。',
      evidence.dnsReady?'打开已授权应用继续验证业务服务。':'核对前面的隧道、路由与分域 DNS；请管理员检查 Internal DNS 服务。');
    const status=await inspect('tunnel',()=>wireguard.getLauncherWireGuardPeerStatus(options));
    evidence.tunnelApplied=status?.active===true;
    record('tunnel',evidence.tunnelApplied?'passed':'failed',evidence.tunnelApplied?'本部署 WireGuard 隧道处于活动状态。':'未确认本部署 WireGuard 隧道已启动。','检查本机网络组件和系统授权；必要时断开后重新连接。');
    const peer=status?.peers?.find(value=>value.publicKey===checked.routePlan.domesticRelayPublicKey);
    evidence.handshakeReady=evidence.tunnelApplied&&typeof status.interfaceName==='string'&&!!status.interfaceName&&Number.isFinite(peer?.latestHandshakeSeconds)&&peer.latestHandshakeSeconds>=0&&peer.latestHandshakeSeconds<=180;
    record('handshake',evidence.handshakeReady?'passed':evidence.tunnelApplied?'failed':'blocked',evidence.handshakeReady?'已确认与此部署 Domestic 的近期握手。':'未确认 180 秒内的有效握手。','核对公网服务器的隧道 UDP 端口、安全组和主机防火墙，再重新检查。');
    const route=await inspect('route',()=>wireguard.probeLauncherWireGuardRoute({targetIp:imported.profile.dns.server,expectedInterfaceName:status?.interfaceName,expectedInterfaceAddresses:[session.lease.leaseIp]}));
    evidence.routeReady=route?.ok===true;
    record('route',evidence.routeReady?'passed':'failed',evidence.routeReady?'到内网 DNS 的路由属于本部署隧道。':'到内网 DNS 的路由未通过接口与地址归属检查。','检查与其他 VPN 的网段冲突；断开本部署后重新连接，不要删除其他网络的路由。');
    if(platform==='win32') {
      evidence.splitDnsReady=await inspect('splitDns',async()=>{
        if(typeof wireguard.getLauncherWireGuardNrptStatus!=='function'||typeof wireguard.validateLauncherWindowsNrptDesiredState!=='function')throw new Error('Launcher NRPT validation exports are missing');
        const raw=await wireguard.getLauncherWireGuardNrptStatus(options);
        return !!raw&&wireguard.validateLauncherWindowsNrptDesiredState(raw,{dnsDomains:checked.dnsDomains,dnsServer:imported.profile.dns.server}).ready===true;
      });
    }
    if(platform==='darwin')evidence.splitDnsReady=await inspect('splitDns',async()=>typeof wireguard.getLauncherWireGuardSplitDnsStatus==='function'&&(await wireguard.getLauncherWireGuardSplitDnsStatus(options))?.ready===true);
    record('splitDns',evidence.splitDnsReady?'passed':['win32','darwin'].includes(platform)?'failed':'unknown',evidence.splitDnsReady?'本机分域 DNS 规则与此部署一致。':'未确认本机分域 DNS 规则符合此部署。','核对系统授权和本部署 DNS 规则；不要改写全局 DNS 来绕过分域检查。');
    evidence.connected=evidence.handshakeReady&&evidence.routeReady&&evidence.splitDnsReady&&evidence.dnsReady;
    evidence.checkedAt=new Date(now()).toISOString();for(const item of evidence.steps)item.checkedAt=evidence.checkedAt;
    return evidence;
    };
    return {stop,check,evidence:await check()};
  } catch(error) {
    try{await stop();}catch{const pending=new AggregateError([error], 'Network setup failed and cleanup could not be confirmed; inspect the existing Launcher owner before retrying');pending.recovery=stop;pending.diagnosticStage=error.diagnosticStage;pending.networkEvidence=error.networkEvidence;throw pending;}
    throw error;
  }
}
