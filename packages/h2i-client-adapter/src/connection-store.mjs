import {createHash,randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,open,realpath,rename,unlink} from 'node:fs/promises';
import {isAbsolute,join,resolve} from 'node:path';
import {importClientProfile} from './profile.mjs';

export const connectionLimit=10;
const maxBytes=2*1024*1024;
const digest=value=>createHash('sha256').update(value).digest('hex');
const same=(a,b)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;
const validId=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const validName=value=>typeof value==='string'&&value.trim()&&value.length<=80&&!/[\x00-\x1f\x7f]/.test(value);
export const connectionId=imported=>digest(JSON.stringify([imported.profile.deploymentId,imported.profile.config.bootstrapApiBaseUrl]));

/** Public connection profiles only. A damaged file is never silently replaced. */
export function createConnectionStore({directory,now=Date.now}={}) {
  if(typeof directory!=='string'||!isAbsolute(directory))throw new Error('Connection store requires an absolute client data directory');
  const root=resolve(directory),file=join(root,'connections.json');
  let records=[],currentId=null,error=null,expectedDigest=null,loaded=false,blocked=false,blockedRecovery='',operation=Promise.resolve();
  const recovery=`恢复保存：先退出 Connect，在“${root}”将 connections.json 改名为 connections.backup-日期.json 保留备份，再重启并重新导入或配对。`;
  const serial=task=>{const result=operation.then(task);operation=result.catch(()=>{});return result;};
  async function directoryCheck(){const info=await lstat(root);if(!info.isDirectory()||info.isSymbolicLink()||!same(await realpath(root),root))throw new Error('redirected directory');}
  async function read(){
    await directoryCheck();let info;
    try{info=await lstat(file);}catch(cause){if(cause.code==='ENOENT')return null;throw cause;}
    if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||info.size>maxBytes||!same(await realpath(file),file))throw new Error('unsafe connection file');
    const handle=await open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
    try{const actual=await handle.stat();if(!actual.isFile()||actual.nlink!==1||actual.dev!==info.dev||actual.ino!==info.ino||actual.size>maxBytes)throw new Error('changed connection file');
      const text=await handle.readFile('utf8');if(Buffer.byteLength(text)>maxBytes)throw new Error('connection file too large');return text;
    }finally{await handle.close();}
  }
  const normalize=imported=>importClientProfile(imported?.profile,imported?.caPem,{now:now()});
  const publicRecord=record=>({id:record.id,name:record.name,deploymentId:record.imported?.profile.deploymentId??null,
    origin:record.imported?.profile.config.bootstrapApiBaseUrl??null,lastUsedAt:record.lastUsedAt,current:record.id===currentId,
    available:!!record.imported,...(!record.imported?{problem:'连接资料已损坏或证书已失效，请重新导入。'}:{})});
  const list=(selectedId=currentId)=>records.map(record=>({...publicRecord(record),current:record.id===selectedId}));
  const snapshot=()=>({currentId,connections:list(),error});
  function get(id){
    const record=records.find(value=>value.id===id);if(!record?.imported)throw new Error('这条连接资料不可用，请重新导入。');
    try{return {...publicRecord(record),imported:normalize(record.imported)};}catch{throw new Error('这条连接资料或证书已失效，请重新导入。');}
  }
  async function persist(){
    if(blocked){error='无法读取原连接记录，已保留原文件。本次更改仅在当前窗口有效。'+blockedRecovery;return;}
    if(records.some(record=>!record.imported)){error='部分连接资料不可用，已保留原文件。本次更改仅在当前窗口有效；移除所有无效记录后才能保存。';return;}
    let temporary,handle;
    try{
      const before=await read();if((before===null?null:digest(before))!==expectedDigest)throw new Error('connection file changed');
      const entries=records.map(record=>{const imported=normalize(record.imported);return {id:record.id,name:record.name,lastUsedAt:record.lastUsedAt,profile:imported.profile,caPem:imported.caPem};});
      const text=JSON.stringify({schemaVersion:1,kind:'qp-tunnel-connections',currentId,entries},null,2)+'\n';
      temporary=join(root,`.connections-${randomUUID()}.tmp`);handle=await open(temporary,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|(constants.O_NOFOLLOW??0),0o600);
      await handle.writeFile(text,'utf8');await handle.sync();await handle.close();handle=null;
      await directoryCheck();const tempInfo=await lstat(temporary);if(!tempInfo.isFile()||tempInfo.isSymbolicLink()||tempInfo.nlink!==1||!same(await realpath(temporary),temporary))throw new Error('changed temporary file');
      const latest=await read();if((latest===null?null:digest(latest))!==expectedDigest)throw new Error('connection file changed');
      await rename(temporary,file);temporary=null;expectedDigest=digest(text);error=null;
    }catch{error='连接记录未能保存，原文件已保留。本次更改仅在当前窗口有效，请检查数据目录权限后重试。';}
    finally{await handle?.close().catch(()=>{});if(temporary){try{await directoryCheck();const info=await lstat(temporary);if(info.isFile()&&!info.isSymbolicLink()&&info.nlink===1&&same(await realpath(temporary),temporary))await unlink(temporary);}catch{}}}
  }
  return {
    list,get,snapshot,
    load:()=>serial(async()=>{
      if(loaded)return snapshot();loaded=true;
      let readable=false;
      try{
        const text=await read();if(text===null)return snapshot();readable=true;expectedDigest=digest(text);const value=JSON.parse(text);
        if(value?.schemaVersion!==1||value.kind!=='qp-tunnel-connections'||!Array.isArray(value.entries)||value.entries.length>connectionLimit)throw new Error('unsupported connection file');
        const seen=new Set();records=value.entries.map((entry,index)=>{
          let id=validId(entry?.id)?entry.id:digest(`invalid-connection-${index}`);if(seen.has(id))id=digest(`duplicate-connection-${index}`);seen.add(id);
          const unavailable={id,name:validName(entry?.name)?entry.name:`无法读取的连接 ${index+1}`,lastUsedAt:null,imported:null};
          try{
            const imported=importClientProfile(entry?.profile,entry?.caPem,{now:now()});
            if(entry.id!==id||id!==connectionId(imported)||!validName(entry.name)||typeof entry.lastUsedAt!=='string'||!Number.isFinite(Date.parse(entry.lastUsedAt)))return unavailable;
            return {id,name:entry.name,lastUsedAt:new Date(entry.lastUsedAt).toISOString(),imported};
          }catch{return unavailable;}
        });
        records.sort((a,b)=>(Date.parse(b.lastUsedAt)||0)-(Date.parse(a.lastUsedAt)||0));currentId=value.currentId;
        if(currentId!==null&&(!validId(currentId)||!records.some(record=>record.id===currentId))){currentId=null;blocked=true;blockedRecovery=recovery;error='上次连接记录不完整，已保留原文件。可选择有效记录，本次更改仅在当前窗口有效。'+blockedRecovery;}
        if(records.some(record=>!record.imported))error='部分连接资料已损坏或证书已失效。可使用其他有效记录；原文件保持不变，移除无效记录后才能保存更改。';
      }catch{records=[];currentId=null;blocked=true;blockedRecovery=readable?recovery:`请退出 Connect，请管理员确认“${root}”是真实且可读写的数据目录，保留原资料，修复后重启。`;error='无法读取保存的连接资料，原文件已保留。可以重新导入或配对，本次更改仅在当前窗口有效。'+blockedRecovery;}
      return snapshot();
    }),
    save:imported=>serial(async()=>{
      if(!loaded)throw new Error('Load connection store before saving');
      const normalized=normalize(imported),id=connectionId(normalized),existing=records.find(record=>record.id===id);
      const record={id,name:existing?.imported?existing.name:normalized.profile.deploymentId,lastUsedAt:new Date(now()).toISOString(),imported:normalized};
      const remaining=records.filter(value=>value.id!==id);
      // Do not evict an invalid entry implicitly: its explicit removal is the recovery consent.
      if(remaining.length>=connectionLimit&&remaining.at(-1)?.imported===null)throw new Error('最近连接已满，请先移除无效记录。');
      records=[record,...remaining].slice(0,connectionLimit);currentId=id;await persist();return get(id);
    }),
    select:id=>serial(async()=>{const selected=get(id),record=records.find(value=>value.id===id);record.imported=selected.imported;record.lastUsedAt=new Date(now()).toISOString();records=[record,...records.filter(value=>value!==record)];currentId=id;await persist();return get(id);}),
    forget:id=>serial(async()=>{if(!records.some(record=>record.id===id))throw new Error('这条连接记录已不存在。');records=records.filter(record=>record.id!==id);if(currentId===id)currentId=null;await persist();return snapshot();})
  };
}
