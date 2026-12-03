import {readFile,writeFile,mkdir,readdir,lstat,realpath,copyFile,link,unlink} from 'node:fs/promises';
import {constants} from 'node:fs';
import {join,resolve,dirname,relative,sep,isAbsolute} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {createWindowsServiceSpec,inspectWindowsServicePermissions,buildWindowsServicePermissionInvocation} from './windows-service.mjs';
import {ownedRuntimeConfig,identityHealth} from './supervisor.mjs';
import {acquireStateLock} from '../../launcher-bootstrap/src/state.mjs';
import {command,json,atomicJson} from './io.mjs';
import {parallelFiles} from './parallel.mjs';
import {systemPeerTools} from './site-network.mjs';
import {WINDOWS_FILE_INSPECTION} from './windows-file-inspection.mjs';
import {configureGatewayFirewall} from './windows-gateway-firewall.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const same=(a,b)=>resolve(a).toLowerCase()===resolve(b).toLowerCase();
const fail=message=>Object.assign(new Error(message),{code:'WINDOWS_SERVICE_PUBLIC'});
const validRelative=value=>typeof value==='string'&&value.length>0&&!/[\\:\x00-\x1f\x7f<>"|?*%]/.test(value)&&!isAbsolute(value)&&value.split('/').every(part=>part&&part!=='.'&&part!=='..'&&!/[. ]$/.test(part)&&!/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
async function regular(file,type='file',optional=false){let entry;try{entry=await lstat(file);}catch(error){if(optional&&error.code==='ENOENT')return false;throw error;}if(entry.isSymbolicLink()||!(type==='file'?entry.isFile():entry.isDirectory())||!same(await realpath(file),file))throw fail('服务制品或状态路径包含链接，未执行安装。');return true;}
async function optionalJson(file){if(!await regular(file,'file',true))return null;return json(file);}
const safeResult=(spec,phase)=>({status:'passed',phase,serviceId:spec.serviceId,systemServiceInstalled:true,runsWithoutGui:true,h2iReady:false});
export function stagedUpgradePermissionsPassed(permission,previousService) {
 if(previousService?.exists!==true||previousService.owned!==true||previousService.state!=='Stopped')return false;
 if(permission?.status==='passed')return true;
 // The new package is staged beside the old registered wrapper. SCM is checked
 // separately against the old exact path until the deliberate switch below.
 const checks=permission?.checks;
 return previousService?.exists===true&&previousService.owned===true&&previousService.state==='Stopped'
   &&permission?.details?.service==='foreign'&&Array.isArray(permission.details.problems)&&permission.details.problems.length===0
   &&Array.isArray(permission.details.missingFiles)&&permission.details.missingFiles.length===0
   &&Array.isArray(checks)&&checks.length===4&&['elevation','files','acl'].every(id=>checks.filter(c=>c.id===id&&c.status==='passed').length===1)
   &&checks.filter(c=>c.id==='service-ownership'&&c.status==='blocked').length===1;
}
async function managedNetwork(spec){const marker=join(spec.paths.installRoot,'.launcher-network-owner.json'),record=await optionalJson(marker);if(!record)return [];
  if(record.schemaVersion!==1||record.deploymentId!==spec.deploymentId||!/^[a-f0-9]{64}$/.test(record.profileDigest??'')||!/^managed-network\/[A-Za-z][A-Za-z0-9_-]{0,14}\.conf$/.test(record.path??'')||!/^[a-f0-9]{64}$/.test(record.sha256??''))throw fail('受保护隧道配置归属记录无效。');
  const configFile=join(spec.paths.installRoot,record.path);await regular(configFile);if(hash(await readFile(configFile))!==record.sha256)throw fail('受保护隧道配置已变化。');return ['.launcher-network-owner.json',record.path.toLowerCase()];}
const powerShell=(script,input)=>({command:join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),args:['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],input:JSON.stringify(input),timeoutMs:30000,env:{...process.env,PSModulePath:join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','Modules')}});
async function invoke(invocation,{signal,run=command}={}){signal?.throwIfAborted();const result=await run(invocation.command,invocation.args,{input:invocation.input??'',cwd:invocation.cwd,env:invocation.env,timeout:invocation.timeoutMs??30000,signal});signal?.throwIfAborted();if(result.code!==0||result.expired||result.aborted){
  const reason=result.expired?'操作超时':result.aborted?'操作已取消':/IdentityNotMappedException/.test(result.stderr??'')?'Windows 账户标识无法解析':/UnauthorizedAccessException|AccessDenied|PermissionDenied/.test(result.stderr??'')?'没有访问目标目录或服务的权限':`退出码 ${Number.isInteger(result.code)?result.code:'未知'}`;
  throw fail(`${invocation.label??'Windows 服务操作'}未完成：${reason}。请核对受保护状态。`);
}return result;}
async function probe(spec,run,signal){const result=await invoke({...powerShell(TARGET_PROBE,{...spec.paths,deploymentId:spec.deploymentId,serviceId:spec.serviceId}),label:'检查 Windows 服务目录',timeoutMs:120000},{run,signal});return JSON.parse(result.stdout);}
export function buildServiceTargetProbe(input){const spec=createWindowsServiceSpec(input);return {...powerShell(TARGET_PROBE,{...spec.paths,deploymentId:spec.deploymentId,serviceId:spec.serviceId}),readOnly:true};}
function verifyTarget(snapshot){if(snapshot?.schemaVersion!==1||snapshot.elevated!==true)throw fail('请以管理员身份重新运行引导程序，未触发自动提权或服务安装。');if(!Array.isArray(snapshot.problems)||snapshot.problems.length||typeof snapshot.service?.exists!=='boolean'||snapshot.service?.owned!==true||typeof snapshot.service?.state!=='string')throw fail('服务目录或父目录不安全，或存在其他程序的同名服务。请新建部署并选择受控的 ProgramData 数据目录；不会移动或删除已有数据。');}
function createSpec(config,programFiles=process.env.ProgramFiles||'C:\\Program Files'){
 const base=join(programFiles,`QPJoyLauncher-${hash(config.profile.deploymentId).slice(0,16)}`),root=config.serviceCode?.installRoot??base;
 if(!same(root,base)&&(!/^[a-f0-9]{64}$/.test(config.serviceCode?.packageDigest||'')||!same(root,base+'-v-'+config.serviceCode.packageDigest.slice(0,16))))throw fail('服务程序记录无效：路径与固定版本不匹配。');
 return createWindowsServiceSpec({deploymentId:config.profile.deploymentId,stateRoot:config.profile.internal.dataDir,installRoot:root});
}

/** A digest pinned when the bootstrap started fixes the exact package being installed. */
export async function verifyServicePackage(bundle,{managedSpec,signal}={}){
  signal?.throwIfAborted();
  if(!bundle?.packageRoot||!bundle.manifestFile||!/^[a-f0-9]{64}$/.test(bundle.packageManifestDigest??'')||!same(bundle.manifestFile,join(bundle.packageRoot,'package-manifest.json')))throw fail('当前包缺少固定的完整性清单，不能注册系统服务。');
  const root=resolve(bundle.packageRoot);await regular(root,'directory');await regular(bundle.manifestFile);const bytes=await readFile(bundle.manifestFile);
  if(hash(bytes)!==bundle.packageManifestDigest)throw fail('运行包清单在启动后发生变化，未执行安装。');
  const manifest=JSON.parse(bytes);
  if(manifest.schemaVersion!==1||manifest.stage!=='native-runtime'||manifest.platform!=='win32'||manifest.arch!==process.arch||!Array.isArray(manifest.files)||manifest.files.length>50000)throw fail('服务运行包清单无效或不适用于当前系统。');
  const expected=new Map();
  for(const file of manifest.files){const key=String(file?.path).toLowerCase();if(!validRelative(file?.path)||expected.has(key)||file.path==='package-manifest.json'||!/^[a-f0-9]{64}$/.test(file.sha256??''))throw fail('服务运行包包含无效、重复或越界路径。');expected.set(key,file);}
  const required=['runtime/node.exe','packages/launcher-runtime/src/cli.mjs','packages/launcher-bootstrap/src/state.mjs','payload/core/core-manifest.json','payload/postgresql/bin/pg_ctl.exe','payload/dns/coredns.exe','payload/wireguard/wireguard.exe','payload/service/WinSW-x64.exe','inventory/launcher-runtime-artifacts.json'];
  if(required.some(file=>!expected.has(file.toLowerCase())))throw fail('服务运行包缺少必要制品。');
  const extras=new Set(managedSpec?['.launcher-service-owner.json',`service/${managedSpec.serviceId}.exe`.toLowerCase(),`service/${managedSpec.serviceId}.xml`.toLowerCase(),...await managedNetwork(managedSpec)]:[]);
  const found=new Set();
  async function walk(directory){signal?.throwIfAborted();await regular(directory,'directory');for(const entry of await readdir(directory,{withFileTypes:true})){const file=join(directory,entry.name);if(entry.isSymbolicLink())throw fail('运行包包含链接。');if(entry.isDirectory())await walk(file);else{if(!entry.isFile())throw fail('运行包包含非普通文件。');const rel=relative(root,file).split(sep).join('/');if(rel==='package-manifest.json'||extras.has(rel.toLowerCase()))continue;const record=expected.get(rel.toLowerCase());if(!record)throw fail('运行包含未登记的文件。');found.add(rel.toLowerCase());}}}
  await walk(root);
  if(found.size!==expected.size)throw fail('运行包文件缺失。');
  await parallelFiles([...expected.values()],async file=>{signal?.throwIfAborted();const source=join(root,file.path);await regular(source);if(hash(await readFile(source))!==file.sha256)throw fail('运行包文件缺失或已变化。');});
  const artifacts=JSON.parse(await readFile(join(root,'inventory','launcher-runtime-artifacts.json'),'utf8')),wrapper=artifacts.artifacts?.find(item=>item.id==='winsw-windows-x64'&&item.version==='2.14.2');
  if(!wrapper||wrapper.sha256!==expected.get('payload/service/winsw-x64.exe').sha256)throw fail('WinSW 与固定发行校验值不符。');
  if(managedSpec){await regular(managedSpec.paths.wrapper);await regular(managedSpec.paths.xml);if(hash(await readFile(managedSpec.paths.wrapper))!==wrapper.sha256||await readFile(managedSpec.paths.xml,'utf8')!==managedSpec.xml)throw fail('已安装服务入口与已核对制品不一致。');}
  return {root,manifest,bytes,files:[...expected.values()],digest:bundle.packageManifestDigest,wrapperHash:wrapper.sha256};
}

async function assertMarker(file,expected){const old=await optionalJson(file);if(old){if(old.schemaVersion!==1||old.deploymentId!==expected.deploymentId||old.role!==expected.role)throw fail('服务目录属于其他部署，未覆盖。');}else await writeFile(file,JSON.stringify(expected)+'\n',{flag:'wx',mode:0o600});}
async function copyPackage(packageInfo,spec,journal,signal){
  const allowed=new Map(packageInfo.files.map(file=>[file.path.toLowerCase(),file.sha256]));
  allowed.set('package-manifest.json',hash(packageInfo.bytes));
  const extras=new Set(['.launcher-service-owner.json',`service/${spec.serviceId}.exe`.toLowerCase(),`service/${spec.serviceId}.xml`.toLowerCase(),...await managedNetwork(spec)]);
  const existing=[],scratch=[];
  async function check(directory){await regular(directory,'directory');for(const entry of await readdir(directory,{withFileTypes:true})){const file=join(directory,entry.name);if(entry.isSymbolicLink())throw fail('安装目录包含链接。');if(entry.isDirectory())await check(file);else{if(!entry.isFile())throw fail('安装目录包含非普通文件。');const rel=relative(spec.paths.installRoot,file).split(sep).join('/').toLowerCase();if(entry.name.startsWith(`.service-copy-${journal.id}-`)&&entry.name.endsWith('.tmp')){scratch.push(file);continue;}if(!allowed.has(rel)&&!extras.has(rel))throw fail('已有安装目录包含未归属本次部署的文件，未覆盖。');if(allowed.has(rel))existing.push({file,sha256:allowed.get(rel)});}}}
  await check(spec.paths.installRoot);
  await parallelFiles(existing,async item=>{signal?.throwIfAborted();await regular(item.file);if(hash(await readFile(item.file))!==item.sha256)throw fail('已有服务制品内容不同，不能覆盖升级。');});
  for(const file of scratch){await regular(file);await unlink(file);}
  await parallelFiles([...packageInfo.files,{path:'package-manifest.json',sha256:hash(packageInfo.bytes)}],async record=>{
    signal?.throwIfAborted();
    const target=join(spec.paths.installRoot,record.path);if(await regular(target,'file',true)){if(hash(await readFile(target))!==record.sha256)throw fail('目标制品已变化。');return;}
    await mkdir(dirname(target),{recursive:true,mode:0o700});await regular(dirname(target),'directory');
    const temporary=join(dirname(target),`.service-copy-${journal.id}-${randomUUID()}.tmp`);
    try{await copyFile(join(packageInfo.root,record.path),temporary,constants.COPYFILE_EXCL);if(hash(await readFile(temporary))!==record.sha256)throw fail('源制品在复制期间发生变化。');await link(temporary,target);}finally{await unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error;});}
  });
  signal?.throwIfAborted();
  await mkdir(dirname(spec.paths.wrapper),{recursive:true,mode:0o700});await regular(dirname(spec.paths.wrapper),'directory');
  for(const [target,bytes] of [[spec.paths.wrapper,await readFile(join(spec.paths.installRoot,'payload','service','WinSW-x64.exe'))],[spec.paths.xml,Buffer.from(spec.xml)]]){
    if(await regular(target,'file',true)){if(!Buffer.from(await readFile(target)).equals(bytes))throw fail('已有服务入口或 XML 不匹配，未覆盖。');}
    else await writeFile(target,bytes,{flag:'wx',mode:0o600});
  }
}
async function healthy(config){const response=await fetch(`http://127.0.0.1:${config.profile.internal.ports.api}/readyz`,{signal:AbortSignal.timeout(2000)});if(!response.ok)return false;const result=await response.json();return result.siteId===config.profile.internal.id&&result.environment===`native-${config.profile.deploymentId}`&&await identityHealth(config);}
async function status(spec,run){const result=await invoke({...powerShell(SCM_PROBE,{serviceId:spec.serviceId,wrapper:spec.paths.wrapper}),label:'查询 Windows 系统服务'},{run});const value=JSON.parse(result.stdout);if(value.schemaVersion!==1||typeof value.exists!=='boolean'||(value.exists&&value.owned!==true))throw fail('无法确认 SCM 服务归属。');return value;}
async function ready(config,spec,io,{signal,beforeAt,startedAt}={}){
  const deadline=Date.now()+30000;
  while(Date.now()<deadline){signal?.throwIfAborted();const service=await io.status(spec);const record=await io.readStatus(spec.paths.status).catch(()=>null);
    if(service.exists&&service.owned&&service.state==='Running'&&record?.state==='ready'&&(!startedAt||(record.at!==beforeAt&&Date.parse(record.at)>=startedAt))&&await io.healthy(config).catch(()=>false))return;
    if(record?.state==='failed'&&Date.parse(record.at)>=startedAt)throw fail('系统服务启动失败，未报告为就绪。');await io.delay(250,undefined,{signal});
  }throw fail('系统服务未在期限内通过就绪检查。');
}
function dependencies(options={}){const run=options.run??command;return {run,ownedRuntimeConfig,atomicJson,systemPeerTools,acquireLock:dataDir=>acquireStateLock(join(dataDir,'supervisor-lock')),probe:(spec,{signal}={})=>probe(spec,run,signal),status:spec=>status(spec,run),readStatus:json,healthy,delay,
  upgradeStatus:async(previous,next)=>{const result=await invoke(powerShell(UPGRADE_PROBE,{serviceId:previous.serviceId,previous:previous.paths.wrapper,next:next.paths.wrapper}),{run});const value=JSON.parse(result.stdout);if(value.schemaVersion!==1||!['previous','next'].includes(value.selected))throw fail('服务入口已被其他程序修改，未执行恢复。');return value;},
  permissions:(input,{signal}={})=>inspectWindowsServicePermissions(input,{probe:async()=>JSON.parse((await invoke({...buildWindowsServicePermissionInvocation(input),timeoutMs:180000},{run,signal})).stdout)}),...options};}

async function reusePreparedCode(config,spec,journal,io,{signal,onProgress}){
  const code=config.serviceCode;
  if(code?.schemaVersion!==1||code.installRoot!==spec.paths.installRoot||!/^[a-f0-9]{64}$/.test(code.packageDigest??''))throw fail('已准备服务的程序记录无效，未覆盖或升级。');
  if(journal?.schemaVersion!==1||journal.deploymentId!==spec.deploymentId||journal.packageDigest!==code.packageDigest||journal.installRoot!==spec.paths.installRoot
    ||!['code-ready','configured','registering','starting','ready','failed'].includes(journal.phase))throw fail('已有服务程序尚未完成准备，或恢复记录不匹配，未覆盖或升级。');
  for(const marker of spec.ownershipMarkers){const expected=JSON.parse(marker.content),owner=await optionalJson(marker.path);
    if(owner?.schemaVersion!==1||owner.deploymentId!==expected.deploymentId||owner.role!==expected.role)throw fail('已准备服务的目录归属记录不匹配，未执行复用。');}
  await onProgress('checking-permissions');signal?.throwIfAborted();
  const permission=await io.permissions({deploymentId:spec.deploymentId,installRoot:spec.paths.installRoot,stateRoot:spec.paths.stateRoot},{signal});
  if(permission?.status!=='passed')throw fail('已准备服务的目录权限验证未通过，未执行复用。');
  await onProgress('verifying-code');signal?.throwIfAborted();
  await verifyServicePackage({packageRoot:spec.paths.installRoot,manifestFile:join(spec.paths.installRoot,'package-manifest.json'),packageManifestDigest:code.packageDigest},{managedSpec:spec,signal});
  const networkConfigDir=join(spec.paths.installRoot,'managed-network');await regular(networkConfigDir,'directory');
  signal?.throwIfAborted();await onProgress('reused');signal?.throwIfAborted();
  return {installRoot:spec.paths.installRoot,networkConfigDir,wireguardDir:join(spec.paths.installRoot,'payload','wireguard'),dnsDir:join(spec.paths.installRoot,'payload','dns'),packageDigest:code.packageDigest,reused:true};
}

/** Stages protected code and the read-only tunnel configuration directory; never registers a service. */
export async function prepareServiceCode(configFile,{bundle,signal,onProgress=async()=>{},lockHeld=false,dependencies:overrides={}}={}){
  if(process.platform!=='win32')throw fail('受保护服务制品落位仅支持 Windows。');
  const io=dependencies(overrides),config=await io.ownedRuntimeConfig(configFile),spec=createSpec(config,io.programFiles);
  await onProgress('checking-target');signal?.throwIfAborted();
  verifyTarget(await io.probe(spec,{signal}));signal?.throwIfAborted();
  const hasPreparedCode=Object.hasOwn(config,'serviceCode');
  // A newer console may resume an older prepared deployment. Its protected
  // package remains pinned; resuming must never silently turn into an upgrade.
  if(!hasPreparedCode){await onProgress('verifying-code');signal?.throwIfAborted();}
  const packageInfo=hasPreparedCode?null:await verifyServicePackage(bundle,{signal});let unlock;
  try{
    if(!lockHeld)unlock=await io.acquireLock(spec.paths.stateRoot);
    const previous=await io.readStatus(spec.paths.status).catch(error=>{if(error.code==='ENOENT')return null;throw error;});if(previous&&previous.state!=='stopped')throw fail('请先停止本机服务，并确认已停止。');
    await onProgress('checking-target');signal?.throwIfAborted();
    const target=await io.probe(spec,{signal});verifyTarget(target);if(target.service?.exists&&target.service.state!=='Stopped')throw fail('已有系统服务尚未停止。');
    const journalFile=join(spec.paths.stateRoot,'service-install-journal.json');let journal=await optionalJson(journalFile);
    if(hasPreparedCode)return await reusePreparedCode(config,spec,journal,io,{signal,onProgress});
    if(journal&&(journal.schemaVersion!==1||journal.deploymentId!==spec.deploymentId||journal.packageDigest!==packageInfo.digest||journal.installRoot!==spec.paths.installRoot))throw fail('已有服务恢复记录对应其他制品，未覆盖。');
    journal??={schemaVersion:1,id:randomUUID(),deploymentId:spec.deploymentId,packageDigest:packageInfo.digest,installRoot:spec.paths.installRoot,phase:'verified',createdAt:new Date().toISOString()};await io.atomicJson(journalFile,journal);
    await mkdir(spec.paths.installRoot,{recursive:false,mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error;});await regular(spec.paths.installRoot,'directory');
    for(const marker of spec.ownershipMarkers)await assertMarker(marker.path,JSON.parse(marker.content));
    await onProgress('copying');await copyPackage(packageInfo,spec,journal,signal);
    const networkConfigDir=join(spec.paths.installRoot,'managed-network');await mkdir(networkConfigDir,{recursive:true,mode:0o700});await regular(networkConfigDir,'directory');
    await onProgress('permissions');await invoke({...spec.acl.invocation,label:'设置服务专属目录权限',timeoutMs:180000},{signal,run:io.run});
    await onProgress('checking-permissions');signal?.throwIfAborted();
    const permission=await io.permissions({deploymentId:spec.deploymentId,installRoot:spec.paths.installRoot,stateRoot:spec.paths.stateRoot},{signal});if(permission.status!=='passed')throw fail('服务目录权限验证未通过，未注册服务。');
    // Verify again after the DACL is fixed: previously writable files must not win a copy/ACL race.
    await onProgress('verifying-code');signal?.throwIfAborted();
    await verifyServicePackage({packageRoot:spec.paths.installRoot,manifestFile:join(spec.paths.installRoot,'package-manifest.json'),packageManifestDigest:packageInfo.digest},{managedSpec:spec,signal});
    config.serviceCode={schemaVersion:1,installRoot:spec.paths.installRoot,packageDigest:packageInfo.digest};await io.atomicJson(configFile,config);
    await io.atomicJson(journalFile,{...journal,phase:'code-ready',updatedAt:new Date().toISOString()});
    return {installRoot:spec.paths.installRoot,networkConfigDir,wireguardDir:join(spec.paths.installRoot,'payload','wireguard'),dnsDir:join(spec.paths.installRoot,'payload','dns'),packageDigest:packageInfo.digest};
  }finally{if(unlock)await unlock();}
}

/** Copies only the fixed package, changes only owned roots, then registers an unprivileged persistent service. */
export async function installWindowsService(configFile,{bundle,signal,onProgress=async()=>{},dependencies:overrides={}}={}){
  if(process.platform!=='win32')throw fail('系统服务安装仅支持 Windows。');
  await prepareServiceCode(configFile,{bundle,signal,onProgress,dependencies:overrides});
  const io=dependencies(overrides),config=await io.ownedRuntimeConfig(configFile),spec=createSpec(config,io.programFiles),packageInfo={digest:config.serviceCode.packageDigest};
  verifyTarget(await io.probe(spec,{signal}));signal?.throwIfAborted();
  const journalFile=join(spec.paths.stateRoot,'service-install-journal.json');let journal=await optionalJson(journalFile),unlock,installedHere=false;
  if(journal&&(journal.schemaVersion!==1||journal.deploymentId!==spec.deploymentId||journal.packageDigest!==packageInfo.digest||journal.installRoot!==spec.paths.installRoot))throw fail('已有服务安装恢复记录对应其他制品，未覆盖。');
  if(!journal){journal={schemaVersion:1,id:randomUUID(),deploymentId:spec.deploymentId,packageDigest:packageInfo.digest,installRoot:spec.paths.installRoot,phase:'verified',createdAt:new Date().toISOString()};}
  const mark=async phase=>{journal={...journal,phase,updatedAt:new Date().toISOString()};await io.atomicJson(journalFile,journal);await onProgress(phase);signal?.throwIfAborted();};
  try{
    unlock=await io.acquireLock(spec.paths.stateRoot);const previous=await io.readStatus(spec.paths.status).catch(error=>{if(error.code==='ENOENT')return null;throw error;});if(previous&&previous.state!=='stopped')throw fail('请先停止本机服务，并确认已停止。');
    const target=await io.probe(spec,{signal});verifyTarget(target);if(target.service?.exists&&target.service.state!=='Stopped')throw fail('已有系统服务尚未停止。');
    await io.atomicJson(journalFile,journal);
    config.coreDir=join(spec.paths.installRoot,'payload','core');config.postgresDir=join(spec.paths.installRoot,'payload','postgresql');if(config.siteNetwork){config.siteNetwork.dnsExecutable=join(spec.paths.installRoot,'payload','dns','coredns.exe');config.siteNetwork.sshPath=(await io.systemPeerTools()).sshPath;}
    config.serviceInstall={schemaVersion:1,serviceId:spec.serviceId,installRoot:spec.paths.installRoot,packageDigest:packageInfo.digest,installedAt:new Date().toISOString()};
    if(await regular(join(spec.paths.installRoot,'runtime','qp-gateway.exe'),'file',true))await configureGatewayFirewall(config,{signal,run:io.run});
    await io.atomicJson(configFile,config);await mark('configured');await unlock();unlock=null;
    if(!target.service?.exists){await mark('registering');installedHere=true;await invoke(spec.commands.install,{signal,run:io.run});}
    await mark('starting');const before=await io.readStatus(spec.paths.status).catch(()=>null),startedAt=Date.now();await invoke(spec.commands.start,{signal,run:io.run});
    await ready(config,spec,io,{signal,beforeAt:before?.at,startedAt});await mark('ready');
    return safeResult(spec,'service-ready');
  }catch(error){
    if(installedHere||journal.phase==='starting')try{const current=await io.status(spec);if(current.exists&&current.owned)await invoke(spec.commands.stop,{run:io.run});}catch{/* Preserve the explicit partial installation record. */}
    await io.atomicJson(journalFile,{...journal,phase:'failed',failedAt:new Date().toISOString(),partialChangesRetained:true});
    throw error;
  }finally{if(unlock)await unlock();}
}

/** Explicit QP runtime upgrade. Business processes, database files and the installed tunnel remain in place. */
export async function upgradeWindowsRuntime(configFile,{bundle,signal,onProgress=async()=>{},dependencies:overrides={}}={}) {
 if(process.platform!=='win32')throw fail('此网关更新入口仅支持 Windows 系统服务。');
 const io=dependencies(overrides),initial=await io.ownedRuntimeConfig(configFile),root=initial.profile.internal.dataDir;
 const unlock=await acquireStateLock(join(root,'service-upgrade-lock'));
 const journalFile=join(root,'service-upgrade-journal.json'),backupFile=join(root,'service-upgrade-runtime.json');
 const setBinary=async(spec)=>invoke({...powerShell(UPDATE_SERVICE,{serviceId:spec.serviceId,wrapper:spec.paths.wrapper}),label:'更新 QP Tunnel 服务入口'},{run:io.run});
 let stopped=false,switched=false,oldConfig,oldSpec,newSpec,journal;
 try {
  journal=await optionalJson(journalFile);
  if(journal&&!['ready','rolled-back'].includes(journal.phase)) {
   await onProgress('recovering-upgrade');
   const previous=await optionalJson(backupFile);
   if(journal.schemaVersion!==1||journal.deploymentId!==initial.profile.deploymentId||!previous||JSON.stringify(previous.profile)!==JSON.stringify(initial.profile)
     ||previous.serviceInstall?.packageDigest!==journal.oldDigest||previous.serviceCode?.installRoot!==journal.oldRoot)throw fail('上次更新恢复记录不匹配，请先导出诊断。');
   const previousSpec=createSpec(previous,io.programFiles),nextConfig={...previous,serviceCode:{schemaVersion:1,installRoot:journal.newRoot,packageDigest:journal.newDigest}},nextSpec=createSpec(nextConfig,io.programFiles);
   await verifyServicePackage({packageRoot:previousSpec.paths.installRoot,manifestFile:join(previousSpec.paths.installRoot,'package-manifest.json'),packageManifestDigest:journal.oldDigest},{managedSpec:previousSpec});
   const actual=await io.upgradeStatus(previousSpec,nextSpec);
   const current=actual.selected==='previous'?previousSpec:nextSpec;
   if(actual.selected==='next')await verifyServicePackage({packageRoot:nextSpec.paths.installRoot,manifestFile:join(nextSpec.paths.installRoot,'package-manifest.json'),packageManifestDigest:journal.newDigest},{managedSpec:nextSpec});
   if(actual.state!=='Stopped')await invoke(current.commands.stop,{run:io.run});
   const state=await io.status(current);if(state.state!=='Stopped')throw fail('更新恢复未能确认系统服务停止。');
   await io.atomicJson(configFile,previous);await setBinary(previousSpec);
   if(await regular(join(previousSpec.paths.installRoot,'runtime','qp-gateway.exe'),'file',true))await configureGatewayFirewall(previous,{previousRoot:nextSpec.paths.installRoot,run:io.run});
   const before=await io.readStatus(previousSpec.paths.status).catch(()=>null),startedAt=Date.now();
   await invoke(previousSpec.commands.start,{run:io.run});await ready(previous,previousSpec,io,{beforeAt:before?.at,startedAt});
   await io.atomicJson(join(root,'service-install-journal.json'),{schemaVersion:1,id:journal.id,deploymentId:previousSpec.deploymentId,packageDigest:journal.oldDigest,installRoot:previousSpec.paths.installRoot,phase:'ready',updatedAt:new Date().toISOString()});
   await io.atomicJson(journalFile,{...journal,phase:'rolled-back',updatedAt:new Date().toISOString()});
  }
  ({config:oldConfig,spec:oldSpec}=await installedContext(configFile,io));verifyTarget(await io.probe(oldSpec,{signal}));
  await verifyServicePackage({packageRoot:oldSpec.paths.installRoot,manifestFile:join(oldSpec.paths.installRoot,'package-manifest.json'),packageManifestDigest:oldConfig.serviceInstall.packageDigest},{managedSpec:oldSpec,signal});
  await onProgress('verifying-code');const packageInfo=await verifyServicePackage(bundle,{signal});
  if(!packageInfo.files.some(item=>item.path==='runtime/qp-gateway.exe')||!packageInfo.files.some(item=>item.path==='packages/launcher-runtime/src/native-services-api.mjs'))throw fail('当前运行包未包含内置网关，请重新创建开发快照。');
  if(packageInfo.digest===oldConfig.serviceInstall.packageDigest) {await configureGatewayFirewall(oldConfig,{signal,run:io.run});return {...safeResult(oldSpec,'runtime-upgraded'),reused:true};}
  const base=join(io.programFiles||process.env.ProgramFiles||'C:\\Program Files',`QPJoyLauncher-${hash(oldConfig.profile.deploymentId).slice(0,16)}`);
  const next=structuredClone(oldConfig);next.serviceCode={schemaVersion:1,installRoot:base+'-v-'+packageInfo.digest.slice(0,16),packageDigest:packageInfo.digest};newSpec=createSpec(next,io.programFiles);
  // Inspect the new directory while requiring the currently registered wrapper to remain owned.
  verifyTarget(await io.probe({...newSpec,paths:{...newSpec.paths,wrapper:oldSpec.paths.wrapper}},{signal}));
  journal={schemaVersion:1,id:randomUUID(),deploymentId:oldConfig.profile.deploymentId,oldRoot:oldSpec.paths.installRoot,oldDigest:oldConfig.serviceInstall.packageDigest,newRoot:newSpec.paths.installRoot,newDigest:packageInfo.digest,phase:'staging',createdAt:new Date().toISOString()};
  await io.atomicJson(backupFile,oldConfig);await io.atomicJson(journalFile,journal);
  const mark=async phase=>{journal={...journal,phase,updatedAt:new Date().toISOString()};await io.atomicJson(journalFile,journal);await onProgress(phase);};
  await mkdir(newSpec.paths.installRoot,{recursive:false,mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error;});await regular(newSpec.paths.installRoot,'directory');
  await assertMarker(newSpec.ownershipMarkers[0].path,JSON.parse(newSpec.ownershipMarkers[0].content));
  await onProgress('copying');await copyPackage(packageInfo,newSpec,journal,signal);await mkdir(join(newSpec.paths.installRoot,'managed-network'),{recursive:true,mode:0o700});
  await mark('stopping');const service=await io.status(oldSpec);if(!service.exists||!service.owned)throw fail('系统服务不再属于本部署。');
  if(service.state!=='Stopped')await invoke(oldSpec.commands.stop,{signal,run:io.run});
  if((await io.status(oldSpec)).state!=='Stopped'||(await io.readStatus(oldSpec.paths.status)).state!=='stopped')throw fail('更新尚未确认旧服务停止。');stopped=true;
  await mark('permissions');
  await invoke({...newSpec.acl.invocation,label:'设置新版本服务目录权限',timeoutMs:180000},{signal,run:io.run});
  await mark('checking-permissions');
  const permission=await io.permissions({deploymentId:newSpec.deploymentId,installRoot:newSpec.paths.installRoot,stateRoot:newSpec.paths.stateRoot},{signal});
  if(!stagedUpgradePermissionsPassed(permission,await io.status(oldSpec)))throw fail('新版本目录权限或旧服务归属验证失败。');
  await mark('verifying-code');await verifyServicePackage({packageRoot:newSpec.paths.installRoot,manifestFile:join(newSpec.paths.installRoot,'package-manifest.json'),packageManifestDigest:packageInfo.digest},{managedSpec:newSpec,signal});
  next.coreDir=join(newSpec.paths.installRoot,'payload','core');next.postgresDir=join(newSpec.paths.installRoot,'payload','postgresql');
  if(next.siteNetwork)next.siteNetwork.dnsExecutable=join(newSpec.paths.installRoot,'payload','dns','coredns.exe');
  next.serviceInstall={...oldConfig.serviceInstall,installRoot:newSpec.paths.installRoot,packageDigest:packageInfo.digest,updatedAt:new Date().toISOString()};
  await mark('configuring-firewall');await configureGatewayFirewall(next,{previousRoot:oldSpec.paths.installRoot,signal,run:io.run});
  await mark('switching');switched=true;await io.atomicJson(configFile,next);await setBinary(newSpec);
  await mark('starting');const before=await io.readStatus(newSpec.paths.status).catch(()=>null),startedAt=Date.now();
  await invoke(newSpec.commands.start,{signal,run:io.run});await ready(next,newSpec,io,{signal,beforeAt:before?.at,startedAt});
  await io.atomicJson(join(root,'service-install-journal.json'),{schemaVersion:1,id:journal.id,deploymentId:newSpec.deploymentId,packageDigest:packageInfo.digest,installRoot:newSpec.paths.installRoot,phase:'ready',updatedAt:new Date().toISOString()});
  await mark('ready');return safeResult(newSpec,'runtime-upgraded');
 }catch(error){
  if(stopped&&oldConfig&&oldSpec){
   try {
    if(switched){const actual=await io.upgradeStatus(oldSpec,newSpec);const selected=actual.selected==='previous'?oldSpec:newSpec;if(actual.state!=='Stopped')await invoke(selected.commands.stop,{run:io.run});}
    await io.atomicJson(configFile,oldConfig);await setBinary(oldSpec);
    if(await regular(join(oldSpec.paths.installRoot,'runtime','qp-gateway.exe'),'file',true))await configureGatewayFirewall(oldConfig,{previousRoot:newSpec.paths.installRoot,run:io.run});
    const before=await io.readStatus(oldSpec.paths.status).catch(()=>null),startedAt=Date.now();await invoke(oldSpec.commands.start,{run:io.run});await ready(oldConfig,oldSpec,io,{beforeAt:before?.at,startedAt});
    await io.atomicJson(join(root,'service-install-journal.json'),{schemaVersion:1,id:journal.id,deploymentId:oldSpec.deploymentId,packageDigest:oldConfig.serviceInstall.packageDigest,installRoot:oldSpec.paths.installRoot,phase:'ready',updatedAt:new Date().toISOString()});
    await io.atomicJson(journalFile,{...journal,phase:'rolled-back',updatedAt:new Date().toISOString()});
   }catch{throw fail('更新未完成，旧版本恢复尚未确认。请保留数据并重试网关更新以恢复。');}
  }
  throw error;
 }finally{await unlock();}
}
const UPDATE_SERVICE=String.raw`$ErrorActionPreference='Stop';[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);$v=[Console]::In.ReadToEnd()|ConvertFrom-Json
$s=Get-CimInstance Win32_Service -Filter ("Name='"+$v.serviceId+"'");if(-not $s -or $s.State -ne 'Stopped' -or $s.StartName -ne 'NT AUTHORITY\LocalService'){throw 'Owned service must be stopped'}
$result=Invoke-CimMethod -InputObject $s -MethodName Change -Arguments @{PathName=('"'+$v.wrapper+'"')};if($result.ReturnValue -ne 0){throw 'Service update failed'}
`;
const UPGRADE_PROBE=String.raw`$ErrorActionPreference='Stop';[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$r=[Console]::In.ReadToEnd()|ConvertFrom-Json
$s=Get-CimInstance Win32_Service -Filter ("Name='"+$r.serviceId+"'");$selected='foreign'
if($s -and $s.StartName -eq 'NT AUTHORITY\LocalService' -and $s.StartMode -eq 'Auto'){if($s.PathName -eq ('"'+$r.previous+'"')){$selected='previous'}elseif($s.PathName -eq ('"'+$r.next+'"')){$selected='next'}}
@{schemaVersion=1;selected=$selected;state=if($s){$s.State}else{'NotInstalled'}}|ConvertTo-Json -Compress`;

async function installedContext(configFile,io){
  const config=await io.ownedRuntimeConfig(configFile),record=config.serviceInstall;if(record?.schemaVersion!==1)throw fail('系统服务尚未准备。');
  const spec=createSpec(config,io.programFiles);
  if(record.serviceId!==spec.serviceId||record.installRoot!==spec.paths.installRoot||!/^[a-f0-9]{64}$/.test(record.packageDigest??'')||!same(config.coreDir,join(spec.paths.installRoot,'payload','core'))||!same(config.postgresDir,join(spec.paths.installRoot,'payload','postgresql'))||(config.siteNetwork&&!same(config.siteNetwork.dnsExecutable,join(spec.paths.installRoot,'payload','dns','coredns.exe'))))throw fail('系统服务安装记录与固定路径不符。');
  for(const [role,directory] of [['install',spec.paths.installRoot],['state',spec.paths.stateRoot]]){const owner=await optionalJson(join(directory,'.launcher-service-owner.json'));if(owner?.schemaVersion!==1||owner?.deploymentId!==spec.deploymentId||owner?.role!==role)throw fail('系统服务目录归属不符。');}
  return {config,spec};
}
export async function inspectInstalledWindowsService(configFile,{dependencies:overrides={}}={}){const io=dependencies(overrides),{config,spec}=await installedContext(configFile,io),service=await io.status(spec),record=await io.readStatus(spec.paths.status).catch(()=>null);return {installed:service.exists,owned:service.owned===true,state:service.state??'Unknown',ready:service.exists&&service.owned&&service.state==='Running'&&record?.state==='ready',serviceId:spec.serviceId,runsWithoutGui:service.exists&&service.owned,h2iReady:false};}
export async function controlWindowsService(configFile,action,{signal,dependencies:overrides={}}={}){if(!['start','stop'].includes(action))throw fail('不支持此系统服务动作。');const io=dependencies(overrides),{config,spec}=await installedContext(configFile,io);verifyTarget(await io.probe(spec));await verifyServicePackage({packageRoot:spec.paths.installRoot,manifestFile:join(spec.paths.installRoot,'package-manifest.json'),packageManifestDigest:config.serviceInstall.packageDigest},{managedSpec:spec,signal});const service=await io.status(spec);if(!service.exists||!service.owned)throw fail('系统服务未注册或归属不明。');
  if(action==='start'){if(service.state==='Running'){await ready(config,spec,io,{signal});return safeResult(spec,'service-ready');}const before=await io.readStatus(spec.paths.status).catch(()=>null),startedAt=Date.now();await invoke(spec.commands.start,{signal,run:io.run});await ready(config,spec,io,{signal,beforeAt:before?.at,startedAt});return safeResult(spec,'service-ready');}
  if(service.state!=='Stopped')await invoke(spec.commands.stop,{signal,run:io.run});const after=await io.status(spec),record=await io.readStatus(spec.paths.status);if(after.state!=='Stopped'||record?.state!=='stopped')throw fail('系统服务尚未确认停止。');return safeResult(spec,'service-stopped');
}

const SCM_PROBE=String.raw`$ErrorActionPreference='Stop';[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$r=[Console]::In.ReadToEnd()|ConvertFrom-Json;$s=Get-CimInstance Win32_Service -Filter ("Name='"+$r.serviceId+"'");@{schemaVersion=1;exists=[bool]$s;owned=(!$s -or ($s.PathName -eq ('"'+$r.wrapper+'"') -and $s.StartName -eq 'NT AUTHORITY\LocalService' -and $s.StartMode -eq 'Auto'));state=if($s){$s.State}else{'NotInstalled'}}|ConvertTo-Json -Compress`;
const TARGET_PROBE=String.raw`
$ErrorActionPreference='Stop';[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$r=[Console]::In.ReadToEnd()|ConvertFrom-Json;$problems=[Collections.Generic.List[string]]::new();$trusted=@('S-1-5-18','S-1-5-32-544','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
$principal=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent());$elevated=$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if(-not $elevated){@{schemaVersion=1;elevated=$false;problems=@();service=@{exists=$false;owned=$true;state='Unknown'}}|ConvertTo-Json -Depth 4 -Compress;exit 0}
${WINDOWS_FILE_INSPECTION}
$programFiles=[Environment]::GetFolderPath('ProgramFiles');if([IO.Path]::GetDirectoryName($r.installRoot) -ne $programFiles){$problems.Add('install-root-location')}
foreach($root in @($r.installRoot,$r.stateRoot)){
 $ancestor=[IO.Path]::GetDirectoryName($root)
 while($ancestor){$item=[QpServiceFiles]::Inspect($ancestor);$acl=[QpServiceFiles]::ReadAcl($ancestor,$item.Directory);if($item.Linked){$problems.Add('ancestor-link')};if($trusted -notcontains $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value){$problems.Add('ancestor-owner')};foreach($ace in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])){if($ace.AccessControlType -eq 'Allow' -and -not ($ace.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly)){$sid=$ace.IdentityReference.Value;if($trusted -notcontains $sid -and ([int64]$ace.FileSystemRights -band 852032)){$problems.Add('replaceable-ancestor')}}};$ancestor=[IO.Path]::GetDirectoryName($ancestor)}
 if(Test-Path -LiteralPath $root){$scan=[QpServiceFiles]::Scan($root,$false,$false,50000);foreach($problem in $scan.Problems){$problems.Add($problem)}
  $marker=Join-Path $root '.launcher-service-owner.json';if(Test-Path -LiteralPath $marker){$owner=Get-Content -LiteralPath $marker -Raw|ConvertFrom-Json;$role=if($root -eq $r.installRoot){'install'}else{'state'};if($owner.schemaVersion -ne 1 -or $owner.deploymentId -ne $r.deploymentId -or $owner.role -ne $role){$problems.Add('foreign-service-owner')}}elseif($root -eq $r.installRoot -and @(Get-ChildItem -LiteralPath $root -Force).Count){$problems.Add('unowned-install-root')}
 }
}
$owner=Get-Content -LiteralPath (Join-Path $r.stateRoot 'runtime-owner.json') -Raw|ConvertFrom-Json;if($owner.schemaVersion -ne 1 -or $owner.deploymentId -ne $r.deploymentId){$problems.Add('foreign-runtime-owner')}
$s=Get-CimInstance Win32_Service -Filter ("Name='"+$r.serviceId+"'")
@{schemaVersion=1;elevated=$elevated;problems=@($problems.ToArray());service=@{exists=[bool]$s;owned=(!$s -or ($s.PathName -eq ('"'+$r.wrapper+'"') -and $s.StartName -eq 'NT AUTHORITY\LocalService' -and $s.StartMode -eq 'Auto'));state=if($s){$s.State}else{'NotInstalled'}}}|ConvertTo-Json -Depth 4 -Compress
`;
