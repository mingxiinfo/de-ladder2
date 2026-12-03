import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ownedRuntimeConfig } from './supervisor.mjs';
import { ServiceGateway } from './service-gateway.mjs';
import { validateDesiredPeers } from './network-runtime.mjs';
import { serviceDirectory,readServiceJson,writeServiceJson } from './service-state.mjs';
import { validateServiceRules,serviceGeneration } from './service-rules.mjs';

const runtime=await ownedRuntimeConfig(process.env.MX_NATIVE_RUNTIME_CONFIG),directory=await serviceDirectory(runtime),controller=new AbortController();
const publicApplyErrors=new Set(['SERVICE_BIND_EADDRINUSE','SERVICE_BIND_EACCES','SERVICE_BIND_EADDRNOTAVAIL','GATEWAY_LISTENER_FAILED','GATEWAY_ROLLBACK_FAILED']);
let peers=new Set(),peerExpires=0,events=[],activeGeneration=null,attemptedGeneration=null,requestId=null,phase='ready',failure=null;
const tls={key:await readFile(runtime.pki.keyFile),cert:await readFile(runtime.pki.certFile),ca:await readFile(runtime.pki.caFile)};
const gateway=new ServiceGateway(runtime.profile,tls,{peers:()=>Date.now()<peerExpires?peers:new Set(),onEvent:event=>{events.push(event);events=events.slice(-50);}});
for(const name of ['SIGINT','SIGTERM'])process.once(name,()=>controller.abort());
try{
 while(!controller.signal.aborted){
  try{
   const desired=validateDesiredPeers(await readServiceJson(join(runtime.profile.internal.dataDir,'network','desired-peers.json')),runtime.profile);
   const applied=await readServiceJson(join(runtime.profile.internal.dataDir,'network','applied-peers.json'));
   const checkedAt=Date.parse(applied.checkedAt),age=Date.now()-checkedAt;
   if(applied.schemaVersion!==1||applied.deploymentId!==runtime.profile.deploymentId||applied.status!=='applied'||applied.generation!==desired.generation||!Number.isFinite(checkedAt)||age>15000||age< -1000)throw new Error('Peer state not fresh');
   peers=new Set(desired.peers.map(peer=>peer.address.slice(0,-3)));peerExpires=Date.parse(desired.expiresAt);
  }catch{peers=new Set();peerExpires=0;}
  try{
   const desired=await readServiceJson(join(directory,'gateway-desired.json'),{optional:true});
   if(desired){
    const rules=validateServiceRules(runtime.profile,desired.services),generation=serviceGeneration(rules);
    if(desired.schemaVersion!==1||desired.deploymentId!==runtime.profile.deploymentId||desired.generation!==generation||typeof desired.requestId!=='string')throw new Error('Invalid gateway intent');
    const attempt=generation+':'+desired.requestId;
    if(attempt!==attemptedGeneration){
     attemptedGeneration=attempt;requestId=desired.requestId;phase='applying';failure=null;
     try{await gateway.apply(rules);activeGeneration=generation;phase='ready';}catch(error){phase='failed';failure={code:publicApplyErrors.has(error.code)?error.code:'GATEWAY_APPLY_FAILED',message:publicApplyErrors.has(error.code)?error.message:'网关配置未能应用。'};}
    }
   }
  }catch{phase='failed';failure={code:'GATEWAY_STATE_INVALID',message:'网关配置无法读取或校验。'};await gateway.apply([]);activeGeneration=serviceGeneration([]);}
  await writeServiceJson(join(directory,'gateway-status.json'),{schemaVersion:1,deploymentId:runtime.profile.deploymentId,pid:process.pid,phase,generation:activeGeneration,attemptedGeneration,
   requestId,checkedAt:new Date().toISOString(),...gateway.status(),error:failure,events});
  try{await delay(500,undefined,{signal:controller.signal});}catch{break;}
 }
}finally{await gateway.close();await writeServiceJson(join(directory,'gateway-status.json'),{schemaVersion:1,deploymentId:runtime.profile.deploymentId,pid:process.pid,phase:'stopped',generation:null,checkedAt:new Date().toISOString(),listeners:[]});}
