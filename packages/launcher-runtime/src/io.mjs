import { mkdir, writeFile, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

// Arguments are always passed directly. Error messages never contain child output or secrets.
export function command(executable, args, { cwd, env, input = '', timeout = 60_000, signal } = {}) {
  if(signal?.aborted)return Promise.resolve({code:null,stdout:'',stderr:'',expired:false,aborted:true});
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, env, shell: false, windowsHide: true, stdio: ['pipe','pipe','pipe'] });
    let stdout = '', stderr = '', expired = false, drainTimer;
    const abort=()=>child.kill();
    signal?.addEventListener('abort',abort,{once:true});
    const timer = setTimeout(() => { expired = true; child.kill(); }, timeout);
    child.stdout.on('data', data => { if (stdout.length < 1024 * 1024) stdout += data; });
    child.stderr.on('data', data => { if (stderr.length < 1024 * 1024) stderr += data; });
    child.stdin.on('error', () => {}); child.stdin.end(input);
    // pg_ctl exits after launching PostgreSQL, whose inherited pipe handles can
    // otherwise keep Node's close event pending for the lifetime of the server.
    child.once('exit',code=>{
      clearTimeout(timer);
      drainTimer=setTimeout(()=>{
        child.stdin.destroy();child.stdout.destroy();child.stderr.destroy();
        signal?.removeEventListener('abort',abort);
        resolve({code,stdout,stderr,expired,aborted:signal?.aborted??false});
      },200);
    });
    child.once('error', error => { clearTimeout(timer);signal?.removeEventListener('abort',abort); reject(new Error(`无法启动所需程序（${error.code ?? 'unknown'}）。`)); });
    child.once('close', code => { clearTimeout(timer);clearTimeout(drainTimer);signal?.removeEventListener('abort',abort); resolve({ code, stdout, stderr, expired,aborted:signal?.aborted??false }); });
  });
}
export async function requireCommand(executable, args, options) {
  const result = await command(executable, args, options);
  if (result.code !== 0 || result.expired || result.aborted) {
    if (options?.failureLog) await writeFile(options.failureLog,`${result.stdout}\n${result.stderr}`,{mode:0o600});
    throw new Error(`运行时操作失败（exit=${result.code}, timeout=${result.expired}）；请检查本机受保护日志。`);
  }
  return result;
}
export async function json(path) { return JSON.parse(await readFile(path, 'utf8')); }
export async function atomicJson(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try { await writeFile(temporary, JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600}); await rename(temporary,path); }
  finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}
export async function privateDirectory(directory) {
  await mkdir(directory,{recursive:true,mode:0o700});
  if (process.platform === 'win32') {
    const system32=join(process.env.SystemRoot || 'C:\\Windows','System32');
    const result = await requireCommand(join(system32,'WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-NonInteractive','-Command','[Security.Principal.WindowsIdentity]::GetCurrent().User.Value'],
      {env:{...process.env,PSModulePath:join(system32,'WindowsPowerShell','v1.0','Modules')}});
    const sid = result.stdout.trim();
    if (!/^S-1-5-[0-9-]+$/.test(sid)) throw new Error('无法确定本机数据目录所有者。');
    await requireCommand(join(system32,'icacls.exe'),[directory,'/inheritance:r','/grant:r',`*${sid}:(OI)(CI)F`,'*S-1-5-18:(OI)(CI)F']);
  }
}
export async function claimDirectory(directory, deploymentId) {
  await mkdir(directory,{recursive:true,mode:0o700});
  const marker = join(directory,'runtime-owner.json');
  let owner;
  try { owner = await json(marker); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if ((await readdir(directory)).length) throw new Error('目标数据目录已有内容且不属于此部署，请选择空目录。');
    await privateDirectory(directory);
    await writeFile(marker,JSON.stringify({schemaVersion:1,deploymentId}),{flag:'wx',mode:0o600});
    return;
  }
  if (owner.deploymentId !== deploymentId) throw new Error('数据目录属于其他部署，不能覆盖。');
}
