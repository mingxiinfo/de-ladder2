import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import path from 'node:path';
import {WINDOWS_FILE_INSPECTION} from './windows-file-inspection.mjs';

export const WINDOWS_SERVICE_SOURCES = Object.freeze([
  'https://raw.githubusercontent.com/winsw/winsw/v2.14.2/doc/xmlConfigFile.md',
  'https://raw.githubusercontent.com/winsw/winsw/v2.14.2/doc/loggingAndErrorReporting.md',
  'https://raw.githubusercontent.com/winsw/winsw/v2.14.2/src/WinSW/Program.cs',
  'https://learn.microsoft.com/en-us/windows/win32/services/localservice-account',
]);

/** Pure plan. No writes, service registration, elevation, or custom program/arguments. */
export function createWindowsServiceSpec(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('服务配置必须是对象。');
  for (const name of Object.keys(input)) if (!['deploymentId', 'installRoot', 'stateRoot'].includes(name)) throw invalid('不接受自定义程序、参数、账户或环境变量。');
  if (typeof input.deploymentId !== 'string' || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(input.deploymentId) || input.deploymentId.length > 63) throw invalid('deploymentId 无效。');
  const installRoot = windowsPath(input.installRoot), stateRoot = windowsPath(input.stateRoot);
  if([installRoot,stateRoot].some(value=>/[^\x20-\x7e]/.test(value)))throw invalid('Windows 原生服务的程序和数据目录必须使用英文路径（ASCII，可含空格），以满足随包 PostgreSQL 的路径要求。');
  if (contains(installRoot, stateRoot) || contains(stateRoot, installRoot)) throw invalid('代码安装目录与可写状态目录必须互不包含。');
  const serviceId = `QPJoyLauncher${createHash('sha256').update(input.deploymentId).digest('hex').slice(0, 16)}`;
  const paths = {
    installRoot, stateRoot,
    node: path.win32.join(installRoot, 'runtime', 'node.exe'),
    supervisor: path.win32.join(installRoot, 'packages', 'launcher-runtime', 'src', 'cli.mjs'),
    wrapper: path.win32.join(installRoot, 'service', `${serviceId}.exe`),
    xml: path.win32.join(installRoot, 'service', `${serviceId}.xml`),
    config: path.win32.join(stateRoot, 'runtime.json'), logs: path.win32.join(stateRoot, 'logs'),
    stopSignal: path.win32.join(stateRoot, 'runtime.stop'), status: path.win32.join(stateRoot, 'runtime-status.json'),
  };
  Object.values(paths).forEach(windowsPath);
  const startArguments = `${quote(paths.supervisor)} run --config ${quote(paths.config)}`;
  const stopArguments = `${quote(paths.supervisor)} stop --config ${quote(paths.config)}`;
  const xml = [
    '<?xml version="1.0" encoding="utf-8"?>', '<!-- WinSW 2.14.2; managed by QPJoy Launcher. No secrets in this XML. -->', '<service>',
    `  <id>${serviceId}</id>`, `  <name>QPJoy Launcher ${escapeXml(input.deploymentId)}</name>`,
    '  <description>Persistent Internal runtime supervisor; independent of the bootstrap console.</description>',
    `  <executable>${escapeXml(paths.node)}</executable>`, `  <startarguments>${escapeXml(startArguments)}</startarguments>`,
    `  <stopexecutable>${escapeXml(paths.node)}</stopexecutable>`, `  <stoparguments>${escapeXml(stopArguments)}</stoparguments>`,
    `  <workingdirectory>${escapeXml(installRoot)}</workingdirectory>`,
    '  <serviceaccount><domain>NT AUTHORITY</domain><user>LocalService</user></serviceaccount>',
    '  <startmode>Automatic</startmode>', '  <delayedAutoStart>true</delayedAutoStart>',
    '  <stoptimeout>45 sec</stoptimeout>', '  <stopparentprocessfirst>true</stopparentprocessfirst>',
    '  <onfailure action="restart" delay="10 sec"/>', '  <onfailure action="restart" delay="30 sec"/>', '  <onfailure action="restart" delay="60 sec"/>', '  <resetfailure>1 hour</resetfailure>',
    `  <logpath>${escapeXml(paths.logs)}</logpath>`, '  <log mode="roll-by-size"><sizeThreshold>10240</sizeThreshold><keepFiles>8</keepFiles></log>',
    '  <env name="NODE_ENV" value="production"/>', '  <env name="NODE_OPTIONS" value=""/>', '  <env name="NODE_PATH" value=""/>', '  <env name="NODE_EXTRA_CA_CERTS" value=""/>', '</service>', '',
  ].join('\n');
  const normalized = { deploymentId: input.deploymentId, installRoot, stateRoot };
  const ownershipMarkers = ['install', 'state'].map(role => ({
    path: path.win32.join(role === 'install' ? installRoot : stateRoot, '.launcher-service-owner.json'),
    content: JSON.stringify({ schemaVersion: 1, deploymentId: input.deploymentId, role }) + '\n',
  }));
  const commands = Object.fromEntries(['install', 'start', 'status', 'stop', 'uninstall'].map(action => [action, serviceCommand(paths, action)]));
  return {
    schemaVersion: 1, serviceId, deploymentId: input.deploymentId, account: { name: 'NT AUTHORITY\\LocalService', sid: 'S-1-5-19' }, paths, xml, commands, ownershipMarkers,
    wrapperArtifact: { id: 'winsw-windows-x64', version: '2.14.2', manifest: 'inventory/launcher-runtime-artifacts.json', copyTo: paths.wrapper },
    acl: { installRoot: { serviceRights: 'ReadAndExecute', ownerSid: 'S-1-5-32-544' }, stateRoot: { serviceRights: 'Modify', ownerSid: 'S-1-5-32-544' }, fullControlSids: ['S-1-5-18', 'S-1-5-32-544'], invocation: buildAclInvocation(normalized) },
    capabilities: { planOnly: true, installationExecuted: false, requiresElevation: true, runsWithoutGui: true, privilegedNetworkOperations: false },
    requirements: [
      'Copy checksum-verified WinSW to wrapper and write its same-name XML. WinSW v2 does not accept an arbitrary XML argument.',
      'Claim empty dedicated roots, copy dependencies and runtime.json, create the supplied ownership markers, then apply the LocalService ACL and run the read-only permission preflight. Never mark preexisting unrelated directories as owned.',
      'Parent directories must prevent unprivileged deletion/replacement of roots. Junctions, symlinks and replaceable ancestors are rejected.',
      'Install/start/stop/uninstall require an already elevated process: WinSW v2 otherwise prompts for UAC automatically.',
      'CLI stop must wait for runtime-status.json.state=stopped after writing runtime.stop. Supervisor must drain API/Identity/database and exit within 30 seconds.',
      'LocalService cannot reuse the desktop SSH agent or perform privileged WireGuard/firewall setup. This plan does not establish complete system installation.',
    ], sources: WINDOWS_SERVICE_SOURCES,
  };
}

/** Only fixed actions. stopwait waits for SCM instead of merely requesting stop. */
export function buildWindowsServiceCommand(input, action) {
  const spec = createWindowsServiceSpec(input);
  if (!Object.hasOwn(spec.commands, action)) throw invalid('不支持此服务操作。');
  return spec.commands[action];
}
function serviceCommand(paths, action) {
  return { command: paths.wrapper, args: [action === 'stop' ? 'stopwait' : action], cwd: path.win32.dirname(paths.wrapper), shell: false, windowsHide: true,
    timeoutMs: action === 'stop' ? 60_000 : 30_000, requiresElevation: action !== 'status', executableMustBeVerified: true };
}

/** WinSW v2 calls every non-Stopped SCM state Started; that is not readiness. */
export function parseWinSwStatus(result) {
  if (!result || result.exitCode !== 0 || result.timedOut || result.outputLimited || result.error) return { state: 'unknown', ready: false };
  const states = { NonExistent: 'not-installed', Started: 'running-or-transitioning', Stopped: 'stopped' };
  return { state: states[String(result.stdout ?? '').trim()] ?? 'unknown', ready: false };
}

/** Read-only local elevation, SCM identity, reparse-point and ACL inspection. */
export async function inspectWindowsServicePermissions(input, { probe, platform = process.platform } = {}) {
  const spec = createWindowsServiceSpec(input), checks = [];
  const add = (id, status, message) => checks.push({ id, status, message });
  if (platform !== 'win32') return { status: 'blocked', checks: [{ id: 'platform', status: 'blocked', message: 'Windows 服务权限预检只能在 Windows 上执行。' }] };
  let snapshot;
  try { snapshot = await (probe ?? probeWindows)(spec); }
  catch { return { status: 'blocked', checks: [{ id: 'probe', status: 'blocked', message: '无法完整读取 Windows 服务权限；未执行服务操作。' }] }; }
  if (!snapshot || snapshot.schemaVersion !== 1 || typeof snapshot.elevated !== 'boolean' || !Array.isArray(snapshot.missingFiles)
    || !Array.isArray(snapshot.problems) || !['not-installed', 'owned', 'foreign', 'unknown'].includes(snapshot.service)) {
    return { status: 'blocked', checks: [{ id: 'probe', status: 'blocked', message: 'Windows 权限探测结果无效。' }] };
  }
  add('elevation', snapshot.elevated ? 'passed' : 'blocked', snapshot.elevated ? '当前进程已提升，可执行后续显式服务操作。' : '当前进程未提升；调用 WinSW 安装或启停会触发 UAC。');
  add('files', snapshot.missingFiles.length ? 'blocked' : 'passed', snapshot.missingFiles.length ? '受控代码、wrapper/XML 或 runtime.json 尚未全部就绪。' : '所需服务文件存在。');
  add('acl', snapshot.problems.length ? 'blocked' : 'passed', snapshot.problems.length ? '目录存在重解析点、弱 ACL、不可读状态或可替换父目录。' : '受控目录 ACL 与 LocalService 权限符合要求。');
  add('service-ownership', ['foreign', 'unknown'].includes(snapshot.service) ? 'blocked' : 'passed', snapshot.service === 'unknown' ? '无法读取 SCM 服务身份，必须在有权查询的环境复检。' : snapshot.service === 'foreign' ? '相同服务 ID 已被其他程序或账户占用。' : snapshot.service === 'owned' ? '已有服务的路径和账户匹配。' : '服务尚未注册。');
  return { status: checks.some(check => check.status === 'blocked') ? 'blocked' : 'passed', checks,
    details: { missingFiles: snapshot.missingFiles, problems: snapshot.problems, service: snapshot.service },
    capabilities: { permissionsOnly: true, serviceRunningVerified: false, installationExecuted: false } };
}

function windowsPath(value) {
  if (typeof value !== 'string' || !/^[a-z]:[\\/]/i.test(value) || /[%<>"|?*\x00-\x1f\x7f]/.test(value) || value.slice(2).includes(':') || value.length > 240) throw invalid('路径必须是无变量、控制字符或设备语法的 Windows 绝对本机路径。');
  const parts = value.slice(3).split(/[\\/]/);
  if (!parts.length || parts.some(part => !part || part === '.' || part === '..' || /^[ ]|[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw invalid('路径不能包含空段、相对段、设备名或尾部点/空格。');
  const normalized = path.win32.normalize(value);
  return normalized[0].toUpperCase() + normalized.slice(1);
}
function contains(root, candidate) { const relative = path.win32.relative(root.toLowerCase(), candidate.toLowerCase()); return !relative || (!relative.startsWith('..\\') && relative !== '..' && !path.win32.isAbsolute(relative)); }
function invalid(message) { return Object.assign(new Error(message), { code: 'INVALID_WINDOWS_SERVICE_CONFIG' }); }
function escapeXml(value) { return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;'); }
function quote(value) { return `"${value}"`; }

function powerShellInvocation(script, input) {
  const systemRoot = windowsPath(process.env.SystemRoot || 'C:\\Windows');
  return { command: path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], input: JSON.stringify(input), shell: false, windowsHide: true, timeoutMs: 30_000, maxOutputBytes: 128 * 1024,
    env: { ...process.env, PSModulePath: path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules') } };
}
function buildAclInvocation(input) { return { ...powerShellInvocation(ACL_APPLY_SCRIPT, input), requiresElevation: true, mutatesPermissions: true }; }
export function buildWindowsServicePermissionInvocation(input) {
  const spec = createWindowsServiceSpec(input);
  return { ...powerShellInvocation(PERMISSION_PROBE_SCRIPT, { ...spec.paths, serviceId: spec.serviceId, deploymentId: spec.deploymentId }), readOnly: true };
}
async function probeWindows(spec) {
  const invocation = powerShellInvocation(PERMISSION_PROBE_SCRIPT, { ...spec.paths, serviceId: spec.serviceId, deploymentId: spec.deploymentId });
  return new Promise((resolve, reject) => {
    const child = execFile(invocation.command, invocation.args, { shell: false, windowsHide: true, timeout: invocation.timeoutMs, maxBuffer: invocation.maxOutputBytes, encoding: 'utf8', env: invocation.env }, (error, stdout) => {
      if (error) { reject(new Error('权限探测失败。')); return; }
      try { resolve(JSON.parse(stdout.replace(/^\uFEFF/, '').trim())); } catch { reject(new Error('权限探测输出无效。')); }
    });
    child.stdin.on('error', () => {}); child.stdin.end(invocation.input);
  });
}

// JSON stdin is data, never interpolated PowerShell. This material is not executed by this module.
const ACL_APPLY_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Elevation required; no ACL changed.' }
${WINDOWS_FILE_INSPECTION}
$all = [Collections.Generic.List[object]]::new()
$trusted = @('S-1-5-18', 'S-1-5-32-544')
$ancestorTrusted = $trusted + @('S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
foreach ($root in @($request.installRoot, $request.stateRoot)) {
  $rootItem = [QpServiceFiles]::Inspect($root)
  if ($rootItem.Linked -or -not $rootItem.Directory) { throw 'Linked service directory refused.' }
  $ancestor = [IO.Path]::GetDirectoryName($root)
  while ($ancestor) {
    $item = [QpServiceFiles]::Inspect($ancestor)
    if ($item.Linked -or -not $item.Directory) { throw 'Reparse point refused.' }
    $acl = [QpServiceFiles]::ReadAcl($ancestor,$true)
    if ($ancestorTrusted -notcontains $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value) { throw 'Untrusted ancestor owner; no ACL changed.' }
    foreach ($ace in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
      if ($ace.AccessControlType -eq 'Allow' -and -not ($ace.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and $ancestorTrusted -notcontains $ace.IdentityReference.Value -and ([int64]$ace.FileSystemRights -band 852032)) { throw 'Replaceable ancestor; no ACL changed.' }
    }
    $ancestor = [IO.Path]::GetDirectoryName($ancestor)
  }
  $marker = [IO.Path]::Combine($root,'.launcher-service-owner.json')
  $markerItem = [QpServiceFiles]::Inspect($marker)
  if ($markerItem.Linked -or $markerItem.Directory) { throw 'Linked ownership marker refused.' }
  $owner = [IO.File]::ReadAllText($marker) | ConvertFrom-Json
  $role = if ($root -eq $request.installRoot) { 'install' } else { 'state' }
  if ($owner.schemaVersion -ne 1 -or $owner.deploymentId -ne $request.deploymentId -or $owner.role -ne $role) { throw 'Unowned service directory; no ACL changed.' }
  $pending = [Collections.Generic.Stack[string]]::new(); $pending.Push($root)
  while ($pending.Count) {
    $path = $pending.Pop(); $item = [QpServiceFiles]::Inspect($path)
    if ($item.Linked) { throw 'Linked entry refused.' }
    if ($all.Count -ge 50000) { throw 'Service tree too large.' }
    $writable = $root -eq $request.stateRoot
    $ownerSid = [QpServiceFiles]::ReadAcl($path,$item.Directory).GetOwner([Security.Principal.SecurityIdentifier]).Value
    if ($trusted -notcontains $ownerSid -and -not ($writable -and $path -ne $root -and $ownerSid -eq 'S-1-5-19')) { throw 'Untrusted entry owner; no ACL changed.' }
    $all.Add([pscustomobject]@{ Path=$path; Directory=$item.Directory; Writable=$writable })
    if ($item.Directory) { foreach ($child in [IO.Directory]::GetFileSystemEntries($path)) { if ($all.Count + $pending.Count -ge 50000) { throw 'Service tree too large.' }; $pending.Push($child) } }
  }
}
# Construct exactly four immutable templates after every entry passed validation.
# SetAccessControl clears a security object's modification flags, so each target
# gets a fresh object initialized from the cached Owner+Access binary descriptor.
$templates = @{}
foreach ($directory in @($false,$true)) { foreach ($writable in @($false,$true)) {
  if ($directory) { $acl = [Security.AccessControl.DirectorySecurity]::new(); $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit' }
  else { $acl = [Security.AccessControl.FileSecurity]::new(); $inherit = [Security.AccessControl.InheritanceFlags]::None }
  $acl.SetAccessRuleProtection($true, $false)
  $acl.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))
  foreach ($sid in @('S-1-5-18', 'S-1-5-32-544', 'S-1-5-19')) {
    $rights = if ($sid -ne 'S-1-5-19') { [Security.AccessControl.FileSystemRights]::FullControl } elseif ($writable) { [Security.AccessControl.FileSystemRights]::Modify } else { [Security.AccessControl.FileSystemRights]::ReadAndExecute }
    $rule = [Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid), $rights, $inherit, [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)
    $acl.AddAccessRule($rule)
  }
  $templates[([int]$directory * 2 + [int]$writable)] = $acl.GetSecurityDescriptorBinaryForm()
} }
foreach ($entry in $all) {
  $current = [QpServiceFiles]::Inspect($entry.Path)
  if ($current.Linked -or $current.Directory -ne $entry.Directory) { throw 'Entry changed before ACL application.' }
  if ($entry.Directory) { $acl = [Security.AccessControl.DirectorySecurity]::new() } else { $acl = [Security.AccessControl.FileSecurity]::new() }
  $acl.SetSecurityDescriptorBinaryForm($templates[([int]$entry.Directory * 2 + [int]$entry.Writable)], [Security.AccessControl.AccessControlSections]'Owner,Access')
  if ($entry.Directory) { [IO.Directory]::SetAccessControl($entry.Path,$acl) } else { [IO.File]::SetAccessControl($entry.Path,$acl) }
}
Write-Output '{"schemaVersion":1,"aclApplied":true}'
`;

const PERMISSION_PROBE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
${WINDOWS_FILE_INSPECTION}
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
$missing = [Collections.Generic.List[string]]::new(); $problems = [Collections.Generic.List[string]]::new()
$trusted = @('S-1-5-18', 'S-1-5-32-544')
$ancestorTrusted = $trusted + @('S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
foreach ($file in @($request.node, $request.supervisor, $request.wrapper, $request.xml, $request.config)) { if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { $missing.Add($file) } }
$count = 0
foreach ($root in @($request.installRoot, $request.stateRoot)) {
  if (-not (Test-Path -LiteralPath $root -PathType Container)) { $problems.Add('missing-root'); continue }
  $marker = Join-Path $root '.launcher-service-owner.json'
  if (-not (Test-Path -LiteralPath $marker -PathType Leaf)) { $problems.Add('missing-owner-marker'); continue }
  $ancestor = [IO.Path]::GetDirectoryName($root)
  $linkedAncestor = $false
  while ($ancestor) {
    $item = [QpServiceFiles]::Inspect($ancestor)
    if ($item.Linked) { $problems.Add('ancestor-reparse'); $linkedAncestor = $true; break }
    $acl = [QpServiceFiles]::ReadAcl($ancestor,$item.Directory)
    foreach ($ace in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
      if (($ace.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -or $ace.AccessControlType -ne 'Allow') { continue }
      $sid = $ace.IdentityReference.Value
      if ($ancestorTrusted -notcontains $sid -and ([int64]$ace.FileSystemRights -band 852032)) { $problems.Add('replaceable-ancestor'); break }
    }
    $ancestor = [IO.Path]::GetDirectoryName($ancestor)
  }
  if ($linkedAncestor) { continue }
  $rootItem = [QpServiceFiles]::Inspect($root); $markerItem = [QpServiceFiles]::Inspect($marker)
  if ($rootItem.Linked -or $markerItem.Linked) { $problems.Add('linked-owner-marker'); continue }
  $ownerMarker = Get-Content -LiteralPath $marker -Raw | ConvertFrom-Json
  $role = if ($root -eq $request.installRoot) { 'install' } else { 'state' }
  if ($ownerMarker.schemaVersion -ne 1 -or $ownerMarker.deploymentId -ne $request.deploymentId -or $ownerMarker.role -ne $role) { $problems.Add('foreign-owner-marker'); continue }
  $scan = [QpServiceFiles]::Scan($root,$true,($root -eq $request.stateRoot),(50000-$count)); $count += $scan.Count
  foreach ($problem in $scan.Problems) { $problems.Add($problem) }
}
$service = 'not-installed'
try {
  $installed = Get-CimInstance Win32_Service -Filter ('Name=' + [char]39 + $request.serviceId + [char]39)
  if ($installed) {
    if ($installed.PathName -eq ([char]34 + $request.wrapper + [char]34) -and $installed.StartName -eq 'NT AUTHORITY\LocalService') { $service = 'owned' } else { $service = 'foreign' }
  }
} catch { $service = 'unknown' }
[pscustomobject]@{ schemaVersion=1; elevated=$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator); missingFiles=@($missing.ToArray()); problems=@($problems.ToArray() | Select-Object -Unique); service=$service } | ConvertTo-Json -Compress
`;
