import { readFile,writeFile,mkdir,rename,unlink,access } from 'node:fs/promises';
import { createReadStream,createWriteStream } from 'node:fs';
import { createHash,randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable,Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

if(process.platform!=='win32'||process.arch!=='x64')throw new Error('This runtime manifest targets Windows x64.');
const root=fileURLToPath(new URL('../../../',import.meta.url)),downloads=join(root,'.state','downloads'),run=promisify(execFile);
const inventory=JSON.parse(await readFile(join(root,'inventory','launcher-runtime-artifacts.json'),'utf8'));
await mkdir(downloads,{recursive:true});
async function sha(path){const hash=createHash('sha256');for await(const bytes of createReadStream(path))hash.update(bytes);return hash.digest('hex');}
async function download(url,file,expected,maxBytes=512*1024*1024){
  try{await access(file);if(!expected||await sha(file)===expected)return;throw new Error(`Existing download has an unexpected digest: ${file}`);}catch(error){if(error.code!=='ENOENT')throw error;}
  const temporary=`${file}.${randomUUID()}.partial`;
  try{
    const response=await fetch(url,{signal:AbortSignal.timeout(15*60*1000)});if(!response.ok||!response.body)throw new Error('Official artifact download failed');
    let bytes=0;const limited=new Transform({transform(chunk,_encoding,callback){bytes+=chunk.length;callback(bytes>maxBytes?new Error('Artifact exceeds limit'):null,chunk);}});
    await pipeline(Readable.fromWeb(response.body),limited,createWriteStream(temporary,{flags:'wx'}));
    if(expected&&await sha(temporary)!==expected)throw new Error('Official artifact checksum mismatch');
    await rename(temporary,file);
  }finally{await unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error;});}
}
for(const artifact of inventory.artifacts){
  const filename=new URL(artifact.url).pathname.split('/').at(-1);await download(artifact.url,join(downloads,filename),artifact.sha256);
  console.log(`${artifact.id}: verified ${artifact.version}`);
}
for(const [name,url] of [['WinSW-LICENSE.txt','https://raw.githubusercontent.com/winsw/winsw/v2.14.2/LICENSE.txt'],['CoreDNS-LICENSE.txt','https://raw.githubusercontent.com/coredns/coredns/v1.15.0/LICENSE']])await download(url,join(downloads,name),null,1024*1024);
for(const [archive,name] of [['postgresql-16.16-2-windows-x64-binaries.zip','postgresql'],['coredns_1.15.0_windows_amd64.zip','coredns']]){
  const destination=join(root,'.state','runtimes',name),marker=join(destination,'.launcher-extraction.json');
  try{await access(destination);const existing=JSON.parse(await readFile(marker,'utf8'));if(existing.archiveSha256!==await sha(join(downloads,archive)))throw new Error('Existing extraction has a different source');console.log(`${name}: existing extraction`);continue;}catch(error){if(error.code!=='ENOENT')throw error;
    // A directory without our marker may be a previous manual extraction. Keep it.
    try{await access(destination);throw new Error(`Existing unmarked extraction preserved: ${destination}`);}catch(exists){if(exists.code!=='ENOENT')throw exists;}
  }
  const staging=`${destination}-${randomUUID()}.staging`;await mkdir(staging,{recursive:true});
  await run('tar.exe',['-xf',join(downloads,archive),'-C',staging],{windowsHide:true,maxBuffer:1024*1024});
  await writeFile(join(staging,'.launcher-extraction.json'),JSON.stringify({schemaVersion:1,archiveSha256:await sha(join(downloads,archive))})+'\n');
  await rename(staging,destination);console.log(`${name}: extracted`);
}
console.log('Official components ready. This command installs no Windows services and changes no PATH or network settings.');
