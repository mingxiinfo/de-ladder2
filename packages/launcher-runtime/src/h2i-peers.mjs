import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { validateProfile } from '../../launcher-bootstrap/src/profile.mjs';
import { atomicJson, privateDirectory } from './io.mjs';
import { preserveMethodMetadata } from './method-metadata.mjs';

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const jobs=new WeakMap();
const samePath=(left,right)=>process.platform==='win32'?left.toLowerCase()===right.toLowerCase():left===right;
const number=value=>value.split('.').reduce((result,part)=>result*256+Number(part),0);
function addressInSubnet(address,cidr) {
  if(typeof address!=='string'||!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address)||address.split('.').some(part=>Number(part)>255||String(Number(part))!==part))return false;
  const [base,prefix]=cidr.split('/'),size=2**(32-Number(prefix)),start=number(base),value=number(address);
  return value>start&&value<start+size-1;
}
function checkedProfile(input) {
  const checked=validateProfile(input);
  if(!checked.valid||checked.profile.internal.runtime!=='native')throw new Error('Native peer reconciliation requires a native profile');
  return checked.profile;
}
async function directoryFor(runtime,io) {
  const dataDir=resolve(runtime.profile.internal.dataDir),directory=join(dataDir,'network');
  if(!samePath(await realpath(dataDir),dataDir))throw new Error('Native runtime directory is redirected');
  const owner=JSON.parse(await readFile(join(dataDir,'runtime-owner.json'),'utf8'));
  if(owner.deploymentId!==runtime.profile.deploymentId)throw new Error('Native network state owner does not match the deployment');
  try{
    if(!samePath(await realpath(directory),directory))throw new Error('Native network state directory is redirected');
    return directory;
  }
  catch(error){if(error.code!=='ENOENT')throw error;}
  await io.privateDirectory(directory);
  if(!samePath(await realpath(directory),directory))throw new Error('Native network state directory is redirected');
  return directory;
}

/** Only persisted v1 authorization and live leases may become desired WireGuard peers. */
export async function reconcileH2iPeers(store,runtime,{domain,now=()=>new Date(),io={privateDirectory,atomicJson}}={}) {
  if(jobs.has(store))return jobs.get(store);
  const execution=(async()=>{
    const profile=checkedProfile(runtime.profile);
    const model=domain??await import(pathToFileURL(join(runtime.coreDir,'dist','src','store','domain.js')).href);
    if(typeof model.launcherNetworkLeaseIsActive!=='function')throw new Error('Reviewed v1 lease validity helper is missing');
    const time=now(),users=new Map(),peers=[];
    for(const lease of await store.listLauncherNetworkLeases('mx-h2i')) {
      if(lease.productId!=='mx-h2i'||lease.identityKind!=='user'||(lease.leaseProfile&&lease.leaseProfile!=='employee')
        ||!model.launcherNetworkLeaseIsActive(lease,time)||lease.domesticSiteId!==profile.domestic.id
        ||typeof lease.userId!=='string'||!lease.userId||typeof lease.leaseId!=='string'||!lease.leaseId
        ||typeof lease.publicKey!=='string'||!/^[A-Za-z0-9+/]{43}=$/.test(lease.publicKey)||!addressInSubnet(lease.leaseIp,profile.network.clientSubnet))continue;
      if(!users.has(lease.userId))users.set(lease.userId,Promise.all([store.getUserCenterUser(lease.userId),store.getLauncherProductUserAccess('mx-h2i',lease.userId)]));
      const [user,access]=await users.get(lease.userId);
      if(user?.status!=='active'||user.appAccess?.deniedAppIds?.includes('mx-h2i')||access?.blocked!==false
        ||access.productId!=='mx-h2i'||access.userId!==lease.userId)continue;
      if(user.nativeDevice&&(user.nativeDevice.deploymentId!==profile.deploymentId||!(Date.parse(user.nativeDevice.accessExpiresAt)>time.getTime())))continue;
      peers.push({publicKey:lease.publicKey,address:`${lease.leaseIp}/32`,userId:lease.userId,leaseId:lease.leaseId});
    }
    peers.sort((left,right)=>left.leaseId.localeCompare(right.leaseId)||left.publicKey.localeCompare(right.publicKey)||left.address.localeCompare(right.address));
    const unique=new Set();for(const peer of peers){if(unique.has(peer.leaseId))throw new Error('Duplicate persisted H2I lease identity');unique.add(peer.leaseId);}
    const desired={schemaVersion:1,deploymentId:profile.deploymentId,profileHash:hash(profile),generation:hash(peers),
      generatedAt:time.toISOString(),expiresAt:new Date(time.getTime()+15000).toISOString(),status:'ready',peers};
    const directory=await directoryFor(runtime,io);
    await io.atomicJson(join(directory,'desired-peers.json'),desired);
    return desired;
  })();
  jobs.set(store,execution);
  try{return await execution;}finally{if(jobs.get(store)===execution)jobs.delete(store);}
}

export async function readAppliedH2iPeers(runtime,desired,{now=Date.now,read=readFile}={}) {
  const blocked=(code,failures=[])=>({status:'blocked',execution:'not-started',ready:false,code,generation:desired.generation,failures});
  if(desired.deploymentId!==runtime.profile.deploymentId||Date.parse(desired.expiresAt)<=now())return blocked('native_desired_peers_expired');
  let applied;
  try{applied=JSON.parse(await read(join(runtime.profile.internal.dataDir,'network','applied-peers.json'),'utf8'));}
  catch(error){if(error.code==='ENOENT')return blocked('native_peer_apply_pending');return blocked('native_peer_evidence_invalid');}
  if(applied.schemaVersion!==1||applied.deploymentId!==desired.deploymentId||applied.generation!==desired.generation)return blocked('native_peer_generation_pending');
  const checkedAt=Date.parse(applied.checkedAt??applied.appliedAt);
  if(!Number.isFinite(checkedAt)||checkedAt>now()+1000||checkedAt<now()-15000)return blocked('native_peer_evidence_expired');
  if(applied.status!=='applied')return blocked('native_peer_apply_failed',Array.isArray(applied.failures)?applied.failures.filter(value=>typeof value==='string').map(value=>value.slice(0,300)).slice(0,10):[]);
  return {status:'passed',execution:'executed',ready:true,generation:desired.generation,checkedAt:new Date(checkedAt).toISOString()};
}

export function installNativeH2iPeerPolicy({LauncherNetworkController,domain,runtime,authorize}) {
  const prototype=LauncherNetworkController?.prototype;
  const originalSync=prototype?.syncDomesticPeer,originalDirect=prototype?.syncInternalDirectPeer;
  for(const name of ['requireLeaseAccess','syncDomesticPeer','syncInternalDirectPeer','onModuleInit','onModuleDestroy'])if(typeof prototype?.[name]!=='function')throw new Error(`Native peer controller hook is missing: ${name}`);
  const stop=prototype.onModuleDestroy,scheduled=Symbol('nativeH2iReconcile');
  prototype.onModuleInit=async function nativePeerReconciliationStart() {
    await reconcileH2iPeers(this.store,runtime,{domain});
    this[scheduled]=setInterval(()=>{void reconcileH2iPeers(this.store,runtime,{domain}).catch(()=>process.stderr.write('{"event":"native.h2i.peer_reconcile_failed"}\n'));},5000);
    this[scheduled].unref?.();
  };
  prototype.onModuleDestroy=function nativePeerReconciliationStop(){clearInterval(this[scheduled]);return stop.call(this);};
  prototype.syncDomesticPeer=async function nativeDomesticPeerSync(leaseId,authorization,capability,_peerCapability,opsToken) {
    const lease=await this.requireLeaseAccess(leaseId,authorization,capability,opsToken);
    await authorize(this.store,{productId:lease.productId,userId:lease.userId,identityKind:lease.identityKind,leaseProfile:lease.leaseProfile});
    const desired=await reconcileH2iPeers(this.store,runtime,{domain});
    if(!desired.peers.some(peer=>peer.leaseId===lease.leaseId))throw Object.assign(new Error('Native lease is not eligible for peer application'),{statusCode:403});
    let status=await readAppliedH2iPeers(runtime,desired);
    const deadline=Date.now()+12000;
    while(!status.ready&&Date.now()<deadline&&['native_peer_apply_pending','native_peer_generation_pending'].includes(status.code)) {
      await delay(250);status=await readAppliedH2iPeers(runtime,desired);
    }
    // Revocation while waiting must not turn an old applied generation into success.
    await authorize(this.store,{productId:lease.productId,userId:lease.userId,identityKind:lease.identityKind,leaseProfile:lease.leaseProfile});
    const current=await reconcileH2iPeers(this.store,runtime,{domain});
    if(current.generation!==desired.generation||!current.peers.some(peer=>peer.leaseId===lease.leaseId))status={status:'blocked',execution:'not-started',ready:false,code:'native_peer_generation_changed',generation:current.generation};
    return {lease:{leaseId:lease.leaseId,userId:lease.userId,leaseIp:lease.leaseIp,publicKey:lease.publicKey,status:lease.status},domesticPeerSync:status};
  };
  prototype.syncInternalDirectPeer=async function nativeDirectPeerUnsupported(leaseId,authorization,capability,_peerCapability,opsToken) {
    const lease=await this.requireLeaseAccess(leaseId,authorization,capability,opsToken);
    await authorize(this.store,{productId:lease.productId,userId:lease.userId,identityKind:lease.identityKind,leaseProfile:lease.leaseProfile});
    return {internalDirectPeerSync:{status:'blocked',execution:'not-started',ready:false,code:'native_direct_peer_unsupported',failures:['This deployment uses the Domestic relay path.']}};
  };
  preserveMethodMetadata(originalSync,prototype.syncDomesticPeer);
  preserveMethodMetadata(originalDirect,prototype.syncInternalDirectPeer);
}
