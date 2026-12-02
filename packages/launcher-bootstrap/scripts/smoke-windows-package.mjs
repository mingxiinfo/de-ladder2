import {readFile,writeFile,mkdir,realpath,access} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {request} from 'node:https';
import assert from 'node:assert/strict';
if(process.platform!=='win32'||!process.argv[2]||process.argv.length!==3)throw new Error('Usage on Windows: smoke-windows-package.mjs <trusted package ZIP>');
const run=promisify(execFile),archive=resolve(process.argv[2]);
const hash=createHash('sha256').update(await readFile(archive)).digest('hex');
assert.equal(hash,(await readFile(archive+'.sha256','utf8')).split(' ')[0]);
console.log('Archive SHA256 verified; extracting to an isolated Chinese/spaced path.');
const target=resolve('.state',`包验收 中文 空格 ${Date.now()}`);await mkdir(target,{recursive:true});
await run('tar.exe',['-xf',archive,'-C',target],{maxBuffer:1048576,windowsHide:true});
const name=archive.split(/[\\/]/).at(-1).replace(/\.zip$/,''),extracted=join(target,name);
let root=extracted;
try{await access(join(extracted,'runtime-bundle.json'));}catch(error){if(error.code!=='ENOENT')throw error;root=join(extracted,'resources','app');}
const manifest=JSON.parse(await readFile(join(root,'package-manifest.json'),'utf8'));
for(const file of manifest.files){assert.ok(!file.path.includes('..'));assert.equal(createHash('sha256').update(await readFile(join(root,file.path))).digest('hex'),file.sha256,file.path);}
console.log(`Verified ${manifest.files.length} package files; starting the bundled console.`);
const bundledNode=join(root,'runtime','node.exe'),state=join(target,'console-state');
const processHandle=spawn(bundledNode,[join(root,'packages','launcher-bootstrap','src','cli.mjs'),'serve','--port','0','--state-dir',state],{cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe']});
let output='';processHandle.stdout.on('data',data=>output+=data);processHandle.stderr.on('data',()=>{});
let url;
for(let i=0;i<100;i++){url=output.match(/http:\/\/127\.0\.0\.1:\d+\/#token=[a-f0-9]+/)?.[0];if(url)break;if(processHandle.exitCode!==null)throw new Error('Packaged server failed');await new Promise(resolve=>setTimeout(resolve,100));}
assert.ok(url);const parsed=new URL(url),token=parsed.hash.slice(7),base=parsed.origin;
const call=async(path,method='GET',body)=>{const response=await fetch(base+path,{method,headers:{Authorization:`Bearer ${token}`,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});return{status:response.status,body:await response.json()};};
const wait=async(task)=>{for(let i=0;i<1800;i++){const response=await call('/api/tasks/'+task.taskId);if(!['queued','running'].includes(response.body.status)){assert.equal(response.body.status,'completed',`Task failed: ${response.body.scope}`);return response.body;}await new Promise(resolve=>setTimeout(resolve,250));}throw new Error('Task timeout');};
let started=false;
try{
 const initial=await call('/api/state');assert.equal(initial.body.runtime.capabilities.available,true);
 const profile=JSON.parse(await readFile(join(root,'packages','launcher-bootstrap','examples','windows-internal.example.json'),'utf8'));
 profile.deploymentId='package-smoke';profile.internal.dataDir=resolve('.state',`package runtime ${Date.now()}`);profile.internal.ports.api=19290;profile.internal.ports.identity=19543;profile.internal.database.port=15539;
 profile.access.publicBaseUrl='https://127.0.0.1:19543';profile.access.issuer=profile.access.publicBaseUrl+'/identity';
 const unsupported=structuredClone(profile);unsupported.internal.dataDir=join(target,'unsupported Chinese 数据');
 const rejected=await call('/api/profile','PUT',{profile:unsupported,expectedRevision:0});assert.equal(rejected.status,422);
 assert.ok(rejected.body.errors.some(error=>error.path==='internal.dataDir'&&error.message.includes('ASCII')));
 assert.equal((await call('/api/profile','PUT',{profile,expectedRevision:0})).status,200);
 const password=randomBytes(24).toString('base64url');
 await wait((await call('/api/runtime/prepare','POST',{expectedRevision:1,requestId:'package-prepare-001',adminAccount:'packageadmin',adminPassword:password})).body);
 console.log('Packaged runtime prepared; checking PostgreSQL and HTTPS login.');
 await wait((await call('/api/runtime/start','POST',{expectedRevision:1,requestId:'package-start-001'})).body);started=true;
 const config=JSON.parse(await readFile(join(profile.internal.dataDir,'runtime.json'),'utf8'));
 assert.ok(config.coreDir.startsWith(profile.internal.dataDir));assert.ok(!config.coreDir.includes('qpjoy\\claude'));
 const exported=await call('/api/runtime/client-profile');assert.equal(exported.status,200);assert.match(exported.body.trust.caPem,/BEGIN CERTIFICATE/);assert.doesNotMatch(JSON.stringify(exported.body),/PRIVATE KEY/);
 const ca=await readFile(config.pki.caFile);
 const result=await new Promise((resolve,reject)=>{const req=request('https://127.0.0.1:19543/internal/v1/sdk/oauth/token',{method:'POST',ca,headers:{'Content-Type':'application/json'}},res=>{let raw='';res.on('data',data=>raw+=data);res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(raw)}));});req.on('error',reject);req.end(JSON.stringify({grant_type:'password',appId:'mx-h2i',account:'packageadmin',password}));});
 assert.ok(result.status<300,`Packaged login status ${result.status}`);assert.ok(result.body.token?.access_token);
 await wait((await call('/api/runtime/stop','POST',{expectedRevision:1,requestId:'package-stop-001'})).body);started=false;
 const evidence={status:'passed',archive,archiveSha256:hash,filesVerified:manifest.files.length,chineseAndSpacesExtractionPath:true,asciiDataPathWithSpaces:true,unsupportedDataPathRejected:true,bundledNode:true,noV1RuntimeDependency:true,consolePrepareStartStop:true,postgresqlRuntimeSubset:true,httpsPasswordLogin:true,publicClientProfileExport:true,root};
 await writeFile(resolve('.state/verify-native-package-result.json'),JSON.stringify(evidence,null,2));console.log(JSON.stringify(evidence,null,2));
}finally{
 if(started)try{await wait((await call('/api/runtime/stop','POST',{expectedRevision:1,requestId:'package-stop-final'})).body);}catch{}
 processHandle.kill();
}
