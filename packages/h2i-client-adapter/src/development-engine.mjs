import { lstat,readFile,realpath } from 'node:fs/promises';
import { join,isAbsolute,resolve,dirname } from 'node:path';
import { pathToFileURL,fileURLToPath } from 'node:url';
import { currentClientArtifacts, clientRepository,clientPackages,plainClientFile } from './client-artifacts.mjs';
const ownApplicationRoot=resolve(dirname(fileURLToPath(import.meta.url)),'..');

/** Development imports are limited to the three public, already-built packages. */
export async function loadClientEngine({sourceRoot,platform=process.platform,packaged=false,repository=clientRepository,applicationRoot=ownApplicationRoot,load=value=>import(value)}={}) {
  if(packaged){
    // Fixed package-relative files, never a bare import that can climb into a
    // parent node_modules directory. main does not accept applicationRoot input.
    const pending=[],result={wireguard:{}};
    for(const item of clientPackages)if(item.key!=='wireguard'||platform==='win32'){
      const directory=join(applicationRoot,'node_modules',item.name),file=join(directory,item.entry);
      const metadata=JSON.parse(await plainClientFile(join(directory,'package.json')));
      if(metadata.name!==item.name)throw new Error(`成品依赖不匹配：${item.name}`);
      await plainClientFile(file);pending.push({key:item.key,file});
    }
    for(const item of pending)result[item.key]=await load(pathToFileURL(item.file).href);
    return result;
  }
  if(!sourceRoot){
    const artifacts=await currentClientArtifacts(repository),result={wireguard:{}};
    for(const item of artifacts.definitions)if(item.key!=='wireguard'||platform==='win32')result[item.key]=await load(pathToFileURL(join(item.root,item.entry)).href);
    return result;
  }
  if(!isAbsolute(sourceRoot))throw new Error('--source-root 必须是 v1 的绝对路径。');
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
