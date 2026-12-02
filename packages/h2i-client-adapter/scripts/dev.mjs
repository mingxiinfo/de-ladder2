import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname,resolve,isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { access } from 'node:fs/promises';
const repo=resolve(dirname(fileURLToPath(import.meta.url)),'../../..');

export function developmentOptions(args,env=process.env){
  let sourceRoot=env.QP_TUNNEL_SOURCE_ROOT;
  for(let i=0;i<args.length;i++){if(args[i]!=='--source-root'||!args[i+1])throw new Error('用法：npm run connect:dev -- --source-root <v1 的绝对路径>');sourceRoot=args[++i];}
  if(!sourceRoot||!isAbsolute(sourceRoot))throw new Error('请通过 --source-root 或 QP_TUNNEL_SOURCE_ROOT 指定 v1 已构建依赖的绝对路径。');
  return {sourceRoot:resolve(sourceRoot)};
}
export async function startClientDevelopment(args=process.argv.slice(2)){
  const {sourceRoot}=developmentOptions(args),require=createRequire(joinDesktopPackage());
  let electron;try{electron=require('electron');await access(electron);}catch{throw new Error('请先运行 npm run setup:desktop 安装当前系统的 Electron。');}
  console.log('QP Tunnel Connect：本仓库客户端开发模式');
  console.log('仅使用 v1 已构建的公共依赖；不会构建或修改 v1。');
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
  const child=spawn(electron,[resolve(repo,'packages/h2i-client-adapter/electron/main.mjs'),'--source-root',sourceRoot],{stdio:'inherit',windowsHide:false,shell:false,env});
  child.once('error',()=>{console.error('无法启动 Electron。');process.exitCode=1;});
  child.once('exit',code=>{process.exitCode=code??1;});return child;
}
function joinDesktopPackage(){return resolve(repo,'packages/launcher-desktop/package.json');}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))await startClientDevelopment().catch(error=>{console.error(error.message);process.exitCode=1;});
