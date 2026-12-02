import { mkdir, readFile, lstat, realpath, open, rename, unlink } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { validateServiceRules, serviceGeneration } from './service-rules.mjs';

const same = (a,b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
export const serviceError = (code,message,status=409) => Object.assign(new Error(message),{code,status});
export async function serviceDirectory(runtime) {
  const root=resolve(runtime.profile.internal.dataDir),owner=JSON.parse(await readFile(join(root,'runtime-owner.json'),'utf8'));
  if(!same(await realpath(root),root)||owner.schemaVersion!==1||owner.deploymentId!==runtime.profile.deploymentId)throw serviceError('SERVICE_OWNER','服务数据目录归属无效。');
  const directory=join(root,'services');await mkdir(directory,{recursive:true,mode:0o700});
  const info=await lstat(directory);if(!info.isDirectory()||info.isSymbolicLink()||!same(await realpath(directory),directory))throw serviceError('SERVICE_PATH','服务配置目录被重定向。');
  return directory;
}
export async function readServiceJson(file,{optional=false}={}) {
  let info;try{info=await lstat(file);}catch(error){if(optional&&error.code==='ENOENT')return null;throw error;}
  if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||info.size>2*1024*1024||!same(await realpath(file),resolve(file)))throw serviceError('SERVICE_PATH','服务状态文件不安全或过大。');
  const handle=await open(file,'r');
  try{const after=await handle.stat();if(after.ino!==info.ino||after.dev!==info.dev||after.nlink!==1||after.size>2*1024*1024)throw serviceError('SERVICE_PATH','服务状态文件已变化。');return JSON.parse(await handle.readFile('utf8'));}finally{await handle.close();}
}
export async function writeServiceJson(file,value) {
  const bytes=JSON.stringify(value,null,2)+'\n';if(Buffer.byteLength(bytes)>2*1024*1024)throw serviceError('SERVICE_LIMIT','服务状态超过容量限制。');
  await readServiceJson(file,{optional:true});
  const parent=dirname(file);if(!same(await realpath(parent),resolve(parent)))throw serviceError('SERVICE_PATH','服务状态目录被重定向。');
  const temporary=join(parent,`.service-${randomUUID()}.tmp`),handle=await open(temporary,'wx',0o600);
  try{await handle.writeFile(bytes);await handle.sync();}finally{await handle.close();}
  try{await rename(temporary,file);}finally{await unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error;});}
}
export function validateServicesState(runtime,state) {
  if(state?.schemaVersion!==1||state.deploymentId!==runtime.profile.deploymentId||!Number.isSafeInteger(state.revision)||state.revision<0
    ||!Number.isSafeInteger(state.appliedRevision)||state.appliedRevision<0||state.appliedRevision>state.revision||!Array.isArray(state.tasks)||state.tasks.length>20)throw serviceError('SERVICE_STATE','服务配置状态无效。');
  const services=validateServiceRules(runtime.profile,state.services),appliedServices=validateServiceRules(runtime.profile,state.appliedServices);
  if(JSON.stringify(services)!==JSON.stringify(state.services)||JSON.stringify(appliedServices)!==JSON.stringify(state.appliedServices))throw serviceError('SERVICE_STATE','服务配置不是有效的规范化版本。');
  return state;
}
export const emptyServicesState=runtime=>({schemaVersion:1,deploymentId:runtime.profile.deploymentId,revision:0,appliedRevision:0,services:[],appliedServices:[],tasks:[],generation:serviceGeneration([])});
