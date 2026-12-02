import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir,writeFile,open,readFile,lstat,realpath } from 'node:fs/promises';
import { join,dirname,resolve } from 'node:path';
import { isIP } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { validateProfile } from '../../launcher-bootstrap/src/profile.mjs';
import { buildSshInvocation } from '../../launcher-bootstrap/src/preflight.mjs';
import { renderDnsConfig } from '../../launcher-bootstrap/src/dns-config.mjs';
import { command,atomicJson } from './io.mjs';
import { dnsHealth } from './dns-health.mjs';
import { healthWindowsOpenVpn } from './windows-openvpn.mjs';

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ip=value=>value.split('.').reduce((a,b)=>a*256+Number(b),0);
const objectKeys=(value,allowed)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(key=>allowed.includes(key));
export function validateDesiredPeers(input,profileInput,now=Date.now()) {
  const checked=validateProfile(profileInput);if(!checked.valid)throw new Error('Invalid deployment profile');
  const profile=checked.profile;
  if(!objectKeys(input,['schemaVersion','deploymentId','profileHash','generation','generatedAt','expiresAt','status','peers'])
    ||input.schemaVersion!==1||input.deploymentId!==profile.deploymentId||input.profileHash!==digest(profile)||input.status!=='ready'
    ||!Array.isArray(input.peers)||input.peers.length>4096||input.generation!==digest(input.peers))throw new Error('Invalid desired peer snapshot');
  const generated=Date.parse(input.generatedAt),expires=Date.parse(input.expiresAt);
  if(!Number.isFinite(generated)||!Number.isFinite(expires)||generated>now+1000||expires<=now||expires-generated>15000||expires<=generated)throw new Error('Expired desired peer snapshot');
  const [base,prefix]=profile.network.clientSubnet.split('/'),start=ip(base),end=start+2**(32-Number(prefix))-1;
  const keys=new Set(),addresses=new Set(),leases=new Set();
  for(const peer of input.peers){
    const address=typeof peer.address==='string'?peer.address.replace(/\/32$/,''):'';
    if(!objectKeys(peer,['publicKey','address','userId','leaseId'])||!/^\d+\.\d+\.\d+\.\d+\/32$/.test(peer.address??'')||isIP(address)!==4||ip(address)<=start||ip(address)>=end
      ||typeof peer.publicKey!=='string'||!/^[A-Za-z0-9+/]{43}=$/.test(peer.publicKey)||Buffer.from(peer.publicKey,'base64').toString('base64')!==peer.publicKey
      ||Buffer.from(peer.publicKey,'base64').every(n=>n===0)||!['userId','leaseId'].every(key=>typeof peer[key]==='string'&&/^[A-Za-z0-9_.-]{1,128}$/.test(peer[key]))
      ||keys.has(peer.publicKey)||addresses.has(peer.address)||leases.has(peer.leaseId))throw new Error('Invalid or duplicate desired peer');
    keys.add(peer.publicKey);addresses.add(peer.address);leases.add(peer.leaseId);
  }
  return input;
}
export function emptyDesiredPeers(profileInput) {
  const profile=validateProfile(profileInput).profile,now=Date.now();
  return {schemaVersion:1,deploymentId:profile.deploymentId,profileHash:digest(profile),generation:digest([]),generatedAt:new Date(now).toISOString(),expiresAt:new Date(now+15000).toISOString(),status:'ready',peers:[]};
}
export function dnsForPeers(profile,desired,serial) {
  validateDesiredPeers(desired,profile);
  const groups=new Map();
  for(const peer of desired.peers){const addresses=groups.get(peer.userId)??[];addresses.push(peer.address.slice(0,-3));groups.set(peer.userId,addresses);}
  return renderDnsConfig(profile,{serial,records:[{name:`launcher.${profile.access.dns.zone}`,type:'A',value:profile.network.internalAddress,ttlSeconds:60,source:'internal-service'}],
    views:[...groups].map(([userId,clientAddresses])=>({id:`user-${digest(userId).slice(0,24)}`,clientAddresses,records:[]}))});
}

/** A dedicated, forced-command SSH identity can only update this deployment's peers. */
export async function applyDomesticPeers(config,desired,{signal,run=command}={}) {
  signal?.throwIfAborted();
  validateDesiredPeers(desired,config.profile);
  const profile=structuredClone(config.profile);
  const systemSsh=join(process.env.SystemRoot||'C:\\Windows','System32','OpenSSH','ssh.exe');
  if(profile.internal.os==='windows'&&(typeof config.siteNetwork.sshPath!=='string'||resolve(config.siteNetwork.sshPath).toLowerCase()!==resolve(systemSsh).toLowerCase()))throw new Error('Unattended peers require the system OpenSSH client');
  profile.domestic.ssh.identityFile=config.siteNetwork.controlKeyFile;
  profile.domestic.ssh.knownHostsFile=config.siteNetwork.knownHostsFile;
  const invocation=buildSshInvocation(profile,{sshPath:config.siteNetwork.sshPath});
  // The authorized_keys forced command ignores this command name. No shell
  // program or private key is transmitted; stdin is a strictly validated DTO.
  const args=['-o','IdentityAgent=none','-o','GlobalKnownHostsFile=none','-o','CertificateFile=none',...invocation.args.slice(0,-2),'qpjoy-peer-sync'];
  const result=await run(invocation.command,args,{input:JSON.stringify(desired),timeout:10000,signal});
  signal?.throwIfAborted();validateDesiredPeers(desired,config.profile);
  if(result.code!==0||result.aborted||result.expired)throw new Error('Domestic peer application could not be verified');
  let receipt;try{receipt=JSON.parse(result.stdout);}catch{throw new Error('Domestic peer receipt is invalid');}
  if(receipt.schemaVersion!==1||receipt.status!=='applied'||receipt.generation!==desired.generation||receipt.deploymentId!==config.profile.deploymentId)throw new Error('Domestic peer receipt does not match');
  return receipt;
}

/** Core remains available when the WAN fails; peer evidence becomes failed and DNS stops. */
export async function startNetworkRuntime(config,{signal,terminateChild,dependencies={}}={}) {
  if(typeof terminateChild!=='function')throw new Error('DNS process termination handler is required');
  const checked=validateProfile(config.profile);if(!checked.valid)throw new Error('Invalid network runtime profile');
  const io={spawn,open,readFile,mkdir,writeFile,atomicJson,applyDomesticPeers,dnsHealth,healthWindowsOpenVpn,delay,lstat,realpath,...dependencies};
  const controller=new AbortController(),directory=join(config.profile.internal.dataDir,'network');
  let dns=null,lastGeneration=null,stoppingDns=null,closing,serial=Math.floor(Date.now()/1000),expiryTimer,expiryCleanup=Promise.resolve();
  const abort=()=>{controller.abort();clearTimeout(expiryTimer);};signal?.addEventListener('abort',abort,{once:true});
  if(signal?.aborted)controller.abort();
  async function regular(path,type,optional=false){
    let info;try{info=await io.lstat(path);}catch(error){if(optional&&error.code==='ENOENT')return false;throw error;}
    const actual=await io.realpath(path),expected=resolve(path),same=process.platform==='win32'?actual.toLowerCase()===expected.toLowerCase():actual===expected;
    if(info.isSymbolicLink()||!(type==='directory'?info.isDirectory():info.isFile())||!same)throw new Error('Network runtime output path was redirected');return true;
  }
  async function outputDirectory(directory){let parent=directory;while(!await regular(parent,'directory',true)){const next=dirname(parent);if(next===parent)throw new Error('Invalid output directory');parent=next;}await io.mkdir(directory,{recursive:true,mode:0o700});await regular(directory,'directory');}
  async function stopDns(){
    if(stoppingDns)return stoppingDns;if(!dns)return;
    const current=dns;lastGeneration=null;
    stoppingDns=(async()=>{
      let error=false,terminated=false;
      try{if(!current.error||current.child.pid)await terminateChild(current.child);terminated=true;}catch{error=true;}
      try{if(!current.logClosed){await current.log.close();current.logClosed=true;}}catch{error=true;}
      if(terminated&&current.logClosed&&dns===current)dns=null;
      if(error)throw new Error('DNS cleanup did not complete');
    })();
    try{return await stoppingDns;}finally{stoppingDns=null;}
  }
  function enforceExpiry(desired){
    clearTimeout(expiryTimer);
    expiryTimer=setTimeout(()=>{expiryCleanup=stopDns();expiryCleanup.catch(()=>{});},Math.max(0,Date.parse(desired.expiresAt)-Date.now()));
  }
  async function applyDns(desired,iterationSignal){
    iterationSignal.throwIfAborted();validateDesiredPeers(desired,config.profile);
    if(lastGeneration===desired.generation&&dns?.child.exitCode===null&&dns?.child.signalCode===null)return;
    await stopDns();const rendered=dnsForPeers(config.profile,desired,++serial);
    for(const artifact of rendered.artifacts){await outputDirectory(dirname(artifact.path));await regular(artifact.path,'file',true);await io.writeFile(artifact.path,artifact.content,{mode:0o600});}
    iterationSignal.throwIfAborted();
    const logFile=join(config.profile.internal.dataDir,'dns.log');await regular(logFile,'file',true);
    const log=await io.open(logFile,'a',0o600);
    if(iterationSignal.aborted){await log.close();iterationSignal.throwIfAborted();}
    let child;try{child=io.spawn(config.siteNetwork.dnsExecutable,rendered.invocation.args,{cwd:rendered.invocation.cwd,shell:false,windowsHide:true,stdio:['ignore',log.fd,log.fd]});}
    catch(error){await log.close();throw error;}
    const item={child,log,error:null};dns=item;child.once('error',error=>{item.error=error;});
    await io.delay(300,undefined,{signal:iterationSignal});
    if(item.error||child.exitCode!==null||child.signalCode!==null)throw new Error('DNS failed to start');
    lastGeneration=desired.generation;
  }
  const loop=(async()=>{
    while(!controller.signal.aborted){
      let desired,iterationTimer;
      try{
        desired=validateDesiredPeers(JSON.parse(await io.readFile(join(directory,'desired-peers.json'),'utf8')),config.profile);
        const iterationExpiry=new AbortController();iterationTimer=setTimeout(()=>iterationExpiry.abort(),Math.max(1,Date.parse(desired.expiresAt)-Date.now()));
        const iterationSignal=AbortSignal.any([controller.signal,iterationExpiry.signal]);
        const expiredCleanup=expiryCleanup;expiryCleanup=Promise.resolve();await expiredCleanup;
        await io.applyDomesticPeers(config,desired,{signal:iterationSignal});
        validateDesiredPeers(desired,config.profile);iterationSignal.throwIfAborted();
        enforceExpiry(desired);
        if(config.profile.network.site?.driver==='openvpn'){
          const site=await io.healthWindowsOpenVpn(config.profile,config.siteNetwork.openvpn,{signal:iterationSignal});
          if(!site.healthy||!site.connected)throw new Error('OpenVPN site link is not connected');
        }
        await applyDns(desired,iterationSignal);
        await io.dnsHealth(config.profile,iterationSignal);
        validateDesiredPeers(desired,config.profile);iterationSignal.throwIfAborted();
        await io.atomicJson(join(directory,'applied-peers.json'),{schemaVersion:1,deploymentId:config.profile.deploymentId,generation:desired.generation,status:'applied',checkedAt:new Date().toISOString()});
      }catch{
        clearTimeout(expiryTimer);let cleanupFailed=false;
        try{await stopDns();}catch{cleanupFailed=true;}
        if(controller.signal.aborted)break;
        // If Core's desired state is invalid or stale, revoke all managed users.
        // The Domestic watchdog independently expires access if SSH is unavailable.
        try{await io.applyDomesticPeers(config,emptyDesiredPeers(config.profile),{signal:controller.signal});}catch{}
        await io.atomicJson(join(directory,'applied-peers.json'),{schemaVersion:1,deploymentId:config.profile.deploymentId,generation:desired?.generation??null,status:'failed',checkedAt:new Date().toISOString(),failures:['网络或 DNS 应用未通过；已尝试停止 DNS 与撤销 peer，未确认的远端状态依赖到期保护。']});
        if(cleanupFailed)throw new Error('DNS process could not be stopped');
      }finally{clearTimeout(iterationTimer);}
      try{await io.delay(4000,undefined,{signal:controller.signal});}catch{break;}
    }
  })();
  // A disk error must not leave DNS serving a stale user view.
  const cleanup=async()=>{
    clearTimeout(expiryTimer);signal?.removeEventListener('abort',abort);let failed=false;
    try{await stopDns();}catch{failed=true;}
    const revokeController=new AbortController(),revokeTimer=setTimeout(()=>revokeController.abort(),5000);
    try{await io.applyDomesticPeers(config,emptyDesiredPeers(config.profile),{signal:revokeController.signal});}catch{/* Remote watchdog expires remaining user peers. */}finally{clearTimeout(revokeTimer);}
    if(failed)throw new Error('DNS cleanup did not complete');
  };
  const closed=loop.finally(cleanup);closed.catch(()=>{});
  return {closed,stop(){return closing??=(async()=>{abort();try{await closed;}catch{await cleanup();throw new Error('Network runtime stopped after a failure');}})();}};
}
