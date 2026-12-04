import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { access } from 'node:fs/promises';
import { buildClientEngines } from './build-engines.mjs';
import { prepareMacClientResources } from './mac-resources.mjs';
import { clientRuntimeMode,clientDevelopmentHelp } from '../src/runtime-mode.mjs';
const repo=resolve(dirname(fileURLToPath(import.meta.url)),'../../..');

export function developmentOptions(args,env=process.env){
  return clientRuntimeMode({args,env,strict:true});
}
export function developmentEnvironment(input=process.env){
  const env={...input};
  for(const key of ['ELECTRON_RUN_AS_NODE','NODE_OPTIONS','NODE_PATH','QP_TUNNEL_SOURCE_ROOT'])delete env[key];
  return env;
}
export async function startClientDevelopment(args=process.argv.slice(2)){
  const {sourceRoot,notices,help}=developmentOptions(args),require=createRequire(joinDesktopPackage());
  for(const notice of notices)console.log(notice);
  if(help){console.log(clientDevelopmentHelp);return;}
  let electron;try{electron=require('electron');await access(electron);}catch{throw new Error('请先运行 npm run setup:desktop 安装当前系统的 Electron。');}
  if(!sourceRoot)await buildClientEngines();
  if(process.platform==='darwin')await prepareMacClientResources();
  console.log('QP Tunnel Connect：本仓库客户端开发模式');
  console.log(sourceRoot?'兼容模式：只读使用显式 v1 构建制品。':'使用本仓已校验的 Core/WireGuard 构建制品。');
  const env=developmentEnvironment();
  const child=spawn(electron,[resolve(repo,'packages/h2i-client-adapter/electron/main.mjs'),...(sourceRoot?['--source-root',sourceRoot]:[])],{stdio:'inherit',windowsHide:false,shell:false,env});
  child.once('error',()=>{console.error('无法启动 Electron。');process.exitCode=1;});
  child.once('exit',code=>{process.exitCode=code??1;});return child;
}
function joinDesktopPackage(){return resolve(repo,'packages/launcher-desktop/package.json');}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))await startClientDevelopment().catch(error=>{console.error(error.message);process.exitCode=1;});
