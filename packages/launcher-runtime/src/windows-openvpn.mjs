import { createHash } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { renderOpenVpnSite, openVpnNames } from './openvpn-site.mjs';
import { command } from './io.mjs';

// Official MSI, downloaded without execution and Authenticode-verified on 2026-12-02.
export const OPENVPN_WINDOWS_ARTIFACT = Object.freeze({ id: 'openvpn-windows-x64', version: '2.6.23-I002',
  filename: 'OpenVPN-2.6.23-I002-amd64.msi', url: 'https://build.openvpn.net/downloads/releases/OpenVPN-2.6.23-I002-amd64.msi',
  sha256: '31809e97debe44c12be06ed892c2a43e55b67b31cb852827b7ec8f2d6c0b8dc6', size: 5959680,
  signer: 'OpenVPN Inc.', fileVersion: '2.6.23.0', features: 'OpenVPN,Drivers,Drivers.Wintun' });
const WINSW_HASH = '77bc980a0ad882ada588d7682ad4281fcdf4a540e6dd599e35d3a28d1f622448';
const hash = value => createHash('sha256').update(value).digest('hex');
const fail = message => Object.assign(new Error(message), { code: 'SITE_NETWORK_PUBLIC' });
const xml = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
const quoted = value => `"${value}"`;
function localPath(value) {
  if (typeof value !== 'string' || !/^[A-Za-z]:\\/.test(value) || /[^\x20-\x7e]|[%<>"|?*]/.test(value) || value.slice(2).includes(':')
    || value.slice(3).split('\\').some(part => !part || part === '.' || part === '..' || /^[ ]|[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw fail('OpenVPN 服务目录必须是受保护的本机英文路径。');
  return path.win32.normalize(value);
}

/** Pure specification. The network service is independent of the unprivileged business service. */
export function createWindowsOpenVpnSpec(profile, pki, { installRoot, programFiles = process.env.ProgramFiles || 'C:\\Program Files', programData = process.env.ProgramData || 'C:\\ProgramData' } = {}) {
  if (profile?.internal?.os !== 'windows') throw fail('Windows OpenVPN 执行器仅支持 Windows Internal。');
  if ([profile.internal?.ports?.identity, profile.internal?.ports?.dns].some(port => !Number.isInteger(port) || port < 1 || port > 65535)) throw fail('OpenVPN 防火墙服务端口无效。');
  const rendered = renderOpenVpnSite(profile, pki), { names } = rendered;
  programFiles = localPath(programFiles); programData = localPath(programData); installRoot = localPath(installRoot);
  const expectedRoot = path.win32.join(programFiles, `QPJoyLauncher-${hash(profile.deploymentId).slice(0, 16)}`);
  if (installRoot.toLowerCase() !== expectedRoot.toLowerCase()) throw fail('OpenVPN 安装材料必须来自本部署受保护的 Launcher 目录。');
  const codeRoot = path.win32.join(programFiles, `QPJoyOpenVPN-${names.suffix}`), stateRoot = path.win32.join(programData, `QPJoyOpenVPN-${names.suffix}`);
  const paths = { installRoot, codeRoot, stateRoot, executable: path.win32.join(programFiles, 'OpenVPN', 'bin', 'openvpn.exe'),
    tapctl: path.win32.join(programFiles, 'OpenVPN', 'bin', 'tapctl.exe'), sourceWrapper: path.win32.join(installRoot, 'payload', 'service', 'WinSW-x64.exe'),
    installer: path.win32.join(installRoot, 'payload', 'openvpn', OPENVPN_WINDOWS_ARTIFACT.filename),
    wrapper: path.win32.join(codeRoot, `${names.serviceId}.exe`), xml: path.win32.join(codeRoot, `${names.serviceId}.xml`),
    confFile: path.win32.join(codeRoot, 'internal.ovpn'), ownerFile: path.win32.join(codeRoot, 'owner.json'),
    stateOwnerFile: path.win32.join(stateRoot, 'owner.json'), statusFile: path.win32.join(stateRoot, 'openvpn-status.txt') };
  const config = rendered.clientConfig;
  const argumentsText = `--config ${quoted(paths.confFile)} --status ${quoted(paths.statusFile)} 2 --status-version 3`;
  const serviceXml = ['<?xml version="1.0" encoding="utf-8"?>', '<service>', `  <id>${names.serviceId}</id>`,
    `  <name>QPJoy OpenVPN ${profile.deploymentId}</name>`, `  <executable>${xml(paths.executable)}</executable>`, `  <arguments>${xml(argumentsText)}</arguments>`,
    `  <workingdirectory>${xml(codeRoot)}</workingdirectory>`, '  <serviceaccount><domain>NT AUTHORITY</domain><user>SYSTEM</user></serviceaccount>',
    '  <startmode>Automatic</startmode>', '  <stoptimeout>20 sec</stoptimeout>', '  <onfailure action="restart" delay="5 sec"/>',
    '  <onfailure action="restart" delay="15 sec"/>', '  <resetfailure>1 hour</resetfailure>', `  <logpath>${xml(stateRoot)}</logpath>`,
    '  <log mode="roll-by-size"><sizeThreshold>2048</sizeThreshold><keepFiles>4</keepFiles></log>', '</service>', ''].join('\n');
  return { schemaVersion: 1, deploymentId: profile.deploymentId, serviceId: names.serviceId, interface: names.windowsInterface, paths, config, xml: serviceXml,
    configHash: hash(config), xmlHash: hash(serviceXml), wrapperHash: WINSW_HASH, artifact: OPENVPN_WINDOWS_ARTIFACT,
    localAddress: rendered.internalAddress, domesticAddress: rendered.domesticAddress, clientSubnet: rendered.clientSubnet,
    tcpPorts: [profile.internal.ports.identity, profile.internal.ports.dns], udpPorts: [profile.internal.ports.dns],
    firewallPrefix: `QPJoyOVPN-${names.suffix}`, programFiles, programData };
}

/** JSON stdin carries secrets. No profile, path, password or certificate is interpolated into PowerShell. */
export function buildWindowsOpenVpnInvocation(profile, pki, options = {}, action = 'inspect') {
  if (!['inspect', 'prepare', 'start', 'stop'].includes(action)) throw fail('OpenVPN 服务操作无效。');
  const spec = createWindowsOpenVpnSpec(profile, pki, options), systemRoot = localPath(process.env.SystemRoot || 'C:\\Windows');
  // Compress only this immutable source, never request data; keep below CreateProcess's command-line limit.
  const source = gzipSync(Buffer.from(SCRIPT)).toString('base64');
  const loader = `$stream=[IO.MemoryStream]::new([Convert]::FromBase64String('${source}'));$zip=[IO.Compression.GZipStream]::new($stream,[IO.Compression.CompressionMode]::Decompress);$reader=[IO.StreamReader]::new($zip);try{& ([ScriptBlock]::Create($reader.ReadToEnd()))}finally{$reader.Dispose();$zip.Dispose();$stream.Dispose()}`;
  return { command: path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(loader, 'utf16le').toString('base64')],
    input: JSON.stringify({ ...spec, action }), timeout: action === 'prepare' ? 300_000 : 30_000,
    env: { ...process.env, PSModulePath: path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules') }, readOnly: action === 'inspect' };
}

function receipt(value, spec) {
  if (value?.schemaVersion !== 1 || value.serviceId !== spec.serviceId || value.configHash !== spec.configHash || value.interface !== spec.interface
      || typeof value.prepared !== 'boolean' || typeof value.localReady !== 'boolean' || typeof value.serviceRunning !== 'boolean') throw fail('OpenVPN 安装状态无法核实。');
  return { ...value, scope: 'site-tunnel', protocol: 'openvpn', h2iReady: false, codeRoot: spec.paths.codeRoot, stateRoot: spec.paths.stateRoot,
    confFile: spec.paths.confFile, statusFile: spec.paths.statusFile, executable: spec.paths.executable, xmlHash: spec.xmlHash };
}
export async function inspectWindowsOpenVpn(profile, pki, options = {}) {
  const { run = command, signal, platform = process.platform } = options;
  if (platform !== 'win32') throw fail('此检查只能在 Windows 上执行。');
  const invocation = buildWindowsOpenVpnInvocation(profile, pki, options), result = await run(invocation.command, invocation.args, { ...invocation, signal });
  if (result.code !== 0 || result.expired || result.aborted) throw fail('OpenVPN 程序、权限或服务归属检查失败。');
  try { return receipt(JSON.parse(result.stdout.replace(/^\uFEFF/, '')), createWindowsOpenVpnSpec(profile, pki, options)); }
  catch (error) { if (error.code === 'SITE_NETWORK_PUBLIC') throw error; throw fail('OpenVPN 状态返回无效。'); }
}

/** Called only by the explicit privileged installation task. Never installs on an inspection request. */
export async function installWindowsOpenVpn(profile, pki, options = {}) {
  const { run = command, signal, platform = process.platform, onProgress = async () => {}, wait = delay, readyTimeoutMs = 60_000, now = Date.now } = options;
  if (platform !== 'win32') throw fail('此安装只能在 Windows 上执行。');
  const spec = createWindowsOpenVpnSpec(profile, pki, options);
  for (const action of ['prepare', 'start']) {
    signal?.throwIfAborted(); await onProgress(action === 'prepare' ? 'openvpn-installing' : 'openvpn-connecting');
    const invocation = buildWindowsOpenVpnInvocation(profile, pki, options, action), result = await run(invocation.command, invocation.args, { ...invocation, signal });
    if (result.code !== 0 || result.expired || result.aborted) {
      // Never uninstall a shared official MSI or delete another service/adapter on failure.
      const reason = String(result.stderr ?? '').match(/QPLOVPN:([A-Z_]+)/)?.[1];
      const messages = { ELEVATION: '请以管理员身份运行安装程序。', EXISTING_OPENVPN: '已安装其他版本或位置的 OpenVPN，请先核对，当前安装不会覆盖。',
        MSI_REBOOT: 'OpenVPN 驱动需要重启 Windows，重启后可以重试。', MSI_FAILED: 'OpenVPN 官方组件安装失败，请检查 Windows Installer 日志。',
        FOREIGN_OWNER: '同名 OpenVPN 服务、目录、网卡或防火墙规则已被占用，未覆盖。', UNSAFE_PATH: 'OpenVPN 程序或配置目录权限不安全，未启动服务。',
        ARTIFACT: 'OpenVPN 或 WinSW 安装组件校验失败，请重新获取完整安装包。' };
      throw fail(messages[reason] ?? 'OpenVPN 安装未完成；已保留部署记录，可以核对日志后重试。');
    }
    receipt(JSON.parse(result.stdout.replace(/^\uFEFF/, '')), spec);
  }
  const deadline = now() + readyTimeoutMs; let lastReason;
  while (now() < deadline) {
    signal?.throwIfAborted();
    const state = await inspectWindowsOpenVpn(profile, pki, options);
    lastReason = state.reason;
    if (state.prepared && state.serviceRunning && state.localReady) return { ...state, status: 'installed' };
    await wait(500, undefined, { signal });
  }
  throw fail(lastReason === 'firewall-policy' ? 'Windows 的有效防火墙策略未允许本部署规则，请检查域策略或防火墙设置。'
    : 'OpenVPN 数据链路探测未通过；请检查公网服务器端口，并允许 Internal 到 Domestic 隧道地址的 ICMP Echo。');
}

/** Non-administrator health probe for the LocalService supervisor; never opens VPN private keys. */
export async function healthWindowsOpenVpn(profile, installed, { run = command, signal, platform = process.platform,
  programFiles = process.env.ProgramFiles || 'C:\\Program Files', programData = process.env.ProgramData || 'C:\\ProgramData' } = {}) {
  const names = openVpnNames(profile?.deploymentId);
  if (platform !== 'win32' || profile.internal?.os !== 'windows' || profile.network?.site?.driver !== 'openvpn'
      || installed?.schemaVersion !== 1 || installed.serviceId !== names.serviceId || installed.interface !== names.windowsInterface || !/^[a-f0-9]{64}$/.test(installed.configHash ?? '')) return { healthy: false, connected: false, reason: 'invalid-receipt' };
  programFiles = localPath(programFiles); programData = localPath(programData);
  const codeRoot = path.win32.join(programFiles, `QPJoyOpenVPN-${names.suffix}`), stateRoot = path.win32.join(programData, `QPJoyOpenVPN-${names.suffix}`);
  if (installed.codeRoot !== codeRoot || installed.stateRoot !== stateRoot || installed.statusFile !== path.win32.join(stateRoot, 'openvpn-status.txt')) return { healthy: false, connected: false, reason: 'invalid-receipt' };
  const input = { deploymentId: profile.deploymentId, serviceId: names.serviceId, interface: names.windowsInterface, configHash: installed.configHash,
    codeRoot, stateRoot, localAddress: profile.network.internalAddress, domesticAddress: profile.network.domesticAddress, clientSubnet: profile.network.clientSubnet, wrapperHash: WINSW_HASH,
    firewallPrefix: `QPJoyOVPN-${names.suffix}`, tcpPorts: [profile.internal.ports.identity, profile.internal.ports.dns], udpPorts: [profile.internal.ports.dns] };
  const systemRoot = localPath(process.env.SystemRoot || 'C:\\Windows');
  try {
    const result = await run(path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(HEALTH_SCRIPT, 'utf16le').toString('base64')],
      { input: JSON.stringify(input), signal, timeout: 10_000, env: { ...process.env, PSModulePath: path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules') } });
    if (result.code !== 0 || result.expired || result.aborted) return { healthy: false, connected: false, reason: 'probe-failed' };
    const value = JSON.parse(result.stdout.replace(/^\uFEFF/, ''));
    if (value.schemaVersion !== 1 || value.serviceId !== names.serviceId || typeof value.healthy !== 'boolean' || typeof value.connected !== 'boolean') return { healthy: false, connected: false, reason: 'invalid-evidence' };
    return value;
  } catch (error) { signal?.throwIfAborted(); return { healthy: false, connected: false, reason: 'probe-failed' }; }
}

// Read-only Win32 route lookup. The DLL search is explicitly restricted to System32.
const DATA_PLANE_SCRIPT = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Net;
using System.Runtime.InteropServices;
public static class QPJoyRoute {
  [StructLayout(LayoutKind.Sequential)] public struct Row {
    public uint Destination, Mask, Policy, NextHop, InterfaceIndex, Type, Protocol, Age, NextHopAS, Metric1, Metric2, Metric3, Metric4, Metric5;
  }
  [DllImport("iphlpapi.dll", ExactSpelling=true)]
  [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
  static extern uint GetBestRoute(uint destination, uint source, out Row route);
  public static uint Address(string text) { var bytes=IPAddress.Parse(text).GetAddressBytes(); if(bytes.Length!=4)throw new ArgumentException();return BitConverter.ToUInt32(bytes,0); }
  public static Row Best(string text) { Row row; if(GetBestRoute(Address(text),0,out row)!=0)throw new InvalidOperationException("No route");return row; }
}
'@
function DataPlane([int]$index) {
  $ping=$null;$socket=$null;$rng=$null
  try {
    $siteRoute=[QPJoyRoute]::Best($p.domesticAddress)
    $parts=$p.clientSubnet.Split('/');$clientBytes=[Net.IPAddress]::Parse($parts[0]).GetAddressBytes();$clientBytes[3]++
    $clientAddress=([Net.IPAddress]::new($clientBytes)).ToString();$clientRoute=[QPJoyRoute]::Best($clientAddress)
    $maskBytes=[byte[]]@(0,0,0,0);$bits=[int]$parts[1]
    for($i=0;$i -lt 4;$i++){$n=[Math]::Max(0,[Math]::Min(8,$bits-8*$i));$maskBytes[$i]=[byte](256-[Math]::Pow(2,8-$n))}
    if($siteRoute.InterfaceIndex -ne $index -or $clientRoute.InterfaceIndex -ne $index -or $clientRoute.Destination -ne [QPJoyRoute]::Address($parts[0]) -or $clientRoute.Mask -ne [BitConverter]::ToUInt32($maskBytes,0) -or $clientRoute.NextHop -ne [QPJoyRoute]::Address($p.domesticAddress)){return $false}
    $socket=[Net.Sockets.Socket]::new([Net.Sockets.AddressFamily]::InterNetwork,[Net.Sockets.SocketType]::Dgram,[Net.Sockets.ProtocolType]::Udp)
    $socket.Connect([Net.IPAddress]::Parse($p.domesticAddress),9)
    if($socket.LocalEndPoint.Address.ToString() -ne $p.localAddress){return $false}
    $payload=[byte[]]::new(24);$rng=[Security.Cryptography.RandomNumberGenerator]::Create();$rng.GetBytes($payload)
    $ping=[Net.NetworkInformation.Ping]::new();$reply=$ping.Send($p.domesticAddress,1500,$payload,[Net.NetworkInformation.PingOptions]::new(64,$true))
    return ($reply.Status -eq [Net.NetworkInformation.IPStatus]::Success -and $reply.Address.ToString() -eq $p.domesticAddress -and [Convert]::ToBase64String($reply.Buffer) -ceq [Convert]::ToBase64String($payload) -and ([QPJoyRoute]::Best($p.domesticAddress)).InterfaceIndex -eq $index)
  } catch {return $false} finally {if($ping){$ping.Dispose()};if($socket){$socket.Dispose()};if($rng){$rng.Dispose()}}
}
`;

const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$p = [Console]::In.ReadToEnd() | ConvertFrom-Json
$trusted = @('S-1-5-18','S-1-5-32-544','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
function Reject([string]$reason) { throw ('QPLOVPN:'+$reason) }
function Protected([string]$file,[bool]$ancestorOnly=$false) {
  $cursor=$file; $first=-not $ancestorOnly
  while($cursor) {
    $item=Get-Item -LiteralPath $cursor -Force
    if($item.Attributes -band [IO.FileAttributes]::ReparsePoint){Reject 'UNSAFE_PATH'}
    $acl=Get-Acl -LiteralPath $cursor
    if($trusted -notcontains $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value){Reject 'UNSAFE_PATH'}
    $mask=if($first){852310}else{852032}
    foreach($ace in $acl.Access){
      if(($ace.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -or $ace.AccessControlType -ne 'Allow'){continue}
      if($trusted -notcontains $ace.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -and ([int64]$ace.FileSystemRights -band $mask)){Reject 'UNSAFE_PATH'}
    }
    $first=$false; $cursor=[IO.Path]::GetDirectoryName($cursor)
  }
}
function TightAcl([string]$file,[bool]$serviceRead=$false) {
  $item=Get-Item -LiteralPath $file -Force
  if($item.Attributes -band [IO.FileAttributes]::ReparsePoint){Reject 'UNSAFE_PATH'}
  if($item.PSIsContainer){$acl=[Security.AccessControl.DirectorySecurity]::new();$inherit=[Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'}
  else{$acl=[Security.AccessControl.FileSecurity]::new();$inherit=[Security.AccessControl.InheritanceFlags]::None}
  $acl.SetAccessRuleProtection($true,$false);$acl.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))
  foreach($sid in @('S-1-5-18','S-1-5-32-544')){$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid),'FullControl',$inherit,'None','Allow'))}
  if($serviceRead){$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-5-19'),'ReadAndExecute',$inherit,'None','Allow'))}
  Set-Acl -LiteralPath $file -AclObject $acl
}
function HashCheck([string]$file,[string]$expected) { Protected $file; if((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $expected){Reject 'ARTIFACT'} }
function Vendor([string]$file) {
  Protected $file; $signature=Get-AuthenticodeSignature -LiteralPath $file
  if($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(?:^|, )O=OpenVPN Inc\.(?:,|$)'){Reject 'ARTIFACT'}
}
function Binary {
  if(-not(Test-Path -LiteralPath $p.paths.executable -PathType Leaf)){return $false}
  foreach($file in @($p.paths.executable,$p.paths.tapctl)){Vendor $file;if((Get-Item -LiteralPath $file).VersionInfo.FileVersion -ne $p.artifact.fileVersion){Reject 'EXISTING_OPENVPN'}}
  $bin=Split-Path -Parent $p.paths.executable
  foreach($name in @('vcruntime140.dll','libcrypto-3-x64.dll','libssl-3-x64.dll','libpkcs11-helper-1.dll')){Protected (Join-Path $bin $name)}
  foreach($file in Get-ChildItem -LiteralPath $bin -Recurse -Force){Protected $file.FullName}
  return $true
}
function ExistingService {
  $service=Get-CimInstance Win32_Service -Filter ('Name=' + [char]39 + $p.serviceId + [char]39)
  if($service -and ($service.PathName -ne ('"'+$p.paths.wrapper+'"') -or @('LocalSystem','NT AUTHORITY\SYSTEM') -notcontains $service.StartName -or $service.StartMode -ne 'Auto')){Reject 'FOREIGN_OWNER'}
  return $service
}
function EqualSet($actual,$expected) { return ((@($actual | ForEach-Object {[string]$_} | Sort-Object) -join ',') -eq (@($expected | ForEach-Object {[string]$_} | Sort-Object) -join ',')) }
function Firewall([bool]$create,[string]$store='PersistentStore') {
  $count=0
  foreach($protocol in @('TCP','UDP')) {
    $name=$p.firewallPrefix+'-'+$protocol;$ports=if($protocol -eq 'TCP'){@($p.tcpPorts)}else{@($p.udpPorts)}
    $rules=@(Get-NetFirewallRule -PolicyStore $store -Name $name -ErrorAction SilentlyContinue)
    if($rules.Count -gt 1){Reject 'FOREIGN_OWNER'}
    if($rules.Count -eq 1){
      $rule=$rules[0];$a=$rule|Get-NetFirewallAddressFilter;$port=$rule|Get-NetFirewallPortFilter;$app=$rule|Get-NetFirewallApplicationFilter;$service=$rule|Get-NetFirewallServiceFilter;$i=$rule|Get-NetFirewallInterfaceFilter
      $actualProtocol=switch([string]$port.Protocol){'6'{'TCP'};'17'{'UDP'};default{[string]$port.Protocol}}
      if($store -eq 'ActiveStore' -and ([string]$rule.PrimaryStatus -ne 'OK' -or -not(EqualSet @($rule.EnforcementStatus|ForEach-Object{[string]$_}) @('Full')))){return 0}
      if($rule.Description -ne ('qpjoy:'+ $p.serviceId) -or [string]$rule.Enabled -ne 'True' -or [string]$rule.Direction -ne 'Inbound' -or [string]$rule.Action -ne 'Allow' -or [string]$rule.Profile -ne 'Any' -or [string]$rule.EdgeTraversalPolicy -ne 'Block' -or $actualProtocol -ne $protocol -or -not(EqualSet $port.LocalPort $ports) -or -not(EqualSet $port.RemotePort @('Any')) -or -not(EqualSet @($a.LocalAddress|ForEach-Object{$_ -replace '/32$',''}) @($p.localAddress)) -or -not(EqualSet @($a.RemoteAddress|ForEach-Object{$_ -replace '/32$',''}) @($p.domesticAddress,$p.clientSubnet)) -or $app.Program -ne 'Any' -or $service.Service -ne 'Any' -or -not(EqualSet $i.InterfaceAlias @($p.interface))){Reject 'FOREIGN_OWNER'}
      $count++
    } elseif($create) {
      New-NetFirewallRule -Name $name -DisplayName $name -Description ('qpjoy:'+ $p.serviceId) -Direction Inbound -Action Allow -Profile Any -Protocol $protocol -LocalAddress $p.localAddress -LocalPort $ports -RemoteAddress @($p.domesticAddress,$p.clientSubnet) -InterfaceAlias $p.interface | Out-Null
      $count++
    }
  }
  return $count
}
${DATA_PLANE_SCRIPT}
function Owner {
  if(-not(Test-Path -LiteralPath $p.paths.ownerFile -PathType Leaf)){return $null}
  Protected $p.paths.ownerFile
  $owner=Get-Content -LiteralPath $p.paths.ownerFile -Raw | ConvertFrom-Json
  if($owner.schemaVersion -ne 1 -or $owner.deploymentId -ne $p.deploymentId -or $owner.configHash -ne $p.configHash -or $owner.xmlHash -ne $p.xmlHash){Reject 'FOREIGN_OWNER'}
  return $owner
}
function WriteNew([string]$file,[string]$text,[bool]$serviceRead=$false) {
  if(Test-Path -LiteralPath $file){Protected $file;if([IO.File]::ReadAllText($file) -cne $text){Reject 'FOREIGN_OWNER'};return}
  $stream=[IO.File]::Open($file,'CreateNew','Write','None');try{$bytes=[Text.UTF8Encoding]::new($false).GetBytes($text);$stream.Write($bytes,0,$bytes.Length)}finally{$stream.Dispose()}
  TightAcl $file $serviceRead
}
if($p.programFiles -ne [Environment]::GetFolderPath('ProgramFiles') -or $p.programData -ne [Environment]::GetFolderPath('CommonApplicationData')){Reject 'UNSAFE_PATH'}
$identity=[Security.Principal.WindowsIdentity]::GetCurrent();$principal=[Security.Principal.WindowsPrincipal]::new($identity)
if(-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){Reject 'ELEVATION'}
Protected $p.paths.installRoot
$launcherOwner=Get-Content -LiteralPath (Join-Path $p.paths.installRoot '.launcher-service-owner.json') -Raw | ConvertFrom-Json
if($launcherOwner.deploymentId -ne $p.deploymentId -or $launcherOwner.role -ne 'install' -or $launcherOwner.schemaVersion -ne 1){Reject 'FOREIGN_OWNER'}
$owner=Owner;$service=ExistingService
if($service -and -not $owner){Reject 'FOREIGN_OWNER'}
foreach($root in @($p.paths.codeRoot,$p.paths.stateRoot)){if((Test-Path -LiteralPath $root) -and -not $owner){Reject 'FOREIGN_OWNER'}}
$firewallCount=Firewall $false
if($firewallCount -and -not $owner){Reject 'FOREIGN_OWNER'}
$adapter=Get-NetAdapter -Name $p.interface -IncludeHidden -ErrorAction SilentlyContinue
if($adapter -and (-not $owner -or $owner.adapterGuid -ne [string]$adapter.InterfaceGuid)){Reject 'FOREIGN_OWNER'}
if($owner -and $owner.adapterGuid -and -not $adapter){Reject 'FOREIGN_OWNER'}
$binary=Binary
if($p.action -eq 'prepare') {
  if(-not $binary) {
    if((Test-Path -LiteralPath (Join-Path $p.programFiles 'OpenVPN')) -or (Test-Path 'HKLM:\SOFTWARE\OpenVPN') -or (Test-Path 'HKLM:\SOFTWARE\WOW6432Node\OpenVPN')){Reject 'EXISTING_OPENVPN'}
    HashCheck $p.paths.installer $p.artifact.sha256;Vendor $p.paths.installer
    $msi=Join-Path ([Environment]::GetFolderPath('Windows')) 'System32\msiexec.exe'
    $msiArgs=@('/i',('"'+$p.paths.installer+'"'),'ADDLOCAL=OpenVPN,Drivers,Drivers.Wintun','/qn','/norestart')
    $process=Start-Process -FilePath $msi -ArgumentList $msiArgs -PassThru -Wait -WindowStyle Hidden
    if($process.ExitCode -eq 3010){Reject 'MSI_REBOOT'};if($process.ExitCode -ne 0){Reject 'MSI_FAILED'}
    $binary=Binary;if(-not $binary){Reject 'MSI_FAILED'}
  }
  HashCheck $p.paths.sourceWrapper $p.wrapperHash
  foreach($root in @($p.paths.codeRoot,$p.paths.stateRoot)) {
    if(Test-Path -LiteralPath $root){Protected $root;if(-not $owner){Reject 'FOREIGN_OWNER'}}
    else{Protected (Split-Path -Parent $root) $true;New-Item -ItemType Directory -Path $root | Out-Null;TightAcl $root $true}
  }
  if(-not $owner) {
    $owner=[pscustomobject]@{schemaVersion=1;deploymentId=$p.deploymentId;configHash=$p.configHash;xmlHash=$p.xmlHash;adapterGuid=$null}
    WriteNew $p.paths.ownerFile ($owner|ConvertTo-Json -Compress)
  }
  WriteNew $p.paths.confFile $p.config;WriteNew $p.paths.xml $p.xml $true
  if(-not(Test-Path -LiteralPath $p.paths.wrapper)){[IO.File]::Copy($p.paths.sourceWrapper,$p.paths.wrapper,$false);TightAcl $p.paths.wrapper $true}
  HashCheck $p.paths.wrapper $p.wrapperHash
  if(-not $adapter) {
    $result=& $p.paths.tapctl create --hwid wintun --name $p.interface 2>&1
    if($LASTEXITCODE -ne 0){Reject 'ADAPTER_FAILED'}
    $adapter=Get-NetAdapter -Name $p.interface -IncludeHidden -ErrorAction Stop
    $owner.adapterGuid=[string]$adapter.InterfaceGuid
    [IO.File]::WriteAllText($p.paths.ownerFile,($owner|ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false))
  }
  WriteNew $p.paths.stateOwnerFile ($owner|ConvertTo-Json -Compress) $true
  $firewallCount=Firewall $true
  if(-not $service){& $p.paths.wrapper install *> $null;if($LASTEXITCODE -ne 0){Reject 'SERVICE_FAILED'}}
}
if($owner) {
  HashCheck $p.paths.wrapper $p.wrapperHash;HashCheck $p.paths.confFile $p.configHash;HashCheck $p.paths.xml $p.xmlHash
  Protected $p.paths.stateRoot;Protected $p.paths.stateOwnerFile
  $publicOwner=Get-Content -LiteralPath $p.paths.stateOwnerFile -Raw | ConvertFrom-Json
  if($publicOwner.deploymentId -ne $p.deploymentId -or $publicOwner.configHash -ne $p.configHash -or $publicOwner.xmlHash -ne $p.xmlHash -or $publicOwner.adapterGuid -ne $owner.adapterGuid){Reject 'FOREIGN_OWNER'}
  $expected=@('owner.json',[IO.Path]::GetFileName($p.paths.wrapper),[IO.Path]::GetFileName($p.paths.xml),'internal.ovpn')
  foreach($entry in Get-ChildItem -LiteralPath $p.paths.codeRoot -Force){if($entry.PSIsContainer -or $expected -notcontains $entry.Name){Reject 'FOREIGN_OWNER'};Protected $entry.FullName}
  $firewallCount=Firewall $false
}
if(@('start','stop') -contains $p.action) {
  if(-not $owner -or -not $binary){Reject 'FOREIGN_OWNER'}
  $service=ExistingService;if(-not $service){Reject 'SERVICE_FAILED'}
  if($p.action -eq 'start' -and $service.State -ne 'Running'){& $p.paths.wrapper start *> $null;if($LASTEXITCODE -ne 0){Reject 'SERVICE_FAILED'}}
  if($p.action -eq 'stop' -and $service.State -ne 'Stopped'){& $p.paths.wrapper stopwait *> $null;if($LASTEXITCODE -ne 0){Reject 'SERVICE_FAILED'}}
}
$service=ExistingService;$ready=$false;$connected=$false;$effective=$false
if($owner -and $service -and $service.State -eq 'Running' -and $adapter -and $adapter.Status -eq 'Up') {
  $ip=@(Get-NetIPAddress -InterfaceIndex $adapter.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object {$_.IPAddress -eq $p.localAddress -and $_.AddressState -eq 'Preferred'})
  $route=@(Get-NetRoute -InterfaceIndex $adapter.ifIndex -DestinationPrefix $p.clientSubnet -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object {$_.NextHop -eq $p.domesticAddress})
  $status=Get-Item -LiteralPath $p.paths.statusFile -ErrorAction SilentlyContinue
  $activeCount=Firewall $false 'ActiveStore';$policy=New-Object -ComObject HNetCfg.FwPolicy2
  $effective=($activeCount -eq 2 -and $policy.LocalPolicyModifyState -eq 0)
  if($status){Protected $status.FullName}
  $statistics=$false;if($status){$text=Get-Content -LiteralPath $status.FullName -Raw;$statistics=($text.Length -lt 65536 -and $text -match '(?m)^OpenVPN STATISTICS\r?$' -and $text.TrimEnd().EndsWith('END'))}
  $fresh=($statistics -and $status -and ([DateTime]::UtcNow-$status.LastWriteTimeUtc).TotalSeconds -ge 0 -and ([DateTime]::UtcNow-$status.LastWriteTimeUtc).TotalSeconds -le 10)
  if($effective -and $fresh -and $ip.Count -eq 1 -and $route.Count -gt 0){$connected=DataPlane $adapter.ifIndex}
  $ready=($effective -and $fresh -and $connected)
}
[pscustomobject]@{schemaVersion=1;serviceId=$p.serviceId;configHash=$p.configHash;interface=$p.interface;prepared=[bool]($owner -and $service -and $binary -and $firewallCount -eq 2);serviceRunning=[bool]($service -and $service.State -eq 'Running');localReady=[bool]$ready;reason=if($ready){'connected'}elseif($service -and $service.State -eq 'Running' -and -not $effective){'firewall-policy'}else{'data-plane-unreachable'}} | ConvertTo-Json -Compress
`;

const HEALTH_SCRIPT = String.raw`
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$p=[Console]::In.ReadToEnd()|ConvertFrom-Json
$trusted=@('S-1-5-18','S-1-5-32-544','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
function Protected([string]$file) {
  $cursor=$file;$first=$true
  while($cursor){
    $item=Get-Item -LiteralPath $cursor -Force;if($item.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Unsafe path'}
    $acl=Get-Acl -LiteralPath $cursor;if($trusted -notcontains $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value){throw 'Unsafe owner'}
    $mask=if($first){852310}else{852032}
    foreach($ace in $acl.Access){if(($ace.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -or $ace.AccessControlType -ne 'Allow'){continue};if($trusted -notcontains $ace.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -and ([int64]$ace.FileSystemRights -band $mask)){throw 'Unsafe ACL'}}
    $first=$false;$cursor=[IO.Path]::GetDirectoryName($cursor)
  }
}
Protected $p.codeRoot;Protected $p.stateRoot
$ownerFile=Join-Path $p.stateRoot 'owner.json';Protected $ownerFile
$owner=Get-Content -LiteralPath $ownerFile -Raw|ConvertFrom-Json
if($owner.schemaVersion -ne 1 -or $owner.deploymentId -ne $p.deploymentId -or $owner.configHash -ne $p.configHash -or $owner.xmlHash -notmatch '^[a-f0-9]{64}$' -or -not $owner.adapterGuid){throw 'Foreign receipt'}
$wrapper=Join-Path $p.codeRoot ($p.serviceId+'.exe');$xml=Join-Path $p.codeRoot ($p.serviceId+'.xml')
Protected $wrapper;Protected $xml
if((Get-FileHash -LiteralPath $wrapper -Algorithm SHA256).Hash -ne $p.wrapperHash -or (Get-FileHash -LiteralPath $xml -Algorithm SHA256).Hash -ne $owner.xmlHash){throw 'Changed service'}
Add-Type -AssemblyName System.ServiceProcess
${DATA_PLANE_SCRIPT}
$key=[Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\CurrentControlSet\Services\'+$p.serviceId,$false)
$owned=$false
if($key){try{$owned=($key.GetValue('ImagePath') -eq ('"'+$wrapper+'"') -and @('LocalSystem','NT AUTHORITY\SYSTEM') -contains $key.GetValue('ObjectName') -and $key.GetValue('Start') -eq 2)}finally{$key.Dispose()}}
$running=$false
if($owned){$service=[ServiceProcess.ServiceController]::new($p.serviceId);try{$running=($service.Status -eq 'Running')}finally{$service.Dispose()}}
$adapters=@([Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()|Where-Object{$_.Name -eq $p.interface -and $_.Id.Trim('{}') -eq ([string]$owner.adapterGuid).Trim('{}') -and $_.OperationalStatus -eq 'Up'})
$address=$false;$index=0
if($adapters.Count -eq 1){$properties=$adapters[0].GetIPProperties();$index=$properties.GetIPv4Properties().Index;$address=@($properties.UnicastAddresses|Where-Object{$_.Address.ToString() -eq $p.localAddress -and $_.DuplicateAddressDetectionState -eq 'Preferred'}).Count -eq 1}
$statusFile=Join-Path $p.stateRoot 'openvpn-status.txt';$fresh=$false;$connected=$false
if(Test-Path -LiteralPath $statusFile){
  Protected $statusFile
  $status=Get-Item -LiteralPath $statusFile;$age=([DateTime]::UtcNow-$status.LastWriteTimeUtc).TotalSeconds
  $text=Get-Content -LiteralPath $statusFile -Raw
  $fresh=($age -ge 0 -and $age -le 10 -and $text.Length -lt 65536 -and $text -match '(?m)^OpenVPN STATISTICS\r?$' -and $text.TrimEnd().EndsWith('END'))
}
$policy=New-Object -ComObject HNetCfg.FwPolicy2
$effective=($policy.LocalPolicyModifyState -eq 0)
function SameValues($actual,$expected){return ((@($actual|ForEach-Object{[string]$_}|Sort-Object)-join ',') -eq (@($expected|ForEach-Object{[string]$_}|Sort-Object)-join ','))}
function AddressValue([string]$value){
  $parts=$value.Split('/');if($parts.Count -eq 1){return $value};if($parts[1] -eq '32' -or $parts[1] -eq '255.255.255.255'){return $parts[0]}
  if($parts[1].Contains('.')){$bits=($parts[1].Split('.')|ForEach-Object{[Convert]::ToString([int]$_,2).PadLeft(8,'0')}) -join '';if($bits -notmatch '^1*0*$'){return 'invalid'};return ($parts[0]+'/'+@($bits.ToCharArray()|Where-Object{$_ -eq '1'}).Count)}
  return $value
}
foreach($protocol in @('TCP','UDP')){
  $rule=$policy.Rules.Item($p.firewallPrefix+'-'+$protocol);$number=if($protocol -eq 'TCP'){6}else{17};$ports=if($protocol -eq 'TCP'){@($p.tcpPorts)}else{@($p.udpPorts)}
  if(-not $rule.Enabled -or $rule.Action -ne 1 -or $rule.Direction -ne 1 -or $rule.Protocol -ne $number -or $rule.Description -ne ('qpjoy:'+$p.serviceId) -or -not(SameValues @($rule.LocalAddresses.Split(',')|ForEach-Object{AddressValue $_}) @($p.localAddress)) -or -not(SameValues @($rule.RemoteAddresses.Split(',')|ForEach-Object{AddressValue $_}) @($p.domesticAddress,$p.clientSubnet)) -or -not(SameValues $rule.LocalPorts.Split(',') $ports) -or $rule.RemotePorts -ne '*' -or -not(SameValues @($rule.Interfaces) @($p.interface)) -or $rule.InterfaceTypes -ne 'All' -or $rule.EdgeTraversal -or $rule.ApplicationName -or $rule.ServiceName -or ($rule.Profiles -band $policy.CurrentProfileTypes) -ne $policy.CurrentProfileTypes){$effective=$false}
}
if($owned -and $running -and $address -and $fresh -and $effective){$connected=DataPlane $index}
$healthy=[bool]($owned -and $running -and $address -and $fresh -and $effective -and $connected)
[pscustomobject]@{schemaVersion=1;serviceId=$p.serviceId;healthy=$healthy;connected=[bool]$connected;reason=if($healthy){'connected'}elseif(-not $effective){'firewall-policy'}else{'data-plane-unreachable'}}|ConvertTo-Json -Compress
`;
