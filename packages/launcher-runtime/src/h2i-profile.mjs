import { createHash } from 'node:crypto';
import { validateProfile } from '../../launcher-bootstrap/src/profile.mjs';
import { installNativeH2iPeerPolicy } from './h2i-peers.mjs';
import { installNativeH2iIdentityPolicy } from './h2i-identity.mjs';

export const nativeH2iPolicyVersion=1;
const productId='mx-h2i';
const marker=Symbol.for('qpjoy.launcher.nativeH2iPolicy');
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ipNumber=value=>value.split('.').reduce((result,part)=>result*256+Number(part),0);
const ipString=value=>[24,16,8,0].map(shift=>Math.floor(value/2**shift)%256).join('.');
const forbidden=message=>Object.assign(new Error(message),{statusCode:403,code:'native_h2i_access_denied'});

export function nativeH2iProfile(input) {
  const checked=validateProfile(input);
  if(!checked.valid||checked.profile.internal.runtime!=='native')throw new Error('Native H2I requires a valid native deployment profile');
  const profile=checked.profile;
  const [network,prefixText]=profile.network.clientSubnet.split('/');
  const size=2**(32-Number(prefixText)),first=ipNumber(network);
  if(size<8)throw new Error('Native H2I needs at least a /29 client subnet for the v1 lease profiles');
  const tag=createHash('sha256').update(profile.deploymentId).digest('hex').slice(0,8);
  return {profile,profileHash:digest(profile),interfaces:{domestic:`qpl-${tag}-d`,internal:`qpl-${tag}-i`},
    pool:{cidr:profile.network.clientSubnet,userLeaseStart:ipString(first+1),userLeaseEnd:ipString(first+size-4),
      feishuLeaseStart:ipString(first+size-3),feishuLeaseEnd:ipString(first+size-3),
      anonymousLeaseStart:ipString(first+size-2),anonymousLeaseEnd:ipString(first+size-2)}};
}

export function nativePeerStatus(profileInput) {
  const {profile,interfaces}=nativeH2iProfile(profileInput);
  return {status:'blocked',execution:'not-started',ready:false,code:'native_peer_adapter_unavailable',
    deploymentId:profile.deploymentId,interfaces,
    failures:['Native peer apply and handshake verification have not been connected to the H2I lease API.']};
}

/** Keep v1's product validation and record shape; replace its legacy foundation defaults explicitly. */
export function buildNativeH2iProduct({profile:input,domain,config,previous=null,now=new Date().toISOString()}) {
  const {profile,profileHash,pool}=nativeH2iProfile(input);
  if(typeof domain?.buildLauncherProductNetwork!=='function'||typeof domain?.assertLauncherProductLeaseIsolation!=='function')throw new Error('Reviewed v1 product domain exports are missing');
  const product=domain.buildLauncherProductNetwork(config,{productId,displayName:'H2I',mode:'standalone',networkScope:'owner',
    standaloneChannelProductId:productId,productIndex:0,serviceVip:profile.network.internalAddress,
    internalControlIp:profile.network.internalAddress,domesticGatewayIp:profile.network.domesticAddress,dnsServer:profile.access.dns.server,
    userCidr:pool.cidr,feishuCidr:pool.cidr,anonymousCidr:pool.cidr,...pool,
    defaultDomesticSiteId:profile.domestic.id,defaultOverseaSiteId:'native-oversea-disabled',
    updatePolicy:'launcher-managed',rateLimitProfile:'native-h2i',dnsPolicyId:`native-dns-${profile.deploymentId}`,licensePolicyId:'native-h2i',
    anonymousEnrollmentPolicy:'disabled',anonymousUiVisibility:'hidden',enabled:true,requestedBy:'native-h2i-profile'},previous,now);
  Object.assign(product,{fabricCidr:profile.network.subnet,internalControlIp:profile.network.internalAddress,
    domesticGatewayIp:profile.network.domesticAddress,dnsServer:profile.access.dns.server,serviceVip:profile.network.internalAddress,
    nativeProfileHash:profileHash,notes:['Native single-Domestic H2I. Peer application is unavailable until the native adapter is connected.']});
  domain.assertLauncherProductLeaseIsolation(product,[]);
  return product;
}

export function adaptNativeH2iSnapshot(snapshot,profileInput,{interfaces:configuredInterfaces,domesticPublicKey=null,internalPublicKey=null,profileHash:materialProfileHash}={}) {
  const {profile,profileHash,interfaces}=nativeH2iProfile(profileInput);
  if(materialProfileHash&&materialProfileHash!==profileHash)throw new Error('Native network public material belongs to another profile');
  if(snapshot?.appId!==productId||snapshot?.overlayPolicy?.productId!==productId||snapshot.mode!=='user')throw new Error('Native H2I snapshot must belong to an authenticated mx-h2i lease');
  const next=structuredClone(snapshot),topology=next.topology;
  if(!topology?.relayPlan?.homePeer||!topology.internal||!topology.product)throw new Error('Reviewed v1 topology shape changed');
  const names={...interfaces,...configuredInterfaces};
  for(const value of Object.values(names))if(typeof value!=='string'||!/^[A-Za-z0-9_=+.-]{1,15}$/.test(value))throw new Error('Native interface name is invalid');
  for(const key of [domesticPublicKey,internalPublicKey])if(key!==null&&!/^[A-Za-z0-9+/]{43}=$/.test(key))throw new Error('Native WireGuard public key is invalid');
  const base=profile.access.publicBaseUrl;
  const routes=[...new Set([`${profile.network.internalAddress}/32`,`${profile.network.domesticAddress}/32`,profile.network.clientSubnet,...profile.network.lanCidrs])];
  Object.assign(topology.product,{serviceVip:profile.network.internalAddress,internalControlIp:profile.network.internalAddress,
    domesticGatewayIp:profile.network.domesticAddress,dnsServer:profile.access.dns.server});
  topology.bootstrap={order:['deploy-domestic-public-relay','internal-joins-domestic-as-service-peer','authenticated-home-enrolls','apply-and-verify-native-peers'],
    hdiWithoutRelay:'bootstrap-proxy-only',steadyStateAccess:'domestic-wg-relay-primary'};
  topology.homePath={bootstrap:'home-to-domestic-public-enroll-proxy',afterEnroll:'home-to-domestic-wg-relay-to-internal',subscriptionFetch:'disabled',overseaTraffic:'disabled'};
  Object.assign(topology.domestic,{siteId:profile.domestic.id,gatewayIp:profile.network.domesticAddress,overlayCidrs:routes});
  topology.internal={...topology.internal,siteId:profile.internal.id,baseUrl:base,
    enrollUrl:`${base}/internal/v1/launcher-network/enrollments`,configSnapshotUrl:`${base}/internal/v1/launcher-network/snapshots`,
    mihomoSubscriptionBaseUrl:null,relayPeer:{required:true,fixedIp:profile.network.internalAddress,initiatedBy:'internal-outbound-to-domestic-public-wg',purpose:'native-internal-service'}};
  topology.oversea={siteId:null,enabled:false};topology.subscriptions={};
  topology.relayPlan={...topology.relayPlan,
    domesticRelay:{siteId:profile.domestic.id,interfaceName:names.domestic,listenPort:profile.network.endpoint.port,gatewayIp:profile.network.domesticAddress,
      publicEndpoint:`${profile.network.endpoint.host}:${profile.network.endpoint.port}`,publicKey:domesticPublicKey,configArtifact:`${names.domestic}.conf`,envArtifact:null},
    internalServicePeer:{role:'internal-service',fixedIp:profile.network.internalAddress,
      allowedIps:[`${profile.network.internalAddress}/32`,...profile.network.lanCidrs],configArtifact:`${names.internal}.conf`,
      privateKeyPlacement:'internal-only',direction:'internal-outbound-to-domestic-public-wg'},
    internalDirectPeer:{role:'internal-direct-service',enabled:false,fixedIp:profile.network.internalAddress,endpoint:null,listenPort:0,
      publicKey:internalPublicKey,allowedIps:routes,configArtifact:null,peerMutation:'unsupported',fallback:'domestic-wg-relay'},
    refreshHint:{source:'native-runtime-profile',mode:'snapshot-digest',publicEndpoint:`${profile.network.endpoint.host}:${profile.network.endpoint.port}`,
      domesticRelayPublicKeyFingerprint:domesticPublicKey?digest(domesticPublicKey):null,internalServicePublicKeyFingerprint:internalPublicKey?digest(internalPublicKey):null,
      materialDigest:null,secretUpdatedAt:null},
    routes:{internalCidrs:routes,dnsServer:profile.access.dns.server,subscriptionReachability:'disabled',externalTraffic:'system-default'}};
  next.dns={authority:'internal-coredns',matchDomains:[profile.access.dns.zone],server:profile.access.dns.server,fallback:'system'};
  next.capabilities={...next.capabilities,pac:false,systemProxy:false};
  next.nativeRuntime={policyVersion:nativeH2iPolicyVersion,peerApply:nativePeerStatus(profile),networkReady:false};
  next.signatures={algorithm:'sha256-dev-digest',issuer:`native-${profile.deploymentId}`,digest:digest({environment:next.environment,appId:next.appId,
    installId:next.installId,deviceId:next.deviceId,userId:next.userId,mode:next.mode,leaseIp:next.overlayPolicy.leaseIp,topology:next.topology,dns:next.dns,issuedAt:next.issuedAt})};
  return next;
}

/** Public connection contract for the independent native MinCave client. */
export function nativeH2iClientProfile(runtime) {
  const {profile}=nativeH2iProfile(runtime.profile);
  return {schemaVersion:1,kind:'launcher-native-h2i-client-profile',deploymentId:profile.deploymentId,
    config:{productId,bootstrapApiBaseUrl:profile.access.publicBaseUrl,internalApiBaseUrl:profile.access.publicBaseUrl,
      sdkGatewayBaseUrl:profile.access.publicBaseUrl,domesticRelayHost:profile.network.endpoint.host,domesticRelayPort:profile.network.endpoint.port,
      splitDnsDomains:profile.access.dns.zone,routePathPreference:'domestic-relay'},
    identity:{issuer:profile.access.issuer},dns:{server:profile.access.dns.server,port:53,matchDomains:[profile.access.dns.zone]},
    network:{subnet:profile.network.subnet,clientSubnet:profile.network.clientSubnet,internalAddress:profile.network.internalAddress,domesticAddress:profile.network.domesticAddress,lanCidrs:profile.network.lanCidrs},
    trust:{caFingerprint:runtime.pki?.fingerprint??null,caCertificateRequired:true,clientImporterImplemented:true,
      ...(profile.access.tls?.mode==='letsencrypt'?{publicTls:'system'}:{})},
    limitations:['Import this profile over a trusted channel; its CA pin is not a digital signature.',
      'The independent Windows client currently requires elevation for network operations.',
      'Public WireGuard, split DNS and application access still require an end-to-end site test.']};
}

export function installNativeH2iPolicy({PostgresStore,LauncherNetworkController,SdkGatewayController,MinCaveService,mincaveHelpers,domain,runtime}) {
  const {profile,profileHash}=nativeH2iProfile(runtime?.profile),prototype=PostgresStore?.prototype;
  const required=['bootstrapUserCenter','saveRecord','getRecord','upsertRecord','getLauncherProductNetwork','listLauncherProductNetworks',
    'getLauncherProductUserAccess','setLauncherProductUserAccess','getUserCenterUser','enrollLauncherNetworkLease','createLauncherNetworkSnapshot',
    'upsertLauncherProductNetwork','getMinCaveWorkspace'];
  if(!prototype||prototype[marker])throw new Error('Native H2I hooks cannot be installed twice');
  for(const name of required)if(typeof prototype[name]!=='function')throw new Error(`Native H2I store hook is missing: ${name}`);
  for(const name of ['buildLauncherProductNetwork','assertLauncherProductLeaseIsolation'])if(typeof domain?.[name]!=='function')throw new Error(`Native H2I domain export is missing: ${name}`);
  if(LauncherNetworkController)for(const name of ['requireLeaseAccess','syncDomesticPeer','syncInternalDirectPeer','onModuleInit','onModuleDestroy'])if(typeof LauncherNetworkController.prototype[name]!=='function')throw new Error(`Native H2I controller hook is missing: ${name}`);
  if(typeof runtime?.secrets?.adminUserId!=='string')throw new Error('Native H2I initial administrator is required');
  const original={};for(const name of required)original[name]=prototype[name];
  async function authorized(store,input) {
    if((input.productId??input.appId??productId)!==productId||input.identityKind==='anonymous'||!input.userId
      ||(input.leaseProfile&&input.leaseProfile!=='employee'))throw forbidden('Native H2I requires an explicitly authorized employee account');
    const [user,access]=await Promise.all([store.getUserCenterUser(input.userId),store.getLauncherProductUserAccess(productId,input.userId)]);
    if(user?.status!=='active'||access?.blocked!==false||access.productId!==productId||access.userId!==input.userId)throw forbidden('This account has no explicit native H2I membership');
    if(user.nativeDevice&&(user.nativeDevice.deploymentId!==profile.deploymentId||!(Date.parse(user.nativeDevice.accessExpiresAt)>Date.now())))throw forbidden('Device access session has expired');
  }
  prototype.bootstrapUserCenter=async function nativeH2iBootstrap() {
    const result=await original.bootstrapUserCenter.call(this);
    const previous=await this.getLauncherProductNetwork(productId);
    if(previous&&previous.nativeProfileHash!==profileHash)throw new Error('Native H2I product belongs to a different profile; explicit migration is required');
    if(!previous) {
      const product=buildNativeH2iProduct({profile,domain,config:this.config});
      domain.assertLauncherProductLeaseIsolation(product,await this.listLauncherProductNetworks());
      await this.upsertRecord('launcher-product-network',productId,product,this.config.siteId);
    }
    if(!await this.getLauncherProductUserAccess(productId,runtime.secrets.adminUserId)) {
      await this.setLauncherProductUserAccess({productId,userId:runtime.secrets.adminUserId,blocked:false,
        reason:'Explicit initial administrator membership',requestedBy:'native-h2i-bootstrap',requestId:`native-h2i-${profile.deploymentId}`});
    }
    // DNS metadata uses the v1 persisted model. Running DNS and its ACL remain separate adapters.
    const policyId=`native-dns-${profile.deploymentId}`;
    if(!await this.getRecord('dns-policy',policyId))await this.upsertRecord('dns-policy',policyId,{policyId,environment:this.config.environment,siteId:profile.internal.id,
      name:'Native H2I split DNS',version:1,enabled:true,priority:100,owners:['launcher-network'],
      whitelist:{exactDomains:[profile.access.dns.zone],suffixes:[`.${profile.access.dns.zone}`]},
      internal:{authority:'internal-coredns',serviceDns:profile.access.dns.server,h2iRequired:true},fallbackOrder:['system-dns'],
      proxyHints:{pacPriority:['direct'],allowSystemProxyFallback:false},createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()},this.config.siteId);
    await this.getMinCaveWorkspace(this.config.mincaveFeishuTenantKey||`native-${profile.deploymentId}`);
    return result;
  };
  prototype.saveRecord=async function nativeH2iSave(kind,id,data,siteId,...rest) {
    if(kind==='launcher-network-snapshot')Object.assign(data,adaptNativeH2iSnapshot(data,profile,runtime.siteNetwork??runtime.h2i));
    return original.saveRecord.call(this,kind,id,data,siteId,...rest);
  };
  prototype.enrollLauncherNetworkLease=async function nativeH2iEnroll(input) {
    await authorized(this,input);
    if(input.siteId&&input.siteId!==profile.domestic.id)throw forbidden('Native H2I enrollment cannot select another Domestic');
    return original.enrollLauncherNetworkLease.call(this,{...input,productId,appId:productId,identityKind:'user',leaseProfile:'employee',siteId:profile.domestic.id});
  };
  prototype.createLauncherNetworkSnapshot=async function nativeH2iSnapshot(input) {
    await authorized(this,{...input,productId:input.appId??productId});
    return original.createLauncherNetworkSnapshot.call(this,{...input,appId:productId});
  };
  prototype.upsertLauncherProductNetwork=async function nativeH2iProductManaged() {throw new Error('Native H2I networks are managed by the deployment profile; use an explicit migration');};
  prototype.getMinCaveWorkspace=async function nativeWorkspace(tenantKey) {
    const existing=await this.getRecord('mincave-workspace',tenantKey);
    if(existing)return existing;
    return this.upsertRecord('mincave-workspace',tenantKey,{revision:0,applications:[],policies:[]},this.config.siteId);
  };
  if(typeof prototype.updateMinCaveWorkspace==='function') {
    const update=prototype.updateMinCaveWorkspace;
    prototype.updateMinCaveWorkspace=async function nativeWorkspaceUpdate(input){await this.getMinCaveWorkspace(input.tenantKey);return update.call(this,input);};
  }
  if(LauncherNetworkController) {
    installNativeH2iPeerPolicy({LauncherNetworkController,domain,runtime,authorize:authorized});
  }
  const identity=installNativeH2iIdentityPolicy({SdkGatewayController,MinCaveService,runtime,helpers:mincaveHelpers});
  Object.defineProperty(prototype,marker,{value:nativeH2iPolicyVersion});
  return {policyVersion:nativeH2iPolicyVersion,productId,profileHash,identity,peerApply:nativePeerStatus(profile),clientProfile:nativeH2iClientProfile(runtime)};
}
