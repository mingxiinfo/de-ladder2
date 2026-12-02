import { readdir,readFile,writeFile,mkdir,copyFile,realpath,lstat,rename } from 'node:fs/promises';
import { join,resolve,relative,dirname,isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { buildClientEngines } from './build-engines.mjs';

const ownRoot=resolve(dirname(fileURLToPath(import.meta.url)),'..'),repo=resolve(ownRoot,'../..');
const sha256=value=>createHash('sha256').update(value).digest('hex');

/** Default: build canonical repository sources. Explicit legacy roots are read-only artifacts. */
export async function buildOverlay({sourceRoot,outputRoot,electronDir,rcedit}) {
  if(sourceRoot&&!isAbsolute(sourceRoot))throw new Error('Pass --source-root with an explicit absolute v1 checkout path');
  const source=await realpath(sourceRoot??repo),launcher=join(source,'electron-dock','mx-launcher');
  const local=sourceRoot?null:await buildClientEngines();
  const revision=execFileSync('git',['-c',`safe.directory=${source}`,'-C',source,'rev-parse','HEAD'],{encoding:'utf8',windowsHide:true}).trim();
  const output=resolve(outputRoot??join(repo,'dist',`qpjoy-connect-win32-x64-${Date.now()}`));
  const relativeOutput=relative(join(repo,'dist'),output);
  if(!relativeOutput||relativeOutput.startsWith('..')||isAbsolute(relativeOutput))throw new Error('Output must be a new directory within this repository dist');
  const electronDist=await realpath(electronDir?resolve(electronDir):sourceRoot?join(launcher,'demos/mx-h2i/node_modules/electron/dist'):dirname(createRequire(join(repo,'packages/launcher-desktop/package.json'))('electron')));
  const electronVersion=(await readFile(join(electronDist,'version'),'utf8')).trim();
  if(!/^\d+\.\d+\.\d+$/.test(electronVersion))throw new Error('Invalid Electron runtime version file');
  await lstat(join(electronDist,'electron.exe'));
  const resourceEditor=rcedit?await realpath(resolve(rcedit)):null;
  if(resourceEditor&&!(await lstat(resourceEditor)).isFile())throw new Error('Pass an rcedit executable file');
  const definitions=local?local.definitions.map(item=>({name:item.name,root:item.root,entries:['package.json','dist']})):[
    {name:'@qpjoy/mx-launcher-core',root:join(launcher,'packages/launcher-core'),entries:['package.json','dist']},
    {name:'@qpjoy/electron-launcher',root:join(launcher,'packages/electron-launcher'),entries:['package.json','dist/wireguard.js','dist/windows-command.js']},
    {name:'@qpjoy/electron-core-wireguard',root:join(source,'electron-plugin/packages/electron-core-wireguard'),entries:['package.json','dist']}
  ];
  for(const item of definitions){item.manifest=JSON.parse(await readFile(join(item.root,'package.json'),'utf8'));for(const entry of item.entries)await lstat(join(item.root,entry));}
  await mkdir(dirname(output),{recursive:true});await mkdir(output);
  const files=[];
  async function copy(sourceFile,destination,owner){
    const stat=await lstat(sourceFile);
    if(stat.isSymbolicLink())throw new Error(`Refuse redirected artifact: ${relative(source,sourceFile)}`);
    if(stat.isDirectory()){await mkdir(destination,{recursive:true});for(const entry of await readdir(sourceFile))await copy(join(sourceFile,entry),join(destination,entry),owner);return;}
    if(!stat.isFile()||/(^\.env(?:\.|$)|\.(?:key|pem|pfx|p12)$|identity\.json$)/i.test(sourceFile.split(/[\\/]/).at(-1)))throw new Error('Unexpected non-public build artifact');
    if(sourceFile.endsWith('.map'))return;
    await mkdir(dirname(destination),{recursive:true});await copyFile(sourceFile,destination);
    files.push({path:relative(output,destination).replaceAll('\\','/'),sha256:sha256(await readFile(destination)),source:owner});
  }
  await copy(electronDist,output,'electron');
  const executable='QP Tunnel Connect.exe';
  await rename(join(output,'electron.exe'),join(output,executable));
  const binaryRecord=files.find(file=>file.path==='electron.exe');binaryRecord.path=executable;
  const icon=join(ownRoot,'ui/assets/qpjoy-icon.ico');
  if(resourceEditor){
    execFileSync(resourceEditor,[join(output,executable),'--set-icon',icon,
      '--set-version-string','ProductName','QP Tunnel Connect','--set-version-string','FileDescription','QP Tunnel Connect',
      '--set-version-string','CompanyName','QP Tunnel','--set-version-string','InternalName','QPTunnelConnect',
      '--set-version-string','OriginalFilename',executable,'--set-file-version','0.1.0','--set-product-version','0.1.0'],{windowsHide:true,stdio:'pipe'});
    binaryRecord.sha256=sha256(await readFile(join(output,executable)));binaryRecord.source='electron-with-qpjoy-resources';
  }
  const app=join(output,'resources/app');await mkdir(app,{recursive:true});
  for(const item of definitions)for(const entry of item.entries)await copy(join(item.root,entry),join(app,'node_modules',item.name,entry),item.name);
  for(const directory of ['src','electron','ui'])await copy(join(ownRoot,directory),join(app,directory),'v2-adapter');
  await copy(join(ownRoot,'README.md'),join(output,'README.md'),'v2-documentation');
  await writeFile(join(app,'package.json'),JSON.stringify({name:'qpjoy-connect',productName:'QP Tunnel Connect',version:'0.1.0',private:true,type:'module',main:'electron/main.mjs'},null,2)+'\n');
  files.push({path:'resources/app/package.json',sha256:sha256(await readFile(join(app,'package.json'))),source:'generated'});
  const manifest={schemaVersion:1,kind:'launcher-native-h2i-electron-overlay',createdAt:new Date().toISOString(),sourceRevision:revision,
    sourceState:local?'canonical repository sources compiled with pinned TypeScript; inputs and emitted files verified':'selected legacy built files hashed; checkout cleanliness and dist/source equivalence not asserted',
    ...(local?{engineManifestDigest:local.manifestDigest,engineSourceDigest:local.manifest.sourceDigest,engineSources:local.manifest.inputs}:{}),
    platform:'win32',arch:'x64',productName:'QP Tunnel Connect',executable,electronVersion,
    peBranding:{applied:!!resourceEditor,iconSha256:sha256(await readFile(icon)),...(resourceEditor?{editorSha256:sha256(await readFile(resourceEditor))}:{})},
    codeSigning:'unsigned-development-package',
    packages:definitions.map(item=>({name:item.name,version:item.manifest.version})),
    capabilities:{profileImport:true,pinnedHttps:true,localAccountUi:true,applications:true,devices:true,wireguardAdapter:true,
      windowsElevatedNetworkHost:true,networkHelperInstalled:false,networkEndToEndVerified:false},
    files:files.sort((a,b)=>a.path.localeCompare(b.path))};
  await writeFile(join(output,'client-build-manifest.json'),JSON.stringify(manifest,null,2)+'\n');
  return {output,manifest:join(output,'client-build-manifest.json'),entry:join(output,executable),electronVersion,peBranding:!!resourceEditor,files:files.length};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const args=process.argv.slice(2),allowed=new Set(['--source-root','--out','--electron-dir','--rcedit']);
  if(args.length%2||args.some((value,index)=>index%2===0&&!allowed.has(value)))throw new Error('Usage: node build-overlay.mjs [--source-root <absolute-legacy-v1-root>] [--electron-dir <verified-runtime>] [--rcedit <editor-exe>] [--out <new-dist-folder>]');
  const options=Object.fromEntries(Array.from({length:args.length/2},(_,index)=>[args[index*2],args[index*2+1]]));
  console.log(JSON.stringify(await buildOverlay({sourceRoot:options['--source-root'],outputRoot:options['--out'],electronDir:options['--electron-dir'],rcedit:options['--rcedit']}),null,2));
}
