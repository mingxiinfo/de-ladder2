import { readFile, writeFile, mkdir, copyFile, realpath, readdir, lstat, link, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve, join, relative, isAbsolute, dirname, basename, sep } from 'node:path';
import { createHash, createHmac, randomBytes, randomUUID, generateKeyPairSync } from 'node:crypto';
import { validateProfile } from '../../launcher-bootstrap/src/profile.mjs';
import { claimDirectory, json, atomicJson, privateDirectory } from './io.mjs';
import { ensurePki } from './pki.mjs';
import { parallelFiles } from './parallel.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const samePath=(left,right)=>process.platform==='win32'?left.toLowerCase()===right.toLowerCase():left===right;
const stable=value=>JSON.stringify(value,(_key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.entries(item).sort(([a],[b])=>a.localeCompare(b))):item);
const inside=(root,path)=>{const rel=relative(root,path);return rel===''||(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith(`..${sep}`));};
const validRelative=path=>typeof path==='string'&&path&&!isAbsolute(path)&&!path.includes('\\')&&!path.includes(':')&&path.split('/').every(part=>part&&part!=='.'&&part!=='..');
const envContent='# No inherited deployment configuration.\n';

async function regularFile(path) {
  const details=await lstat(path);
  if(!details.isFile()||details.isSymbolicLink()||!samePath(await realpath(path),resolve(path)))throw new Error('运行材料包含链接或非普通文件。');
  return readFile(path);
}
async function optionalJson(path) {
  try{return JSON.parse(await regularFile(path));}catch(error){if(error.code==='ENOENT')return null;throw error;}
}
async function fileInventory(directory) {
  const root=await realpath(resolve(directory)),files=[],paths=[];
  async function visit(path) {
    if(!samePath(await realpath(path),path))throw new Error('运行制品目录不能包含链接。');
    for(const entry of await readdir(path,{withFileTypes:true})) {
      const child=join(path,entry.name);
      if(entry.isSymbolicLink())throw new Error('运行制品目录不能包含链接。');
      if(entry.isDirectory())await visit(child);
      else if(entry.isFile())paths.push(child);
      else throw new Error('运行制品包含不支持的文件类型。');
    }
  }
  await visit(root);
  await parallelFiles(paths,async child=>files.push({path:relative(root,child).split(sep).join('/'),sha256:hash(await regularFile(child))}));
  return files.sort((a,b)=>a.path.localeCompare(b.path));
}

// Publish a complete file without replacing an existing one. Hard-linking the
// same-directory temporary makes first creation atomic, including on Windows.
async function publishOnce(path,content,io) {
  const temporary=join(dirname(path),`.prepare-${randomUUID()}.tmp`);
  try {
    await io.writeFile(temporary,content,{flag:'wx',mode:0o600});
    try{await link(temporary,path);return true;}catch(error){if(error.code==='EEXIST')return false;throw error;}
  } finally {await unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error;});}
}
async function ensureContent(path,content,io) {
  let existing;
  try{existing=await regularFile(path);}catch(error){if(error.code!=='ENOENT')throw error;}
  if(!existing) {
    await publishOnce(path,content,io);
    existing=await regularFile(path);
  }
  if(!existing.equals(Buffer.from(content)))throw new Error(`已有初始化文件内容不符，未覆盖：${basename(path)}`);
}

async function copyInventory(source,target,files,journal,io) {
  await mkdir(target,{recursive:true,mode:0o700});
  if(!samePath(await realpath(target),target))throw new Error('安装目标被重定向。');
  const expected=new Map(files.map(file=>[file.path,file.sha256]));
  async function checkExisting(directory) {
    for(const entry of await readdir(directory,{withFileTypes:true})) {
      const path=join(directory,entry.name);
      if(entry.isSymbolicLink()||!samePath(await realpath(path),path))throw new Error('安装目标包含链接。');
      if(entry.isDirectory())await checkExisting(path);
      else {
        const rel=relative(target,path).split(sep).join('/');
        // Only scratch files bearing this protected journal's random ID are owned.
        if(entry.isFile()&&entry.name.startsWith(`.prepare-${journal.id}-`)&&/\.tmp$/.test(entry.name)) {await unlink(path);continue;}
        if(!entry.isFile()||!expected.has(rel)||hash(await regularFile(path))!==expected.get(rel))throw new Error(`已有制品文件不属于本次初始化或摘要不符，未覆盖：${rel}`);
      }
    }
  }
  await checkExisting(target);
  await parallelFiles(files,async file=>{
    const destination=join(target,file.path);
    try {if(hash(await regularFile(destination))!==file.sha256)throw new Error('已有制品摘要不符。');return;}
    catch(error){if(error.code!=='ENOENT')throw error;}
    await mkdir(dirname(destination),{recursive:true,mode:0o700});
    if(!samePath(await realpath(dirname(destination)),dirname(destination)))throw new Error('安装目标被重定向。');
    const temporary=join(dirname(destination),`.prepare-${journal.id}-${randomUUID()}.tmp`);
    try {
      await io.copyFile(join(source,file.path),temporary,constants.COPYFILE_EXCL);
      if(hash(await regularFile(temporary))!==file.sha256)throw new Error('源制品在复制期间变化。');
      try{await link(temporary,destination);}catch(error){if(error.code!=='EEXIST')throw error;}
      if(hash(await regularFile(destination))!==file.sha256)throw new Error('安装制品摘要不一致。');
    } finally {await unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error;});}
  });
}

export async function verifyCore(directory) {
  const root=await realpath(resolve(directory));
  const manifest=await json(join(root,'core-manifest.json'));
  if(manifest.schemaVersion!==1 || manifest.kind!=='launcher-core-runtime' || !Array.isArray(manifest.files))throw new Error('Core 不是已验证的独立运行制品。');
  const seen=new Set();
  for(const file of manifest.files) {
    const path=resolve(root,file.path);
    if(!validRelative(file.path)||!inside(root,path)||seen.has(file.path)||!/^[a-f0-9]{64}$/.test(file.sha256))throw new Error('Core 清单路径无效。');
    seen.add(file.path);
  }
  await parallelFiles(manifest.files,async file=>{if(hash(await regularFile(resolve(root,file.path)))!==file.sha256)throw new Error(`Core 文件摘要不一致：${file.path}`);});
  for(const key of ['core','identityRepository','identityServer','admin'])if(!manifest.entrypoints?.[key])throw new Error('Core 缺少运行入口。');
  return manifest;
}
export async function prepareRuntime({profile:input,coreDir,postgresDir,adminAccount,adminPassword,copyArtifacts=true},dependencies={}) {
  // Narrow dependency injection lets tests simulate disk failures without starting services.
  const io={writeFile,copyFile,ensurePki,privateDirectory,claimDirectory,atomicJson,...dependencies};
  const checked=validateProfile(input);
  if(!checked.valid)throw new Error('部署配置无效，先在控制台校验。');
  const profile=checked.profile;
  if(typeof copyArtifacts!=='boolean')throw new Error('制品复制模式必须为布尔值。');
  if(profile.internal.runtime!=='native')throw new Error('此原生运行入口不用于 Docker。');
  if(({win32:'windows',linux:'linux',darwin:'macos'})[process.platform]!==profile.internal.os)throw new Error('运行目标系统与当前机器不一致。');
  if(!['private-ca','letsencrypt'].includes(profile.access.tls.mode))throw new Error('当前原生初始化支持部署专属 CA 或公网域名自动证书。');
  if(typeof adminAccount!=='string'||!/^[a-zA-Z][a-zA-Z0-9_.-]{2,63}$/.test(adminAccount))throw new Error('管理员账号需为 3–64 位字母、数字、点、下划线或连字符。');
  if(typeof adminPassword!=='string'||adminPassword.length<8||adminPassword.length>128)throw new Error('初始管理员密码需为 8–128 位。');
  const sourceCore=await realpath(resolve(coreDir)),sourcePostgres=await realpath(resolve(postgresDir));
  if(process.platform==='win32'&&!copyArtifacts&&/[^\x20-\x7e]/.test(sourcePostgres))throw new Error('Windows 开发引用模式的 PostgreSQL 必须位于英文路径（ASCII，可含空格），或改用复制制品模式。');
  const manifest=await verifyCore(sourceCore);
  const manifestBytes=await regularFile(join(sourceCore,'core-manifest.json'));
  const coreHash=hash(manifestBytes);
  const postgresFiles=await fileInventory(sourcePostgres),postgresHash=hash(stable(postgresFiles));
  for(const name of ['initdb','postgres','pg_ctl','psql','createdb'])if(!postgresFiles.some(file=>file.path===`bin/${name}${process.platform==='win32'?'.exe':''}`))throw new Error('PostgreSQL 制品缺少必要程序。');
  const dataDir=resolve(profile.internal.dataDir);
  if(inside(dataDir,sourceCore)||inside(dataDir,sourcePostgres)||inside(sourceCore,dataDir)||inside(sourcePostgres,dataDir))throw new Error('源制品目录不能与部署数据目录重叠。');
  await io.claimDirectory(dataDir,profile.deploymentId);
  if(!samePath(await realpath(dataDir),dataDir))throw new Error('部署数据目录被重定向。');
  const configFile=join(dataDir,'runtime.json');
  const plan={schemaVersion:1,profile,coreHash,postgresHash,adminAccount,copyArtifacts,
    ...(copyArtifacts?{}:{sourceCore,sourcePostgres})};
  const planHash=hash(stable(plan));
  const existing=await optionalJson(configFile);
  if(existing) {
    if(stable(existing.profile)!==stable(profile)||existing.secrets?.adminAccount!==adminAccount
      ||existing.artifactMode!==(copyArtifacts?'installed':'development-reference'))throw new Error('已有部署配置不同，需生成变更计划后应用。');
    if(existing.preparation?.planHash&&existing.preparation.planHash!==planHash)throw new Error('已有部署制品不同，需生成变更计划后应用。');
    await verifyCore(existing.coreDir);
    if(hash(await regularFile(join(existing.coreDir,'core-manifest.json')))!==coreHash
      ||hash(stable(await fileInventory(existing.postgresDir)))!==postgresHash)throw new Error('已有部署制品不同，需生成变更计划后应用。');
    if(copyArtifacts) {
      const expected=[...manifest.files,{path:'core-manifest.json',sha256:coreHash}].sort((a,b)=>a.path.localeCompare(b.path));
      if(stable(await fileInventory(existing.coreDir))!==stable(expected))throw new Error('已安装 Core 包含非清单文件，未修改。');
    }
    return {configFile,existing:true};
  }
  const secretsDir=join(dataDir,'secrets');
  await io.privateDirectory(secretsDir);
  if(!samePath(await realpath(secretsDir),secretsDir))throw new Error('部署秘密目录被重定向。');
  const journalFile=join(secretsDir,'prepare-journal.json');
  let journal=await optionalJson(journalFile);
  if(!journal) {
    // Do not adopt material left by an older, unjournaled initialization.
    for(const path of [join(secretsDir,'initial-admin.json'),join(dataDir,'runtime.env')]) {
      try{await lstat(path);throw new Error('存在未关联恢复记录的初始化材料，请保留并核对。');}catch(error){if(error.code!=='ENOENT')throw error;}
    }
    const pair=generateKeyPairSync('rsa',{modulusLength:2048});
    const jwk={...pair.privateKey.export({format:'jwk'}),kid:randomUUID(),use:'sig',alg:'RS256'};
    const token=()=>randomBytes(32).toString('base64url');
    const secrets={databasePassword:token(),opsToken:token(),clientSecret:token(),cookieKeys:[token(),token()],jwks:{keys:[jwk]},adminUserId:`usr_${randomUUID().replaceAll('-','')}`,adminAccount};
    const candidate={schemaVersion:1,id:randomUUID(),planHash,plan,secrets,createdAt:new Date().toISOString(),
      passwordProof:createHmac('sha256',secrets.opsToken).update(adminPassword).digest('hex')};
    await publishOnce(journalFile,JSON.stringify(candidate,null,2)+'\n',io);
    journal=await optionalJson(journalFile);
  }
  if(journal?.schemaVersion!==1||journal.planHash!==planHash||stable(journal.plan)!==stable(plan)
    ||!/^[a-f0-9-]{36}$/.test(journal.id)||journal.secrets?.adminAccount!==adminAccount
    ||!['databasePassword','opsToken','clientSecret','adminUserId'].every(key=>typeof journal.secrets?.[key]==='string'&&journal.secrets[key])
    ||!Array.isArray(journal.secrets?.cookieKeys)||journal.secrets.cookieKeys.length!==2||journal.secrets.cookieKeys.some(value=>typeof value!=='string'||!value)
    ||!Array.isArray(journal.secrets?.jwks?.keys)||journal.secrets.jwks.keys.length!==1||!Number.isFinite(Date.parse(journal.createdAt)))throw new Error('初始化恢复记录与本次配置或制品不符，未覆盖已有数据。');
  if(createHmac('sha256',journal.secrets.opsToken).update(adminPassword).digest('hex')!==journal.passwordProof)throw new Error('初始密码与未完成初始化不一致，不能重置。');
  let installedCore=sourceCore,installedPostgres=sourcePostgres;
  if(copyArtifacts) {
    const release=join(dataDir,'releases',journal.id);
    await mkdir(release,{recursive:true,mode:0o700});
    if(!samePath(await realpath(release),release))throw new Error('发布目录被重定向。');
    const ownerFile=join(release,'prepare-owner.json');
    const owner={schemaVersion:1,journalId:journal.id,planHash};
    if(!await optionalJson(ownerFile)) {
      if((await readdir(release)).length)throw new Error('发布目录存在未归属本次初始化的文件。');
      await publishOnce(ownerFile,JSON.stringify(owner)+'\n',io);
    }
    if(stable(await optionalJson(ownerFile))!==stable(owner))throw new Error('发布目录属于其他初始化，未覆盖。');
    for(const name of await readdir(release))if(!['prepare-owner.json','core','postgresql'].includes(name))throw new Error('发布目录含非本次初始化文件，未删除。');
    installedCore=join(release,'core');installedPostgres=join(release,'postgresql');
    await copyInventory(sourceCore,installedCore,[...manifest.files,{path:'core-manifest.json',sha256:coreHash}],journal,io);
    await copyInventory(sourcePostgres,installedPostgres,postgresFiles,journal,io);
    await verifyCore(installedCore);
  }
  const pki=await io.ensurePki(join(secretsDir,'pki'),profile.deploymentId,[new URL(profile.access.publicBaseUrl).hostname.replace(/^\[|\]$/g,''),'localhost','127.0.0.1',profile.network.internalAddress,`launcher.${profile.access.dns.zone}`]);
  const bootstrapAdminFile=join(secretsDir,'initial-admin.json');
  await ensureContent(bootstrapAdminFile,JSON.stringify({password:adminPassword}),io);
  await ensureContent(join(dataDir,'runtime.env'),envContent,io);
  await io.atomicJson(configFile,{schemaVersion:1,profile,coreDir:installedCore,postgresDir:installedPostgres,secrets:journal.secrets,bootstrapAdminFile,pki,
    artifactMode:copyArtifacts?'installed':'development-reference',createdAt:journal.createdAt,
    preparation:{journalId:journal.id,planHash,coreHash,postgresHash}});
  return {configFile,existing:false};
}
export function runtimeEnvironment(config,configFile) {
  const environment={};
  for(const [key,value] of Object.entries(process.env))if(!/^(?:MX_|PG|DATABASE_URL$|NODE_OPTIONS$|NODE_EXTRA_CA_CERTS$|INTERNAL_STORE_DRIVER$|HOST$|PORT$)/i.test(key))environment[key]=value;
  const {profile,secrets}=config;
  return {...environment,NODE_ENV:'production',MX_NATIVE_RUNTIME_CONFIG:configFile,MX_SERVER_ENV_FILE:join(profile.internal.dataDir,'runtime.env'),
    DATABASE_URL:`postgresql://launcher:${encodeURIComponent(secrets.databasePassword)}@127.0.0.1:${profile.internal.database.port}/launcher`,
    INTERNAL_STORE_DRIVER:'postgres',MX_ENVIRONMENT:`native-${profile.deploymentId}`,MX_SITE_ID:profile.internal.id,MX_SITE_ROLE:'internal',
    HOST:'127.0.0.1',PORT:String(profile.internal.ports.api),MX_INTERNAL_OPS_TOKEN:secrets.opsToken,
    MX_PUBLIC_BASE_URL:profile.access.publicBaseUrl,MX_INTERNAL_BASE_URL:`https://127.0.0.1:${profile.internal.ports.identity}`,
    MX_ADMIN_STATIC_DIR:join(config.coreDir,'artifacts','admin'),
    MX_ADMIN_SSO_ENABLED:'1',MX_ADMIN_SSO_ORIGIN:profile.access.publicBaseUrl,MX_ADMIN_SSO_ISSUER:profile.access.issuer,
    MX_ADMIN_SSO_CLIENT_ID:'mx-launcher-native-admin',MX_ADMIN_SSO_CLIENT_SECRET:secrets.clientSecret,MX_ADMIN_SSO_LOCAL_SUBJECTS:'1',
    MX_FEISHU_AUTO_PROVISION_ENABLED:'false',SITE_SLOT_RUNNER_REMOTE_EXECUTION_ENABLED:'false',RUNNER_DRY_RUN_DEFAULT:'true',
    COREDNS_K8S_APPLY_ENABLED:'false',GATEWAY_K8S_APPLY_ENABLED:'false',GATEWAY_HOST_NGINX_APPLY_ENABLED:'false',
    MX_LAUNCHER_NETWORK_RUNTIME_SNAPSHOT_INTERVAL_MS:'0',NODE_EXTRA_CA_CERTS:config.pki.caFile};
}
