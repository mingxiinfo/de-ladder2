import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { prepareRuntime } from '../src/config.mjs';

async function fixture(t, copyArtifacts=false) {
  const root=await mkdtemp(join(tmpdir(),'launcher-prepare-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const profile=JSON.parse(await readFile(new URL('../../launcher-bootstrap/examples/windows-internal.example.json',import.meta.url),'utf8'));
  profile.internal.os=({win32:'windows',darwin:'macos',linux:'linux'})[process.platform];
  profile.internal.dataDir=join(root,'data');
  await mkdir(profile.internal.dataDir);
  await writeFile(join(profile.internal.dataDir,'runtime-owner.json'),JSON.stringify({schemaVersion:1,deploymentId:profile.deploymentId}));
  const coreDir=join(root,'core'),postgresDir=join(root,'postgresql'),files=[];
  for(const path of ['dist/src/index.js','dist/src/identity/repository.js','dist/src/identity/server.js','artifacts/admin/index.html']) {
    const content=`fixture ${path}\n`;
    await mkdir(dirname(join(coreDir,path)),{recursive:true});await writeFile(join(coreDir,path),content);
    files.push({path,sha256:createHash('sha256').update(content).digest('hex')});
  }
  await writeFile(join(coreDir,'core-manifest.json'),JSON.stringify({schemaVersion:1,kind:'launcher-core-runtime',files,
    entrypoints:{core:'dist/src/index.js',identityRepository:'dist/src/identity/repository.js',identityServer:'dist/src/identity/server.js',admin:'artifacts/admin'}}));
  await mkdir(join(postgresDir,'bin'),{recursive:true});
  for(const name of ['initdb','postgres','pg_ctl','psql','createdb'])await writeFile(join(postgresDir,'bin',name+(process.platform==='win32'?'.exe':'')),`fixture ${name}`);
  const options={profile,coreDir,postgresDir,adminAccount:'local-owner',adminPassword:'test-only-initial-password',copyArtifacts};
  const dependencies={
    privateDirectory:directory=>mkdir(directory,{recursive:true,mode:0o700}),
    ensurePki:async directory=>({caFile:join(directory,'ca.crt'),certFile:join(directory,'server.crt'),keyFile:join(directory,'server.key'),fingerprint:'test-only'})
  };
  const readJournal=async()=>JSON.parse(await readFile(join(profile.internal.dataDir,'secrets','prepare-journal.json'),'utf8'));
  return {root,options,dependencies,readJournal};
}
const diskFull=()=>Object.assign(new Error('simulated disk full'),{code:'ENOSPC'});

test('initial login accepts eight characters and rejects shorter passwords before writing secrets',async t=>{
  const {options,dependencies}=await fixture(t);
  await assert.rejects(prepareRuntime({...options,adminPassword:'seven77'},dependencies),/8–128/);
  assert.deepEqual(await readdir(options.profile.internal.dataDir),['runtime-owner.json']);
  assert.equal((await prepareRuntime({...options,adminPassword:'eight888'},dependencies)).existing,false);
});

test('retry after runtime.env disk failure reuses the journal, secrets and initial password file',async t=>{
  const {options,dependencies,readJournal}=await fixture(t);
  await assert.rejects(prepareRuntime(options,{...dependencies,writeFile:async(path,content,flags)=>{
    if(content==='# No inherited deployment configuration.\n')throw diskFull();
    return writeFile(path,content,flags);
  }}),{code:'ENOSPC'});
  const journal=await readJournal(),initialFile=join(options.profile.internal.dataDir,'secrets','initial-admin.json');
  const initial=await readFile(initialFile);
  await assert.rejects(readFile(join(options.profile.internal.dataDir,'runtime.json')),{code:'ENOENT'});
  const result=await prepareRuntime(options,dependencies);
  const config=JSON.parse(await readFile(result.configFile,'utf8'));
  assert.deepEqual(config.secrets,journal.secrets);
  assert.deepEqual(await readJournal(),journal);
  assert.deepEqual(await readFile(initialFile),initial);
  assert.equal(config.preparation.journalId,journal.id);
  assert.equal((await prepareRuntime({...options,adminPassword:'different-valid-password'},dependencies)).existing,true);
  assert.deepEqual(await readFile(initialFile),initial,'committed initialization must not reset a password');
});

test('partial artifact copy resumes missing files and reuses completed files without mixing releases',async t=>{
  const {options,dependencies,readJournal}=await fixture(t,true);
  let copies=0;const first=[];
  await assert.rejects(prepareRuntime(options,{...dependencies,copyFile:async(source,target,flags)=>{
    if(++copies===2)throw diskFull();
    first.push(source);return copyFile(source,target,flags);
  }}),{code:'ENOSPC'});
  const journal=await readJournal(),resumed=[];
  const result=await prepareRuntime(options,{...dependencies,copyFile:async(source,target,flags)=>{
    resumed.push(source);return copyFile(source,target,flags);
  }});
  const config=JSON.parse(await readFile(result.configFile,'utf8'));
  assert.equal(resumed.includes(first[0]),false,'completed files must be verified and reused');
  assert.deepEqual(config.secrets,journal.secrets);
  assert.equal(config.coreDir,join(options.profile.internal.dataDir,'releases',journal.id,'core'));
  assert.deepEqual(await readdir(join(options.profile.internal.dataDir,'releases')),[journal.id]);
  assert.equal((await prepareRuntime(options,dependencies)).existing,true);
});

test('pending recovery rejects changed configuration or password while preserving its original journal',async t=>{
  const {options,dependencies,readJournal}=await fixture(t);
  await assert.rejects(prepareRuntime(options,{...dependencies,atomicJson:async()=>{throw diskFull();}}),{code:'ENOSPC'});
  const journal=await readJournal();
  await assert.rejects(prepareRuntime({...options,adminPassword:'other-initial-password'},dependencies),/不能重置/);
  const changed=structuredClone(options);changed.profile.internal.ports.api++;
  await assert.rejects(prepareRuntime(changed,dependencies),/恢复记录/);
  const manifestFile=join(options.coreDir,'core-manifest.json'),originalManifest=await readFile(manifestFile);
  const changedManifest=JSON.parse(originalManifest);changedManifest.source={revision:'a-different-source-version'};
  await writeFile(manifestFile,JSON.stringify(changedManifest));
  await assert.rejects(prepareRuntime(options,dependencies),/恢复记录/);
  await writeFile(manifestFile,originalManifest);
  assert.deepEqual(await readJournal(),journal);
  assert.equal((await prepareRuntime(options,dependencies)).existing,false);
});

test('corrupt or unowned files in a partial release are retained and rejected',async t=>{
  const {options,dependencies,readJournal}=await fixture(t,true);
  let count=0;
  await assert.rejects(prepareRuntime(options,{...dependencies,copyFile:async(source,target,flags)=>{
    if(++count===2)throw diskFull();return copyFile(source,target,flags);
  }}),{code:'ENOSPC'});
  const journal=await readJournal();
  const copied=join(options.profile.internal.dataDir,'releases',journal.id,'core','dist','src','index.js');
  await writeFile(copied,'different release content');
  await assert.rejects(prepareRuntime(options,dependencies),/摘要不符/);
  assert.equal(await readFile(copied,'utf8'),'different release content');
  assert.deepEqual(await readJournal(),journal);
});

test('completed artifacts are reverified before reuse',async t=>{
  const {options,dependencies}=await fixture(t,true);
  const result=await prepareRuntime(options,dependencies);
  const config=JSON.parse(await readFile(result.configFile,'utf8'));
  const installed=join(config.coreDir,'dist','src','index.js');
  await writeFile(installed,'corrupt installed content');
  await assert.rejects(prepareRuntime(options,dependencies),/摘要不一致/);
  assert.equal(await readFile(installed,'utf8'),'corrupt installed content');
});

test('unjournaled initialization material is never overwritten or adopted',async t=>{
  const {options,dependencies}=await fixture(t);
  const secretsDir=join(options.profile.internal.dataDir,'secrets');await mkdir(secretsDir);
  const initial=join(secretsDir,'initial-admin.json');await writeFile(initial,'existing material');
  await assert.rejects(prepareRuntime(options,dependencies),/未关联恢复记录/);
  assert.equal(await readFile(initial,'utf8'),'existing material');
  await assert.rejects(readFile(join(secretsDir,'prepare-journal.json')),{code:'ENOENT'});
});
