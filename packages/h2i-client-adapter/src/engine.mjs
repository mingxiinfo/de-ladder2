import { Resolver,lookup } from 'node:dns/promises';
import { containsCidr } from './profile.mjs';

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
  const [direct,system]=await Promise.all([resolver.resolve4(host),lookup(host,{all:true,family:4})]);
  return direct.includes(profile.network.internalAddress)&&system.some(item=>item.address===profile.network.internalAddress);
}

/** The host must supply its existing Launcher ownership gate and privileged executor. */
export async function applyWithLauncherEngine({imported,session,core,wireguard,context,platform=process.platform,verifyDns=dnsProof}) {
  if(typeof context?.acquireOwnership!=='function'||typeof context?.userDataDir!=='string'||typeof context?.profileName!=='string')throw new Error('The existing Launcher ownership gate and runtime context are required');
  if(platform==='win32'&&typeof context.windowsNetworkService?.tunnel!=='function')throw new Error('The QPJoy Windows network service is required');
  for(const name of ['connectLauncherWireGuardPeer','stopLauncherWireGuardPeer','getLauncherWireGuardPeerStatus','probeLauncherWireGuardRoute'])if(typeof wireguard?.[name]!=='function')throw new Error(`Launcher WireGuard export is missing: ${name}`);
  const checked=checkedSnapshot(imported,session,core);
  const ownership=await context.acquireOwnership({profileId:imported.profileId,leaseId:session.lease.leaseId,installId:session.lease.installId});
  if(typeof ownership?.release!=='function')throw new Error('Launcher ownership was not acquired');
  const options={...context,routePlan:checked.routePlan,privateKey:session.wireGuard.privateKey,dnsDomains:checked.dnsDomains,
    pathPreference:'relay',allowSystemFallback:false,fallbackToAppManaged:false,action:'up'};
  delete options.acquireOwnership;
  let stopped=false;
  const stop=async()=>{if(stopped)return;const result=await wireguard.stopLauncherWireGuardPeer(options);if(result?.ok!==true)throw new Error('Launcher could not confirm network cleanup');await ownership.release();stopped=true;};
  try {
    const applied=await wireguard.connectLauncherWireGuardPeer(options);
    if(applied?.ok!==true)throw new Error('Launcher could not apply the requested tunnel');
    const check=async()=>{
    // A real DNS query also produces traffic before reading the handshake age.
    let dnsReady=false;try{dnsReady=await verifyDns(imported.profile);}catch{}
    const status=await wireguard.getLauncherWireGuardPeerStatus(options);
    const peer=status?.peers?.find(value=>value.publicKey===checked.routePlan.domesticRelayPublicKey);
    const handshakeReady=status?.active===true&&typeof status.interfaceName==='string'&&!!status.interfaceName&&Number.isFinite(peer?.latestHandshakeSeconds)&&peer.latestHandshakeSeconds>=0&&peer.latestHandshakeSeconds<=180;
    const route=await wireguard.probeLauncherWireGuardRoute({targetIp:imported.profile.dns.server,expectedInterfaceName:status?.interfaceName,expectedInterfaceAddresses:[session.lease.leaseIp]});
    let splitDnsReady=platform!=='win32'&&platform!=='darwin';
    if(platform==='win32') {
      if(typeof wireguard.getLauncherWireGuardNrptStatus!=='function'||typeof wireguard.validateLauncherWindowsNrptDesiredState!=='function')throw new Error('Launcher NRPT validation exports are missing');
      const raw=await wireguard.getLauncherWireGuardNrptStatus(options);
      splitDnsReady=!!raw&&wireguard.validateLauncherWindowsNrptDesiredState(raw,{dnsDomains:checked.dnsDomains,dnsServer:imported.profile.dns.server}).ready===true;
    }
    if(platform==='darwin')splitDnsReady=typeof wireguard.getLauncherWireGuardSplitDnsStatus==='function'&&(await wireguard.getLauncherWireGuardSplitDnsStatus(options))?.ready===true;
    return {tunnelApplied:status?.active===true,handshakeReady,routeReady:route?.ok===true,splitDnsReady,dnsReady,
      connected:handshakeReady&&route?.ok===true&&splitDnsReady&&dnsReady,checkedAt:new Date().toISOString()};
    };
    return {stop,check,evidence:await check()};
  } catch(error) {
    try{await stop();}catch{const pending=new AggregateError([error], 'Network setup failed and cleanup could not be confirmed; inspect the existing Launcher owner before retrying');pending.recovery=stop;throw pending;}
    throw error;
  }
}
