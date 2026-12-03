import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,readdir,unlink,stat,rmdir} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {verifyServicePackage,prepareServiceCode,installWindowsService,inspectInstalledWindowsService,controlWindowsService,buildServiceTargetProbe,upgradeWindowsRuntime,stagedUpgradePermissionsPassed} from '../src/windows-service-install.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const example=JSON.parse(await readFile(new URL('../../launcher-bootstrap/examples/windows-internal.example.json',import.meta.url),'utf8'));
const onWindows={skip:process.platform!=='win32'};
test('side-by-side upgrade accepts only verified new ACL with the exact old stopped SCM wrapper',()=>{
 const service={exists:true,owned:true,state:'Stopped'},permission={status:'blocked',details:{service:'foreign',problems:[],missingFiles:[]},checks:[...['elevation','files','acl'].map(id=>({id,status:'passed'})),{id:'service-ownership',status:'blocked'}]};
 assert.equal(stagedUpgradePermissionsPassed(permission,service),true);
 for(const changed of [{...service,owned:false},{...service,state:'Running'},{...service,exists:false}])assert.equal(stagedUpgradePermissionsPassed(permission,changed),false);
 for(const details of [{...permission.details,service:'unknown'},{...permission.details,problems:['weak-acl']},{...permission.details,missingFiles:['wrapper']}])assert.equal(stagedUpgradePermissionsPassed({...permission,details},service),false);
 assert.equal(stagedUpgradePermissionsPassed({...permission,checks:permission.checks.slice(1)},service),false);
});
async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),'service-install-review-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const packageRoot=join(root,'package'),programFiles=join(root,'ProgramFiles'),stateRoot=join(root,'state');for(const path of [packageRoot,programFiles,stateRoot])await mkdir(path);
  const contents={'runtime/node.exe':'fake-node','packages/launcher-runtime/src/cli.mjs':'fake-supervisor','packages/launcher-bootstrap/src/state.mjs':'fake-state','payload/core/core-manifest.json':'{}','payload/postgresql/bin/pg_ctl.exe':'fake-postgres','payload/dns/coredns.exe':'fake-dns','payload/wireguard/wireguard.exe':'fake-wireguard','payload/service/WinSW-x64.exe':'fake-winsw'};
  contents['inventory/launcher-runtime-artifacts.json']=JSON.stringify({artifacts:[{id:'winsw-windows-x64',version:'2.14.2',sha256:hash(contents['payload/service/WinSW-x64.exe'])}]});
  const files=[];for(const [path,bytes] of Object.entries(contents)){const destination=join(packageRoot,path);await mkdir(dirname(destination),{recursive:true});await writeFile(destination,bytes);files.push({path,sha256:hash(bytes)});}
  const manifest={schemaVersion:1,stage:'native-runtime',platform:'win32',arch:process.arch,files},manifestFile=join(packageRoot,'package-manifest.json');await writeFile(manifestFile,JSON.stringify(manifest));
  const bundle={packageRoot,manifestFile,packageManifestDigest:hash(await readFile(manifestFile))};
  const profile=structuredClone(example);profile.internal.dataDir=stateRoot;
  const configFile=join(stateRoot,'runtime.json');await writeFile(configFile,JSON.stringify({schemaVersion:1,profile,coreDir:'old-core',postgresDir:'old-postgres',secrets:{test:'never-in-receipt'}}));await writeFile(join(stateRoot,'runtime-owner.json'),JSON.stringify({schemaVersion:1,deploymentId:profile.deploymentId}));
  await writeFile(join(stateRoot,'runtime-status.json'),JSON.stringify({state:'stopped',at:'2000-01-01T00:00:00Z'}));
  let service={exists:false,owned:true,state:'NotInstalled'},locked=false,startFails=false,elevated=true,problems=[],lastSpec;const calls=[];
  const dependencies={programFiles,
    probe:async spec=>{lastSpec=spec;return {schemaVersion:1,elevated,problems,service:{...service}};},status:async()=>({...service}),
    acquireLock:async()=>{assert.equal(locked,false);locked=true;return async()=>{locked=false;};},
    permissions:async()=>({status:'passed'}),healthy:async()=>true,
    run:async(executable,args)=>{if(executable.endsWith('powershell.exe')){calls.push('acl');assert.equal(locked,true);return {code:0,stdout:'{}'};}
      assert.equal(executable,lastSpec.paths.wrapper);assert.equal(locked,false);const action=args[0];calls.push(action);
      if(action==='install')service={exists:true,owned:true,state:'Stopped'};
      if(action==='start'){service.state='Running';if(startFails)return {code:1,stdout:'private output'};await writeFile(join(stateRoot,'runtime-status.json'),JSON.stringify({state:'ready',at:new Date().toISOString()}));}
      if(action==='stopwait'){service.state='Stopped';await writeFile(join(stateRoot,'runtime-status.json'),JSON.stringify({state:'stopped',at:new Date().toISOString()}));}
      return {code:0,stdout:''};}
  };
  return {root,packageRoot,programFiles,stateRoot,configFile,bundle,manifest,calls,dependencies,get spec(){return lastSpec;},get service(){return service;},set startFails(value){startFails=value;},set elevated(value){elevated=value;},set problems(value){problems=value;},install:()=>installWindowsService(configFile,{bundle,dependencies})};
}
test('service installer validates the pinned complete package before any destination mutation',onWindows,async t=>{
  const setup=await fixture(t);assert.equal((await verifyServicePackage(setup.bundle)).files.length,setup.manifest.files.length);
  await writeFile(join(setup.packageRoot,'runtime','node.exe'),'tampered');await assert.rejects(setup.install(),/变化|不匹配/);assert.deepEqual(await readdir(setup.programFiles),[]);assert.deepEqual(setup.calls,[]);
});

test('explicit runtime upgrade switches only owned code, preserves old package and data, and recovers failed startup',onWindows,async t=>{
 for(const failStart of [false,true])await t.test(failStart?'startup rollback':'upgrade',async sub=>{
  const setup=await fixture(sub);await setup.install();const previous=JSON.parse(await readFile(setup.configFile,'utf8')),oldRoot=previous.serviceCode.installRoot,oldWrapper=setup.spec.paths.wrapper;
  await writeFile(join(setup.stateRoot,'business-data.txt'),'keep');
  const additions={'runtime/qp-gateway.exe':'fake-gateway','packages/launcher-runtime/src/native-services-api.mjs':'fake-api'};
  for(const [path,bytes]of Object.entries(additions)){await mkdir(dirname(join(setup.packageRoot,path)),{recursive:true});await writeFile(join(setup.packageRoot,path),bytes);setup.manifest.files.push({path,sha256:hash(bytes)});}
  await writeFile(setup.bundle.manifestFile,JSON.stringify(setup.manifest));const bundle={...setup.bundle,packageManifestDigest:hash(await readFile(setup.bundle.manifestFile))};
  let wrapper=oldWrapper,state='Running',failed=false;const calls=[];
  const dependencies={...setup.dependencies,
   probe:async spec=>({schemaVersion:1,elevated:true,problems:[],service:{exists:true,owned:spec.paths.wrapper===wrapper,state}}),
   status:async spec=>{if(spec.paths.wrapper!==wrapper)throw new Error('foreign wrapper');return {exists:true,owned:true,state};},
   upgradeStatus:async(old,next)=>({schemaVersion:1,selected:wrapper===old.paths.wrapper?'previous':wrapper===next.paths.wrapper?'next':'foreign',state}),
   run:async(file,args,options={})=>{
    if(file.endsWith('powershell.exe')){const script=Buffer.from(args.at(-1),'base64').toString('utf16le');if(script.includes('Invoke-CimMethod')){assert.equal(state,'Stopped');wrapper=JSON.parse(options.input).wrapper;calls.push('switch');}return {code:0,stdout:'{}'};}
    assert.equal(file,wrapper);calls.push(args[0]);
    if(args[0]==='stopwait'){state='Stopped';await writeFile(join(setup.stateRoot,'runtime-status.json'),JSON.stringify({state:'stopped',at:new Date().toISOString()}));}
    if(args[0]==='start'){
     state='Running';if(failStart&&wrapper!==oldWrapper&&!failed){failed=true;return {code:1,stdout:''};}
     await writeFile(join(setup.stateRoot,'runtime-status.json'),JSON.stringify({state:'ready',at:new Date().toISOString()}));
    }return {code:0,stdout:''};
   }
  };
  const phases=[],options={bundle,dependencies,onProgress:phase=>phases.push(phase)};
  if(failStart)await assert.rejects(upgradeWindowsRuntime(setup.configFile,options));
  else assert.equal((await upgradeWindowsRuntime(setup.configFile,options)).phase,'runtime-upgraded');
  assert.ok(phases.indexOf('configuring-firewall')>phases.lastIndexOf('verifying-code'));
  assert.ok(phases.indexOf('switching')>phases.indexOf('configuring-firewall'));
  const actual=JSON.parse(await readFile(setup.configFile,'utf8'));assert.equal(state,'Running');
  assert.equal(actual.serviceCode.installRoot===oldRoot,failStart);assert.equal(await readFile(join(oldRoot,'runtime/node.exe'),'utf8'),'fake-node');assert.equal(await readFile(join(setup.stateRoot,'business-data.txt'),'utf8'),'keep');
  assert.equal(calls.includes('uninstall'),false);assert.equal(calls.includes('install'),false);
  assert.equal(JSON.parse(await readFile(join(setup.stateRoot,'service-upgrade-journal.json'),'utf8')).phase,failStart?'rolled-back':'ready');
 });
});
test('missing administrator rights and replaceable ancestors fail before markers, ACLs or SCM calls',onWindows,async t=>{
  const setup=await fixture(t);setup.elevated=false;await assert.rejects(setup.install(),/管理员/);setup.elevated=true;setup.problems=['replaceable-ancestor'];await assert.rejects(setup.install(),/父目录不安全/);
  assert.deepEqual(setup.calls,[]);assert.deepEqual(await readdir(setup.programFiles),[]);assert.ok(!(await readdir(setup.stateRoot)).includes('.launcher-service-owner.json'));
});
test('protected code staging never registers SCM and returns protected WireGuard code and config locations',onWindows,async t=>{
  const setup=await fixture(t),phases=[];const staged=await prepareServiceCode(setup.configFile,{bundle:setup.bundle,dependencies:setup.dependencies,onProgress:phase=>phases.push(phase)});
  assert.deepEqual(phases,['checking-target','verifying-code','checking-target','copying','permissions','checking-permissions','verifying-code']);
  assert.deepEqual(setup.calls,['acl']);assert.equal(staged.wireguardDir,join(staged.installRoot,'payload','wireguard'));assert.equal(staged.networkConfigDir,join(staged.installRoot,'managed-network'));
  const config=JSON.parse(await readFile(setup.configFile,'utf8'));assert.equal(config.serviceCode.installRoot,staged.installRoot);assert.equal(config.serviceInstall,undefined);assert.equal(config.coreDir,'old-core');
});
test('a newer console resumes the pinned prepared package without copying or ACL changes and can finish registration',onWindows,async t=>{
  const setup=await fixture(t),staged=await prepareServiceCode(setup.configFile,{bundle:setup.bundle,dependencies:setup.dependencies});
  const oldDigest=staged.packageDigest,oldSupervisor=join(staged.installRoot,'packages','launcher-runtime','src','cli.mjs');
  const configBefore=await readFile(setup.configFile,'utf8'),journalFile=join(setup.stateRoot,'service-install-journal.json'),journalBefore=await readFile(journalFile,'utf8');
  const oldTime=(await stat(oldSupervisor)).mtimeMs;
  const changed='new-console-supervisor';await writeFile(join(setup.packageRoot,'packages','launcher-runtime','src','cli.mjs'),changed);
  const newManifest={...setup.manifest,files:setup.manifest.files.map(file=>file.path==='packages/launcher-runtime/src/cli.mjs'?{...file,sha256:hash(changed)}:file)};
  await writeFile(setup.bundle.manifestFile,JSON.stringify(newManifest));
  const newer={...setup.bundle,packageManifestDigest:hash(await readFile(setup.bundle.manifestFile))};assert.notEqual(newer.packageManifestDigest,oldDigest);
  const phases=[];const reused=await prepareServiceCode(setup.configFile,{bundle:newer,dependencies:setup.dependencies,onProgress:phase=>phases.push(phase)});
  assert.deepEqual(reused,{...staged,reused:true});assert.deepEqual(phases,['checking-target','checking-target','checking-permissions','verifying-code','reused']);assert.deepEqual(setup.calls,['acl']);
  assert.equal(await readFile(setup.configFile,'utf8'),configBefore);assert.equal(await readFile(journalFile,'utf8'),journalBefore);
  assert.equal(await readFile(oldSupervisor,'utf8'),'fake-supervisor');assert.equal((await stat(oldSupervisor)).mtimeMs,oldTime);
  const result=await installWindowsService(setup.configFile,{bundle:newer,dependencies:setup.dependencies,onProgress:phase=>phases.push(phase)});
  assert.equal(result.phase,'service-ready');assert.deepEqual(setup.calls,['acl','install','start']);
  const config=JSON.parse(await readFile(setup.configFile,'utf8'));
  assert.equal(config.serviceCode.packageDigest,oldDigest);assert.equal(config.serviceInstall.packageDigest,oldDigest);
  assert.equal(await readFile(oldSupervisor,'utf8'),'fake-supervisor');assert.equal((await stat(oldSupervisor)).mtimeMs,oldTime);
  assert.equal(phases.filter(phase=>phase==='reused').length,2);
});
test('prepared-package reuse rejects tampering, permissions, incomplete journals and missing ownership without repairs',onWindows,async t=>{
  const cases=[
    ['changed file',async setup=>writeFile(join(setup.spec.paths.installRoot,'runtime','node.exe'),'tampered'),/变化/],
    ['permissions',async setup=>{setup.dependencies.permissions=async()=>({status:'blocked'});},/权限/],
    ['missing marker',async setup=>unlink(join(setup.stateRoot,'.launcher-service-owner.json')),/归属/],
    ['missing journal',async setup=>unlink(join(setup.stateRoot,'service-install-journal.json')),/恢复记录/],
    ['unfinished copy',async setup=>{const file=join(setup.stateRoot,'service-install-journal.json'),value=JSON.parse(await readFile(file,'utf8'));value.phase='verified';await writeFile(file,JSON.stringify(value));},/尚未完成/],
    ['wrong digest',async setup=>{const file=join(setup.stateRoot,'service-install-journal.json'),value=JSON.parse(await readFile(file,'utf8'));value.packageDigest='a'.repeat(64);await writeFile(file,JSON.stringify(value));},/不匹配/],
    ['foreign root',async setup=>{const value=JSON.parse(await readFile(setup.configFile,'utf8'));value.serviceCode.installRoot=setup.packageRoot;await writeFile(setup.configFile,JSON.stringify(value));},/程序记录无效/],
    ['unknown file',async setup=>writeFile(join(setup.spec.paths.installRoot,'foreign-program.exe'),'foreign'),/未登记/],
    ['missing network directory',async setup=>rmdir(join(setup.spec.paths.installRoot,'managed-network')),/ENOENT/]
  ];
  for(const [name,mutate,expected]of cases)await t.test(name,async sub=>{
    const setup=await fixture(sub);await prepareServiceCode(setup.configFile,{bundle:setup.bundle,dependencies:setup.dependencies});await mutate(setup);
    const configBefore=await readFile(setup.configFile,'utf8');let journalBefore;try{journalBefore=await readFile(join(setup.stateRoot,'service-install-journal.json'),'utf8');}catch(error){if(error.code!=='ENOENT')throw error;}
    await assert.rejects(prepareServiceCode(setup.configFile,{bundle:{packageManifestDigest:'b'.repeat(64)},dependencies:setup.dependencies}),expected);
    assert.deepEqual(setup.calls,['acl']);assert.equal(await readFile(setup.configFile,'utf8'),configBefore);
    if(journalBefore!==undefined)assert.equal(await readFile(join(setup.stateRoot,'service-install-journal.json'),'utf8'),journalBefore);
    else await assert.rejects(readFile(join(setup.stateRoot,'service-install-journal.json')),{code:'ENOENT'});
  });
});
test('prepared reuse still requires administrator authorization, a stopped runtime and its supervisor lock',onWindows,async t=>{
  const setup=await fixture(t);await prepareServiceCode(setup.configFile,{bundle:setup.bundle,dependencies:setup.dependencies});
  setup.elevated=false;await assert.rejects(prepareServiceCode(setup.configFile,{dependencies:setup.dependencies}),/管理员/);setup.elevated=true;
  await writeFile(join(setup.stateRoot,'runtime-status.json'),JSON.stringify({state:'ready'}));await assert.rejects(prepareServiceCode(setup.configFile,{dependencies:setup.dependencies}),/停止/);
  await writeFile(join(setup.stateRoot,'runtime-status.json'),JSON.stringify({state:'stopped'}));
  setup.dependencies.acquireLock=async()=>{throw new Error('fixture-runtime-locked');};
  await assert.rejects(prepareServiceCode(setup.configFile,{dependencies:setup.dependencies}),/fixture-runtime-locked/);assert.deepEqual(setup.calls,['acl']);
});
test('service handoff uses protected fixed files and fresh readiness, then persists independently of the caller',onWindows,async t=>{
  const setup=await fixture(t),result=await setup.install();assert.equal(result.systemServiceInstalled,true);assert.equal(result.runsWithoutGui,true);assert.equal(result.h2iReady,false);assert.deepEqual(setup.calls,['acl','install','start']);
  const config=JSON.parse(await readFile(setup.configFile,'utf8'));assert.equal(config.profile.internal.dataDir,setup.stateRoot);assert.equal(config.coreDir,join(setup.spec.paths.installRoot,'payload','core'));assert.equal(config.postgresDir,join(setup.spec.paths.installRoot,'payload','postgresql'));
  assert.equal((await inspectInstalledWindowsService(setup.configFile,{dependencies:setup.dependencies})).ready,true);
  const journal=await readFile(join(setup.stateRoot,'service-install-journal.json'),'utf8');assert.equal(journal.includes('never-in-receipt'),false);
  await controlWindowsService(setup.configFile,'stop',{dependencies:setup.dependencies});assert.equal(setup.service.state,'Stopped');await controlWindowsService(setup.configFile,'start',{dependencies:setup.dependencies});assert.equal(setup.service.state,'Running');
});
test('failed service start is explicitly stopped, retains recovery state, and retries without replaying registration',onWindows,async t=>{
  const setup=await fixture(t);setup.startFails=true;await assert.rejects(setup.install(),/未完成/);assert.equal(setup.service.state,'Stopped');assert.equal(JSON.parse(await readFile(join(setup.stateRoot,'service-install-journal.json'),'utf8')).partialChangesRetained,true);
  setup.startFails=false;assert.equal((await setup.install()).phase,'service-ready');assert.equal(setup.calls.filter(value=>value==='install').length,1);
});
test('tampered installed wrapper is rejected before any SCM control operation',onWindows,async t=>{
  const setup=await fixture(t);await setup.install();const count=setup.calls.length;await writeFile(setup.spec.paths.wrapper,'foreign executable');await assert.rejects(controlWindowsService(setup.configFile,'stop',{dependencies:setup.dependencies}),/不一致/);assert.equal(setup.calls.length,count);
});
test('SCM Running plus an old ready record is not accepted as a successful service handoff',onWindows,async t=>{
  const setup=await fixture(t);const run=setup.dependencies.run;
  setup.dependencies.run=async(executable,args,options)=>{const result=await run(executable,args,options);if(args[0]==='start')await writeFile(join(setup.stateRoot,'runtime-status.json'),JSON.stringify({state:'ready',at:'2000-01-01T00:00:00Z'}));return result;};
  setup.dependencies.delay=async()=>{throw new Error('Readiness deadline in test');};
  await assert.rejects(setup.install(),/Readiness/);assert.equal(setup.service.state,'Stopped');
});
test('the manifest pinned by the startup loader cannot be replaced before installing',onWindows,async t=>{
  const setup=await fixture(t);await writeFile(setup.bundle.manifestFile,JSON.stringify({...setup.manifest,version:'changed'}));await assert.rejects(setup.install(),/清单在启动后/);assert.deepEqual(setup.calls,[]);
});
test('target probe is read-only, rejects unsafe ancestors and parses without executing system changes',onWindows,()=>{
  const invocation=buildServiceTargetProbe({deploymentId:'review',installRoot:'C:\\Program Files\\QPJoyLauncher-review',stateRoot:'C:\\ProgramData\\QPJoyLauncher-review'}),script=Buffer.from(invocation.args.at(-1),'base64').toString('utf16le');assert.equal(invocation.readOnly,true);assert.match(script,/852032/);assert.match(script,/ancestor-owner/);assert.doesNotMatch(script,/Set-Acl|New-Service|Start-Service|Remove-Item/);
  const parser=`$tokens=$null;$errors=$null;[void][System.Management.Automation.Language.Parser]::ParseInput([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(script).toString('base64')}')),[ref]$tokens,[ref]$errors);if($errors.Count){exit 1}`;
  const result=spawnSync(invocation.command,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(parser,'utf16le').toString('base64')],{windowsHide:true,timeout:10000});assert.equal(result.status,0);
});

test('Windows ACL inspection uses raw SIDs and still rejects writable unknown principals without account lookup',onWindows,()=>{
  const probe=buildServiceTargetProbe({deploymentId:'review',installRoot:'C:\\Program Files\\QPJoyLauncher-review',stateRoot:'C:\\ProgramData\\QPJoyLauncher-review'});
  const source=Buffer.from(probe.args.at(-1),'base64').toString('utf16le');
  assert.match(source,/GetAccessRules\(\$true,\$true,\[Security.Principal.SecurityIdentifier\]\)/);
  assert.doesNotMatch(source,/IdentityReference\.Translate/);
  // In-memory ACL only: no filesystem permission is changed by this regression test.
  const script=`$ErrorActionPreference='Stop'
$sid=[Security.Principal.SecurityIdentifier]::new('S-1-5-21-111111111-222222222-333333333-1234')
$acl=[Security.AccessControl.DirectorySecurity]::new()
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'Modify','Allow'))
$rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
if($rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid.Value){throw 'SID changed'}
if(-not ([int64]$rules[0].FileSystemRights -band 852032)){throw 'Writable untrusted principal was ignored'}
[Console]::Out.Write('passed')`;
  const result=spawnSync(probe.command,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{windowsHide:true,encoding:'utf8',timeout:10000});
  assert.equal(result.status,0,result.stderr);assert.equal(result.stdout,'passed');
});
