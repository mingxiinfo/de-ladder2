import { lstat,readFile,realpath } from 'node:fs/promises';
import { join,isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { currentClientArtifacts, clientRepository } from './client-artifacts.mjs';

/** Development imports are limited to the three public, already-built packages. */
export async function loadClientEngine({sourceRoot,platform=process.platform,packaged=false,repository=clientRepository,load=value=>import(value)}={}) {
  if(!sourceRoot&&packaged)return {core:await load('@qpjoy/mx-launcher-core'),wireguardCore:await load('@qpjoy/electron-core-wireguard'),wireguard:platform==='win32'?await load('@qpjoy/electron-launcher/wireguard'):{}};
  if(!sourceRoot){
    const artifacts=await currentClientArtifacts(repository),result={wireguard:{}};
    for(const item of artifacts.definitions)if(item.key!=='wireguard'||platform==='win32')result[item.key]=await load(pathToFileURL(join(item.root,item.entry)).href);
    return result;
  }
  if(!isAbsolute(sourceRoot))throw new Error('--source-root / QP_TUNNEL_SOURCE_ROOT 必须是 v1 的绝对路径。');
  const root=await realpath(sourceRoot),launcher=join(root,'electron-dock','mx-launcher');
  const definitions=[['core','@qpjoy/mx-launcher-core',join(launcher,'packages/launcher-core'),'dist/index.js'],
    ['wireguardCore','@qpjoy/electron-core-wireguard',join(root,'electron-plugin/packages/electron-core-wireguard'),'dist/index.js']];
  if(platform==='win32')definitions.push(['wireguard','@qpjoy/electron-launcher',join(launcher,'packages/electron-launcher'),'dist/wireguard.js']);
  const result={wireguard:{}};
  for(const [key,name,directory,entry] of definitions){
    const manifest=JSON.parse(await readFile(join(directory,'package.json'),'utf8'));
    const file=join(directory,entry),stat=await lstat(file);
    if(manifest.name!==name||!stat.isFile()||stat.isSymbolicLink())throw new Error(`缺少已构建的公共依赖：${name}`);
    result[key]=await load(pathToFileURL(file).href);
  }
  return result;
}
