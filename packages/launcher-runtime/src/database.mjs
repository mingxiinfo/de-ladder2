import { readFile, writeFile, mkdir, unlink, rename, lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { requireCommand, command, atomicJson } from './io.mjs';

const executable = (root,name) => join(root,'bin',`${name}${process.platform==='win32'?'.exe':''}`);
export function assertPostgresPaths(root,dataDir,platform=process.platform) {
  if(platform==='win32'&&[root,dataDir].some(value=>typeof value!=='string'||/[^\x20-\x7e]/.test(value)))throw new Error('当前 Windows PostgreSQL 程序和数据目录必须使用英文路径（ASCII，可含空格）；请保留已有数据并选择新的受控目录。');
}
/** Initialize only a new, owned cluster. Authentication remains SCRAM on loopback. */
export async function initializeDatabase({root,dataDir,port,password,signal}, dependencies = {}) {
  assertPostgresPaths(root,dataDir);
  const run = dependencies.requireCommand ?? requireCommand;
  const cluster=join(dataDir,'postgres');
  let initialized=false;
  try { await readFile(join(cluster,'PG_VERSION')); initialized=true; } catch (error) { if(error.code!=='ENOENT')throw error; }
  if (!initialized) {
    if(signal?.aborted)throw new Error('数据库初始化已取消。');
    // initdb can leave a half-written cluster after interruption. Never promote
    // that directory or retry initdb in it. Preserve it and start a fresh owned
    // staging directory; only a completed cluster is atomically published.
    try {await lstat(cluster);throw new Error('存在不完整的 postgres 目录，未覆盖；请保留并检查。');}
    catch(error){if(error.code!=='ENOENT')throw error;}
    const attempt=`postgres-initializing-${randomBytes(12).toString('hex')}`;
    const staging=join(dataDir,attempt);
    await mkdir(staging,{mode:0o700});
    await atomicJson(join(dataDir,'database-initialization.json'),{schemaVersion:1,attempt,port,status:'initializing',startedAt:new Date().toISOString()});
    const passwordFile=join(dataDir,`.pg-password-${randomBytes(8).toString('hex')}`);
    try {
      await writeFile(passwordFile,password,{flag:'wx',mode:0o600});
      await run(executable(root,'initdb'),['-D',staging,'-U','launcher','--encoding=UTF8','--locale=C','--auth=scram-sha-256',`--pwfile=${passwordFile}`],{cwd:dataDir,timeout:90_000,signal,failureLog:join(dataDir,'database-initialization-error.log')});
      await writeFile(join(staging,'launcher.conf'),`listen_addresses = '127.0.0.1'\nport = ${port}\npassword_encryption = 'scram-sha-256'\n`,{flag:'wx',mode:0o600});
      await writeFile(join(staging,'postgresql.auto.conf'),"include = 'launcher.conf'\n",{mode:0o600});
      if(signal?.aborted)throw new Error('数据库初始化已取消。');
      await rename(staging,cluster);
      await atomicJson(join(dataDir,'database-initialization.json'),{schemaVersion:1,attempt,port,status:'initialized',completedAt:new Date().toISOString()});
    } finally { await unlink(passwordFile).catch(error=>{if(error.code!=='ENOENT')throw error;}); }
  } else {
    const config=await readFile(join(cluster,'launcher.conf'),'utf8');
    if(!config.includes(`port = ${port}\n`))throw new Error('数据库端口变化需要显式迁移，不能覆盖已初始化集群。');
  }
  return {cluster,postgres:executable(root,'postgres'),pgCtl:executable(root,'pg_ctl')};
}
export async function startDatabase({root,dataDir,port,password,signal}) {
  const cluster=await initializeDatabase({root,dataDir,port,password,signal});
  const status=await command(cluster.pgCtl,['status','-D',cluster.cluster],{cwd:dataDir,signal});
  if(status.code===0) throw new Error('数据库集群已被另一进程启动，请先核对已有运行状态。');
  const env={...process.env,PGPASSWORD:password,PGCONNECT_TIMEOUT:'5'};
  try {
    await requireCommand(cluster.pgCtl,['start','-D',cluster.cluster,'-l',join(dataDir,'postgres.log'),'-w','-t','30'],{cwd:dataDir,signal,failureLog:join(dataDir,'database-error.log')});
    const query=await requireCommand(executable(root,'psql'),['-h','127.0.0.1','-p',String(port),'-U','launcher','-d','postgres','-At','-c',"SELECT 1 FROM pg_database WHERE datname='launcher'"],{env,cwd:dataDir,signal});
    if(query.stdout.trim()!=='1')await requireCommand(executable(root,'createdb'),['-h','127.0.0.1','-p',String(port),'-U','launcher','launcher'],{env,cwd:dataDir,signal});
  } catch(error) { await command(cluster.pgCtl,['stop','-D',cluster.cluster,'-m','fast','-w','-t','15'],{cwd:dataDir,timeout:20_000});throw error; }
  return { async stop(){await requireCommand(cluster.pgCtl,['stop','-D',cluster.cluster,'-m','fast','-w','-t','15'],{cwd:dataDir,timeout:20_000});} };
}
