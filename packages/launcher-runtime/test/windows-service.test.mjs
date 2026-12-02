import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {mkdtemp,mkdir,writeFile,readFile,link,symlink,rm} from 'node:fs/promises';
import {join,dirname,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import { createWindowsServiceSpec, buildWindowsServiceCommand, buildWindowsServicePermissionInvocation, inspectWindowsServicePermissions, parseWinSwStatus, WINDOWS_SERVICE_SOURCES } from '../src/windows-service.mjs';
import {WINDOWS_FILE_INSPECTION} from '../src/windows-file-inspection.mjs';

const input = () => ({ deploymentId: 'lab-1', installRoot: 'C:\\Program Files\\QPJoy\\lab-1', stateRoot: 'C:\\ProgramData\\QPJoy\\lab-1' });
const good = () => ({ schemaVersion: 1, elevated: true, missingFiles: [], problems: [], service: 'not-installed' });

test('fixed supervisor and matching WinSW executable/XML use stable deployment ID', () => {
  const i = input(), before = JSON.stringify(i), spec = createWindowsServiceSpec(i);
  assert.equal(JSON.stringify(i), before);
  assert.match(spec.serviceId, /^QPJoyLauncher[a-f0-9]{16}$/);
  assert.equal(createWindowsServiceSpec({ ...i, installRoot: 'D:\\Launcher' }).serviceId, spec.serviceId);
  assert.notEqual(createWindowsServiceSpec({ ...i, deploymentId: 'lab-2' }).serviceId, spec.serviceId);
  assert.equal(spec.paths.wrapper.slice(0, -4), spec.paths.xml.slice(0, -4));
  assert.equal(spec.paths.node, i.installRoot + '\\runtime\\node.exe');
  assert.equal(spec.paths.supervisor, i.installRoot + '\\packages\\launcher-runtime\\src\\cli.mjs');
  assert.match(spec.xml, /<startarguments>&quot;.+cli\.mjs&quot; run --config &quot;.+runtime\.json&quot;<\/startarguments>/);
  assert.match(spec.xml, /<stoparguments>&quot;.+cli\.mjs&quot; stop --config &quot;.+runtime\.json&quot;<\/stoparguments>/);
  assert.doesNotMatch(spec.xml, /<arguments>|<interactive|<download|LocalSystem|<password>|<username>/);
  assert.equal(spec.capabilities.installationExecuted, false);
  assert.equal(spec.capabilities.privilegedNetworkOperations, false);
  assert.ok(spec.requirements.some(message => message.includes('desktop SSH agent')));
});

test('LocalService, recovery and bounded logs use the WinSW v2 schema', () => {
  const spec = createWindowsServiceSpec(input());
  assert.equal(spec.account.sid, 'S-1-5-19');
  assert.match(spec.xml, /<serviceaccount><domain>NT AUTHORITY<\/domain><user>LocalService<\/user><\/serviceaccount>/);
  assert.match(spec.xml, /<startmode>Automatic<\/startmode>/);
  assert.match(spec.xml, /<delayedAutoStart>true<\/delayedAutoStart>/);
  assert.match(spec.xml, /<stoptimeout>45 sec<\/stoptimeout>/);
  assert.match(spec.xml, /<onfailure action="restart" delay="60 sec"\/>/);
  assert.match(spec.xml, /<log mode="roll-by-size"><sizeThreshold>10240<\/sizeThreshold><keepFiles>8<\/keepFiles><\/log>/);
  assert.match(spec.xml, /<env name="NODE_OPTIONS" value=""\/>/);
  assert.match(spec.xml, /<env name="NODE_PATH" value=""\/>/);
  assert.match(spec.xml, /<env name="NODE_EXTRA_CA_CERTS" value=""\/>/);
  assert.ok(WINDOWS_SERVICE_SOURCES.every(source => source.startsWith('https://')));
});

test('commands cannot add arbitrary argv or trigger an elevation attempt from this module', () => {
  const spec = createWindowsServiceSpec(input());
  for (const action of ['install', 'start', 'status', 'stop', 'uninstall']) {
    const command = buildWindowsServiceCommand(input(), action);
    assert.equal(command.command, spec.paths.wrapper);
    assert.deepEqual(command.args, [action === 'stop' ? 'stopwait' : action]);
    assert.equal(command.shell, false); assert.equal(command.windowsHide, true);
    assert.equal(command.requiresElevation, action !== 'status');
    assert.equal(command.executableMustBeVerified, true);
  }
  for (const action of ['restart!', 'test', '/elevated', 'start & whoami', '__proto__']) assert.throws(() => buildWindowsServiceCommand(input(), action));
  for (const property of ['nodePath', 'args', 'env', 'account', 'configPath', 'wrapperPath']) assert.throws(() => createWindowsServiceSpec({ ...input(), [property]: 'untrusted' }));
});

test('paths reject XML, command-line, environment expansion, reserved names and root escape', () => {
  for (const installRoot of ['relative', 'C:\\', 'C:relative', '\\\\server\\share', '\\\\?\\C:\\app', 'C:\\app\\..\\Windows', 'C:\\app\\.\\code', 'C:\\app%PATH%', 'C:\\app" --eval bad', 'C:\\app\nsecret', 'C:\\app\\NUL.txt', 'C:\\app.', 'C:\\app ', 'C:\\app:stream', 'C:\\app\\']) {
    assert.throws(() => createWindowsServiceSpec({ ...input(), installRoot }), { code: 'INVALID_WINDOWS_SERVICE_CONFIG' });
  }
  for (const stateRoot of [input().installRoot, input().installRoot.toLowerCase() + '\\data', 'C:\\Program Files\\QPJoy']) assert.throws(() => createWindowsServiceSpec({ ...input(), stateRoot }));
  assert.throws(()=>createWindowsServiceSpec({...input(),stateRoot:'C:\\ProgramData\\服务数据'}),/ASCII/);
  const spec = createWindowsServiceSpec({ ...input(), installRoot: "D:\\Programs & O'Brien\\Launcher" });
  assert.match(spec.xml, /Programs &amp; O&apos;Brien/);
  assert.doesNotMatch(spec.xml, /%BASE%|%PATH%/);
  assert.match(spec.paths.node, /Programs & O'Brien/);
});

test('dedicated ACL material replaces unsafe grants, checks ownership before mutation, and never installs a service', () => {
  const spec = createWindowsServiceSpec(input()), call = spec.acl.invocation;
  const script = Buffer.from(call.args.at(-1), 'base64').toString('utf16le');
  assert.equal(call.shell, false); assert.equal(call.requiresElevation, true); assert.equal(call.mutatesPermissions, true);
  assert.deepEqual(JSON.parse(call.input), input());
  assert.equal(spec.ownershipMarkers.length, 2);
  for (const marker of spec.ownershipMarkers) assert.equal(JSON.parse(marker.content).deploymentId, input().deploymentId);
  assert.match(script, /SetAccessRuleProtection\(\$true, \$false\)/);
  assert.match(script, /S-1-5-19/); assert.match(script, /ReadAndExecute/); assert.match(script, /::Modify/);
  assert.match(script, /Linked entry refused/);
  assert.ok(script.indexOf('Unowned service directory') < script.indexOf('[IO.Directory]::SetAccessControl'));
  assert.ok(script.indexOf('Elevation required') < script.indexOf('[IO.Directory]::SetAccessControl'));
  assert.ok(script.indexOf('Untrusted entry owner; no ACL changed') < script.indexOf('[IO.Directory]::SetAccessControl'));
  assert.match(script,/\[QpServiceFiles\]::Inspect/);assert.match(script,/\[QpServiceFiles\]::ReadAcl/);assert.match(script,/\[IO.Directory\]::GetFileSystemEntries/);
  assert.match(script,/GetSecurityDescriptorBinaryForm/);assert.match(script,/SetSecurityDescriptorBinaryForm/);assert.match(script,/Owner,Access/);
  assert.doesNotMatch(script,/Get-Item|Get-ChildItem|Set-Acl|\.LinkType/);
  assert.ok(call.args.join(' ').length<32000,'encoded script must fit the Windows process command line');
  assert.doesNotMatch(script, /New-Service|Start-Service|sc\.exe|Invoke-Expression|cmd\.exe|Remove-Item/);
  assert.ok(!script.includes(input().installRoot));
});

test('permission preflight blocks missing privilege, weak ACLs, foreign services and incomplete probes', async () => {
  for (const changes of [{ elevated: false }, { missingFiles: ['node.exe'] }, { problems: ['replaceable-ancestor'] }, { problems: ['unsafe-write-grant'] }, { service: 'foreign' }, { service: 'unknown' }, { schemaVersion: 2 }]) {
    const result = await inspectWindowsServicePermissions(input(), { platform: 'win32', probe: async () => ({ ...good(), ...changes }) });
    assert.equal(result.status, 'blocked');
  }
  const result = await inspectWindowsServicePermissions(input(), { platform: 'win32', probe: async spec => { assert.equal(spec.account.sid, 'S-1-5-19'); return good(); } });
  assert.equal(result.status, 'passed'); assert.equal(result.capabilities.permissionsOnly, true); assert.equal(result.capabilities.serviceRunningVerified, false);
  assert.equal((await inspectWindowsServicePermissions(input(), { platform: 'win32', probe: async () => { throw new Error('private data'); } })).status, 'blocked');
  let called = false;
  assert.equal((await inspectWindowsServicePermissions(input(), { platform: 'linux', probe: async () => { called = true; } })).status, 'blocked'); assert.equal(called, false);
});

test('WinSW status and command errors cannot be mistaken for healthy runtime', () => {
  for (const [stdout, state] of [['Started\r\n', 'running-or-transitioning'], ['Stopped', 'stopped'], ['NonExistent', 'not-installed'], ['error\nStarted', 'unknown']]) {
    assert.deepEqual(parseWinSwStatus({ stdout, exitCode: 0 }), { state, ready: false });
  }
  for (const extra of [{ exitCode: 5 }, { timedOut: true }, { outputLimited: true }, { error: 'spawn failed' }]) assert.equal(parseWinSwStatus({ stdout: 'Started', exitCode: 0, ...extra }).state, 'unknown');
});

test('generated XML and ACL PowerShell parse without executing ACLs', { skip: process.platform !== 'win32' }, () => {
  const spec = createWindowsServiceSpec({ ...input(), installRoot: "D:\\Programs & O'Brien\\Launcher" });
  const parser = '$ErrorActionPreference="Stop";[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);$x=[Console]::In.ReadToEnd()|ConvertFrom-Json;[xml]$xml=$x.xml;$tokens=$null;$errors=$null;[Management.Automation.Language.Parser]::ParseInput($x.script,[ref]$tokens,[ref]$errors)|Out-Null;if($errors.Count){$errors|ForEach-Object Message;exit 1};Write-Output $xml.service.serviceaccount.user';
  const result = spawnSync(spec.acl.invocation.command, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(parser, 'utf16le').toString('base64')], {
    input: JSON.stringify({ xml: spec.xml, script: Buffer.from(spec.acl.invocation.args.at(-1), 'base64').toString('utf16le') }), encoding: 'utf8', windowsHide: true, shell: false, timeout: 15_000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout); assert.match(result.stdout, /LocalService/);
  const probe = buildWindowsServicePermissionInvocation(input());
  const probeScript = Buffer.from(probe.args.at(-1), 'base64').toString('utf16le');
  assert.equal(probe.readOnly, true);
  assert.doesNotMatch(probeScript, /Set-Acl|Start-Service|New-Service|sc\.exe|Invoke-Expression/);
  const probeParse = spawnSync(probe.command, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(parser, 'utf16le').toString('base64')], { input: JSON.stringify({ xml: spec.xml, script: probeScript }), encoding: 'utf8', windowsHide: true, shell: false, timeout: 15_000 });
  assert.equal(probeParse.status, 0, probeParse.stderr || probeParse.stdout);
});

test('four cached ACL templates preserve exact SID rights and protection on multiple fresh objects', {skip:process.platform!=='win32'}, ()=>{
  const invocation=createWindowsServiceSpec(input()).acl.invocation,source=Buffer.from(invocation.args.at(-1),'base64').toString('utf16le');
  const start=source.indexOf('# Construct exactly four'),end=source.indexOf('foreach ($entry in $all)',start),template=source.slice(start,end);
  const script=String.raw`$ErrorActionPreference='Stop'
$r=[Console]::In.ReadToEnd()|ConvertFrom-Json
. ([scriptblock]::Create($r.template))
$result=@()
foreach($directory in @($false,$true)){foreach($writable in @($false,$true)){foreach($copy in @(1,2)){
 if($directory){$a=[Security.AccessControl.DirectorySecurity]::new()}else{$a=[Security.AccessControl.FileSecurity]::new()}
 $a.SetSecurityDescriptorBinaryForm($templates[([int]$directory*2+[int]$writable)],[Security.AccessControl.AccessControlSections]'Owner,Access')
 $rules=@($a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])|ForEach-Object{@{sid=$_.IdentityReference.Value;rights=[int]$_.FileSystemRights;allow=($_.AccessControlType -eq 'Allow');inherited=$_.IsInherited}})
 $result+=@{directory=$directory;writable=$writable;copy=$copy;owner=$a.GetOwner([Security.Principal.SecurityIdentifier]).Value;protected=$a.AreAccessRulesProtected;rules=$rules}
}}}
ConvertTo-Json -InputObject @($result) -Depth 6 -Compress`;
  const result=spawnSync(invocation.command,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{input:JSON.stringify({template}),env:invocation.env,encoding:'utf8',windowsHide:true,timeout:15000});
  assert.equal(result.status,0,result.stderr||result.stdout);const rows=JSON.parse(result.stdout);assert.equal(rows.length,8);
  for(const row of rows){assert.equal(row.owner,'S-1-5-32-544');assert.equal(row.protected,true);assert.equal(row.rules.length,3);assert.deepEqual(row.rules.map(rule=>rule.sid).sort(),['S-1-5-18','S-1-5-19','S-1-5-32-544'].sort());
    for(const rule of row.rules){assert.equal(rule.allow,true);assert.equal(rule.inherited,false);const required=rule.sid==='S-1-5-19'?(row.writable?197055:131241):2032127;assert.equal(rule.rights&required,required);if(rule.sid==='S-1-5-19'&&!row.writable)assert.equal(rule.rights&852310,0);}
  }
});

test('native metadata validation walks a representative large tree within a bounded read-only process', {skip:process.platform!=='win32'}, async t=>{
  const root=await mkdtemp(join(tmpdir(),'qp-acl-walk-'));t.after(()=>rm(root,{recursive:true,force:true}));const invocation=createWindowsServiceSpec(input()).acl.invocation;
  const script=String.raw`$ErrorActionPreference='Stop'
${WINDOWS_FILE_INSPECTION}
$r=[Console]::In.ReadToEnd()|ConvertFrom-Json
for($i=0;$i -lt 2500;$i++){[IO.File]::WriteAllText([IO.Path]::Combine($r.root,('file-'+$i+'.txt')),'fixture')}
$watch=[Diagnostics.Stopwatch]::StartNew();$pending=[Collections.Generic.Stack[string]]::new();$pending.Push($r.root);$count=0
while($pending.Count){$path=$pending.Pop();$item=[QpServiceFiles]::Inspect($path);if($item.Linked){throw 'link'};[void][QpServiceFiles]::ReadAcl($path,$item.Directory);$count++;if($item.Directory){foreach($child in [IO.Directory]::GetFileSystemEntries($path)){$pending.Push($child)}}}
$watch.Stop();@{count=$count;elapsedMs=$watch.ElapsedMilliseconds}|ConvertTo-Json -Compress`;
  const result=spawnSync(invocation.command,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{input:JSON.stringify({root}),env:invocation.env,encoding:'utf8',windowsHide:true,timeout:45000});
  assert.equal(result.status,0,result.stderr||result.stdout);const value=JSON.parse(result.stdout);assert.equal(value.count,2501);assert.ok(value.elapsedMs<30000);t.diagnostic(`Native metadata + owner ACL read: ${value.count} entries, ${value.elapsedMs} ms; no permissions changed.`);
});

test('administrator-only isolated ACL apply validates all entries first, strips unsafe grants and remains idempotent', {skip:process.platform!=='win32'}, async t=>{
  const example=createWindowsServiceSpec(input()).acl.invocation;
  const ps=(script,value,timeout=45000)=>spawnSync(example.command,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{input:JSON.stringify(value),env:example.env,encoding:'utf8',windowsHide:true,timeout});
  const admin=ps("$p=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent());if($p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){Write-Output 'yes'}else{Write-Output 'no'}",{});
  assert.equal(admin.status,0,admin.stderr);if(admin.stdout.trim()!=='yes')return t.skip('Current process is not elevated; this test never requests UAC.');
  const parent=resolve(process.env.ProgramData||'C:\\ProgramData'),root=await mkdtemp(join(parent,'qp-acl-apply-test-'));
  assert.equal(dirname(resolve(root)).toLowerCase(),parent.toLowerCase());t.after(()=>rm(root,{recursive:true,force:true}));
  const installRoot=join(root,'code'),stateRoot=join(root,'state');await mkdir(installRoot);await mkdir(stateRoot);
  for(const [role,path] of [['install',installRoot],['state',stateRoot]]){await writeFile(join(path,'.launcher-service-owner.json'),JSON.stringify({schemaVersion:1,deploymentId:'acl-fixture',role}));for(let i=0;i<256;i++)await writeFile(join(path,`file-${i}.txt`),'fixture');}
  const spec=createWindowsServiceSpec({deploymentId:'acl-fixture',installRoot,stateRoot});
  const setup=ps(String.raw`$ErrorActionPreference='Stop';$r=[Console]::In.ReadToEnd()|ConvertFrom-Json
$paths=@($r.root)+@([IO.Directory]::GetFileSystemEntries($r.root,'*',[IO.SearchOption]::AllDirectories))
foreach($path in $paths){$d=[IO.Directory]::Exists($path);$acl=if($d){[IO.Directory]::GetAccessControl($path)}else{[IO.File]::GetAccessControl($path)};$acl.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'));if($d){[IO.Directory]::SetAccessControl($path,$acl)}else{[IO.File]::SetAccessControl($path,$acl)}}
$first=[IO.Path]::Combine($r.code,'file-0.txt');$acl=[IO.File]::GetAccessControl($first);$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-1-0'),'Modify','Allow'));[IO.File]::SetAccessControl($first,$acl)
Write-Output ([IO.File]::GetAccessControl($first).GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]'Owner,Access'))`,{root,code:installRoot});
  assert.equal(setup.status,0,setup.stderr);const before=setup.stdout.trim(),outside=join(root,'outside.txt'),hard=join(stateRoot,'hardlink.txt');await writeFile(outside,'outside');await link(outside,hard);
  const apply=()=>spawnSync(spec.acl.invocation.command,spec.acl.invocation.args,{input:spec.acl.invocation.input,env:spec.acl.invocation.env,encoding:'utf8',windowsHide:true,timeout:90000});
  const blocked=apply();assert.notEqual(blocked.status,0);assert.match(blocked.stderr,/Linked entry refused/);
  const readAcl=()=>ps("$r=[Console]::In.ReadToEnd()|ConvertFrom-Json;Write-Output ([IO.File]::GetAccessControl($r.file).GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]'Owner,Access'))",{file:join(installRoot,'file-0.txt')});
  assert.equal(readAcl().stdout.trim(),before,'failure late in state tree must leave earlier code ACL unchanged');await rm(hard);
  const started=Date.now(),first=apply();assert.equal(first.status,0,first.stderr||first.stdout);assert.equal(JSON.parse(first.stdout).aclApplied,true);const applied=readAcl().stdout.trim();assert.notEqual(applied,before);
  const second=apply();assert.equal(second.status,0,second.stderr||second.stdout);assert.equal(readAcl().stdout.trim(),applied);
  const inspected=ps(String.raw`$ErrorActionPreference='Stop'
${WINDOWS_FILE_INSPECTION}
$r=[Console]::In.ReadToEnd()|ConvertFrom-Json
$a=[QpServiceFiles]::Scan($r.code,$true,$false,1000);$b=[QpServiceFiles]::Scan($r.state,$true,$true,1000)
@{code=@($a.Problems);state=@($b.Problems)}|ConvertTo-Json -Compress`,{code:installRoot,state:stateRoot});
  assert.equal(inspected.status,0,inspected.stderr);assert.deepEqual(JSON.parse(inspected.stdout),{code:[],state:[]});assert.equal(await readFile(outside,'utf8'),'outside');t.diagnostic(`Two native ACL passes over 516 owned entries: ${Date.now()-started} ms.`);
});

test('native read-only tree scan rejects hardlinks and junctions without following them, bounds entries and keeps ACL checks', {skip:process.platform!=='win32'}, async t=>{
  const root=await mkdtemp(join(tmpdir(),'service-metadata-review-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const ordinary=join(root,'ordinary'),linked=join(root,'linked'),outside=join(root,'outside');
  for(const directory of [ordinary,linked,outside])await mkdir(directory);
  await mkdir(join(ordinary,'child'));await writeFile(join(ordinary,'child','entry.txt'),'unchanged');
  await writeFile(join(outside,'entry.txt'),'outside');await link(join(outside,'entry.txt'),join(linked,'hard.txt'));
  await symlink(outside,join(linked,'junction'),'junction');
  const script=String.raw`$ErrorActionPreference='Stop'
$env:PSModulePath=[IO.Path]::Combine($PSHOME,'Modules')
${WINDOWS_FILE_INSPECTION}
$r=[Console]::In.ReadToEnd()|ConvertFrom-Json
$plain=[QpServiceFiles]::Scan($r.ordinary,$false,$false,3)
$linked=[QpServiceFiles]::Scan($r.linked,$false,$false,3)
$permissions=[QpServiceFiles]::Scan($r.linked,$true,$true,3)
$bounded=$false;try{[void][QpServiceFiles]::Scan($r.ordinary,$false,$false,2)}catch{$bounded=$true}
$missing=$false;try{[void][QpServiceFiles]::Inspect([IO.Path]::Combine($r.ordinary,'missing'))}catch{$missing=$true}
# ACL variations are in-memory only. No filesystem ACL is modified.
function CheckAcl($owner,$write,$isRoot,$rights,$extraSid,$extraRights,$deny,$inheritOnly){
 $acl=[Security.AccessControl.DirectorySecurity]::new()
 $acl.SetOwner([Security.Principal.SecurityIdentifier]::new($owner))
 $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-5-19'),$rights,'Allow'))
 if($extraSid){$inherit=if($inheritOnly){[Security.AccessControl.InheritanceFlags]::ContainerInherit}else{[Security.AccessControl.InheritanceFlags]::None};$prop=if($inheritOnly){[Security.AccessControl.PropagationFlags]::InheritOnly}else{[Security.AccessControl.PropagationFlags]::None};$kind=if($deny){'Deny'}else{'Allow'};$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($extraSid),$extraRights,$inherit,$prop,$kind))}
 $problems=[Collections.Generic.HashSet[string]]::new();[QpServiceFiles]::CheckAcl($acl,$write,$isRoot,$problems);return @($problems)
}
$unknown='S-1-5-21-111111111-222222222-333333333-1234'
@{plain=@{count=$plain.Count;problems=@($plain.Problems)};linked=@{count=$linked.Count;problems=@($linked.Problems)};permissionProblems=@($permissions.Problems);bounded=$bounded;missing=$missing;
 code=@(CheckAcl 'S-1-5-32-544' $false $true 'ReadAndExecute' '' '' $false $false);
 state=@(CheckAcl 'S-1-5-19' $true $false 'Modify' '' '' $false $false);
 stateRoot=@(CheckAcl 'S-1-5-19' $true $true 'Modify' '' '' $false $false);
 untrusted=@(CheckAcl $unknown $false $true 'ReadAndExecute' $unknown 'Modify' $false $false);
 denied=@(CheckAcl 'S-1-5-32-544' $false $true 'ReadAndExecute' 'S-1-1-0' 'Read' $true $false);
 insufficient=@(CheckAcl 'S-1-5-32-544' $true $false 'Read' '' '' $false $false);
 inheritOnly=@(CheckAcl 'S-1-5-32-544' $false $true 'ReadAndExecute' $unknown 'Modify' $false $true)}|ConvertTo-Json -Depth 5 -Compress`;
  const invocation=buildWindowsServicePermissionInvocation(input());
  const result=spawnSync(invocation.command,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{input:JSON.stringify({ordinary,linked}),env:invocation.env,encoding:'utf8',windowsHide:true,timeout:15000});
  assert.equal(result.status,0,result.stderr||result.stdout);const value=JSON.parse(result.stdout);
  assert.deepEqual(value.plain,{count:3,problems:[]});assert.deepEqual(value.linked,{count:3,problems:['tree-link']});assert.ok(value.permissionProblems.includes('tree-linked-entry'));
  assert.equal(value.bounded,true);assert.equal(value.missing,true);
  assert.deepEqual(value.code,[]);assert.deepEqual(value.state,[]);assert.deepEqual(value.inheritOnly,[]);
  assert.ok(value.stateRoot.includes('untrusted-owner'));assert.ok(value.untrusted.includes('untrusted-owner'));assert.ok(value.untrusted.includes('unsafe-write-grant'));
  assert.ok(value.denied.includes('service-access-denied'));assert.ok(value.insufficient.includes('localservice-rights-missing'));
  assert.equal(await readFile(join(ordinary,'child','entry.txt'),'utf8'),'unchanged');assert.equal(await readFile(join(outside,'entry.txt'),'utf8'),'outside');
});
