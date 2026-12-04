import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { lstat,readFile,readdir,writeFile,rename } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { checkMacSystemPerl,probeMacSystemLock,createMacNetworkHost,assertMacAclListing } from '../src/macos-host.mjs';
import { macLockProbeScript,macPerlLockCommand } from '../src/macos-command.mjs';
import { fixture } from './helpers.mjs';
const shell=process.platform==='win32'?'C:/Program Files/Git/bin/bash.exe':'/bin/sh';
const unixPath=value=>process.platform==='win32'?value.replaceAll('\\','/').replace(/^([A-Za-z]):/,(_,drive)=>`/${drive.toLowerCase()}`):value;
function hasPerl(){try{execFileSync(shell,['-c','/usr/bin/perl -f -T -e "exit 0"'],{windowsHide:true,stdio:'pipe'});return true;}catch{return false;}}

test('fixed system Perl accepts Apple hardlinks but refuses redirected, writable, non-root or non-executable files',async()=>{
  const paths=[],metadata={isFile:()=>true,isSymbolicLink:()=>false,nlink:2,size:8*1024*1024,uid:0,mode:0o755};
  const options={stat:async file=>{paths.push(file);return metadata;},canonical:async file=>file,acl:async file=>{paths.push(file);assertMacAclListing('regular root wheel\n 0: group:everyone deny delete');}};
  await checkMacSystemPerl(options);assert.deepEqual(paths,['/usr/bin/perl','/usr/bin/perl']);
  for(const change of [{isFile:()=>false},{isSymbolicLink:()=>true},{uid:501},{mode:0o775},{mode:0o757},{mode:0o644}])await assert.rejects(checkMacSystemPerl({...options,stat:async()=>({...metadata,...change})}),/Perl unavailable/);
  await assert.rejects(checkMacSystemPerl({...options,canonical:async()=>'/opt/homebrew/bin/perl'}),/Perl unavailable/);
  await assert.rejects(checkMacSystemPerl({...options,acl:async()=>assertMacAclListing('regular root wheel\n 0: user:other allow execute')}),/ACL/);
});

test('actual shell and Perl prove lock exclusion after Perl exit, release after parent close, and owner-shell exit',async t=>{
  if(!existsSync(shell)||!hasPerl())return t.skip('No local POSIX shell with system Perl; Darwin execution remains required');
  const f=await fixture(t);await writeFile(`${f.dir}/untouched`,'keep');let used;
  await probeMacSystemLock({userDataDir:f.dir,uid:process.getuid?.()??0,ensureDirectory:async()=>{},check:async(file,policy)=>{
    used=file;assert.equal(policy.privateFile,true);assert.equal(policy.max,0);const info=await lstat(file);assert.equal(info.isFile(),true);assert.equal(info.nlink,1);assert.equal(info.size,0);if(process.platform!=='win32')assert.equal(info.mode&0o777,0o600);
  },run:async(file,args,options)=>{
    assert.equal(file,'/bin/sh');assert.equal(options.timeout,10000);assert.equal(args[1],macLockProbeScript());
    return execFileSync(shell,[...args.slice(0,-1),unixPath(args.at(-1))],{encoding:'utf8',timeout:10000,windowsHide:true,env:{...process.env,PERL5OPT:'-MDoesNotExist',PERL5LIB:f.dir}});
  }});
  assert.equal(existsSync(used),false);assert.equal(await readFile(`${f.dir}/untouched`,'utf8'),'keep');
  // A successful command that did not retain a kernel lock must fail readiness.
  await assert.rejects(probeMacSystemLock({userDataDir:f.dir,uid:0,ensureDirectory:async()=>{},check:async()=>{},run:async(_file,args)=>execFileSync(shell,[args[0],args[1].replaceAll(macPerlLockCommand,'/bin/true'),args[2],unixPath(args[3])],{encoding:'utf8',timeout:10000,windowsHide:true})}));
  assert.equal((await readdir(f.dir)).some(name=>name.startsWith('lock-probe-')),false);
});

test('lock probe removes only its unique file on validation, execution and unexpected-result failures',async t=>{
  const f=await fixture(t);await writeFile(`${f.dir}/untouched`,'keep');
  for(const failure of ['validation','execution','result']){
    await assert.rejects(probeMacSystemLock({userDataDir:f.dir,uid:0,ensureDirectory:async()=>{},check:async()=>{if(failure==='validation')throw new Error('validation');},run:async()=>{if(failure==='execution')throw new Error('execution');return 'wrong result';}}));
    assert.deepEqual(await readdir(f.dir),(await readdir(f.dir)).filter(name=>!name.startsWith('lock-probe-')));
  }
  assert.equal(await readFile(`${f.dir}/untouched`,'utf8'),'keep');
});

test('lock probe does not remove a replacement inode',async t=>{
  const f=await fixture(t);let used;
  await assert.rejects(probeMacSystemLock({userDataDir:f.dir,uid:0,ensureDirectory:async()=>{},check:async()=>{},run:async(_file,args)=>{used=args.at(-1);await rename(used,`${used}.original`);await writeFile(used,'replacement');return 'system-lock-ready';}}),/file changed/);
  assert.equal(await readFile(used,'utf8'),'replacement');assert.equal((await lstat(`${used}.original`)).size,0);
});

test('status, prepare and recover require the same local capability probe before any network action',async()=>{
  const checks=[],userDataDir='/Users/test/Library/Application Support/QPTunnel/native-network';let network=0;
  const host=createMacNetworkHost({platform:'darwin',arch:'arm64',kernelRelease:()=> '23.4.0',uid:501,userDataDir,systemTools:async options=>{checks.push(options);throw new Error('capability failed');},tools:async()=>{network++;},authorize:async()=>{network++;}});
  const status=await host.status();assert.equal(status.available,false);assert.match(status.reason,/系统锁能力不可用/);
  await assert.rejects(host.prepare({}),/系统锁能力不可用/);await assert.rejects(host.recover({}),/系统锁能力不可用/);
  assert.equal(checks.length,3);assert.equal(network,0);for(const check of checks){assert.equal(check.userDataDir,userDataDir);assert.equal(check.uid,501);assert.equal(typeof check.run,'function');}
});

test('fixed lock command has no environment/module hooks and probe uses independent file descriptions',()=>{
  assert.match(macPerlLockCommand,/^\/usr\/bin\/env -i .* \/usr\/bin\/perl -f -T -e /);
  assert.doesNotMatch(macPerlLockCommand,/-M|require|use |LOCK_UN|flock\(STDIN, 8/);
  assert.match(macLockProbeScript(),/if \(exec 9<>"\$LOCK";/);assert.match(macLockProbeScript(),/exec 9>&-/);
});
