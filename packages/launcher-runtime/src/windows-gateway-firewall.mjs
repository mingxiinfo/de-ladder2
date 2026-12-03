import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { validateProfile } from '../../launcher-bootstrap/src/profile.mjs';
import { command } from './io.mjs';

export function gatewayFirewallInvocation(config,{previousRoot}={}) {
  const checked=validateProfile(config.profile),root=config.serviceCode?.installRoot;
  if(!checked.valid||checked.profile.internal.os!=='windows'||typeof root!=='string')throw new Error('Windows gateway configuration is invalid');
  const prefix=`QPGateway-${createHash('sha256').update(checked.profile.deploymentId).digest('hex').slice(0,16)}`;
  const program=join(root,'runtime','qp-gateway.exe'),oldProgram=previousRoot?join(previousRoot,'runtime','qp-gateway.exe'):program;
  return {command:join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),
    args:['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(SCRIPT,'utf16le').toString('base64')],
    input:JSON.stringify({prefix,program:resolve(program),oldProgram:resolve(oldProgram),local:checked.profile.network.internalAddress,
      remote:[checked.profile.network.domesticAddress,checked.profile.network.clientSubnet]}),
    env:{...process.env,PSModulePath:join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','Modules')},timeout:60000};
}
export async function configureGatewayFirewall(config,{previousRoot,signal,run=command}={}) {
  const invocation=gatewayFirewallInvocation(config,{previousRoot});const result=await run(invocation.command,invocation.args,{input:invocation.input,env:invocation.env,timeout:invocation.timeout,signal});
  if(result.code!==0||result.expired||result.aborted)throw Object.assign(new Error('内置网关防火墙规则未通过验证，请查看诊断。'),{code:'WINDOWS_SERVICE_PUBLIC'});
  return {status:'passed'};
}

// NetSecurity may render /24 as /255.255.255.0. Compare the exact IPv4 ranges,
// without accepting aliases, ranges, non-contiguous masks or a broader network.
export const GATEWAY_IPV4_ADDRESS_FUNCTIONS=String.raw`
function ConvertTo-QpIpv4Octets {
 param([object]$Value)
 if($Value -isnot [string]){throw 'Invalid IPv4 address'}
 $parts=$Value.Split([char]'.');if($parts.Count -ne 4){throw 'Invalid IPv4 address'}
 $octets=@();foreach($part in $parts){if($part -cnotmatch '^(0|[1-9][0-9]{0,2})$' -or [int]$part -gt 255){throw 'Invalid IPv4 address'};$octets += [int]$part}
 return $octets
}
function ConvertTo-QpIpv4Range {
 param([object]$Value)
 if($Value -isnot [string]){throw 'Invalid IPv4 range'}
 $parts=$Value.Split([char]'/');if($parts.Count -lt 1 -or $parts.Count -gt 2){throw 'Invalid IPv4 range'}
 [int[]]$octets=@(ConvertTo-QpIpv4Octets $parts[0]);$prefix=32
 if($parts.Count -eq 2){
  if($parts[1] -cmatch '^(0|[1-9]|[12][0-9]|3[0-2])$'){$prefix=[int]$parts[1]}
  else{
   [int[]]$maskOctets=@(ConvertTo-QpIpv4Octets $parts[1]);$bits=''
   foreach($octet in $maskOctets){$bits += [Convert]::ToString($octet,2).PadLeft(8,'0')}
   if($bits -cnotmatch '^1*0*$'){throw 'Non-contiguous IPv4 mask'}
   $prefix=$bits.IndexOf('0');if($prefix -lt 0){$prefix=32}
  }
 }
 $network=@();for($index=0;$index -lt 4;$index++){
  $count=[Math]::Max(0,[Math]::Min(8,$prefix-8*$index));$byteMask=[int](256-[Math]::Pow(2,8-$count))
  $network += ([int]$octets[$index] -band [int]$byteMask)
 }
 return (($network -join '.')+'/'+$prefix)
}
function Test-QpIpv4AddressSet {
 param([object[]]$Actual,[object[]]$Expected)
 if(-not $Actual -or -not $Expected -or $Actual.Count -ne $Expected.Count){return $false}
 try{
  $left=@(foreach($value in $Actual){ConvertTo-QpIpv4Range $value})
  $right=@(foreach($value in $Expected){ConvertTo-QpIpv4Range $value})
  return ((@($left|Sort-Object) -join ',') -ceq (@($right|Sort-Object) -join ','))
 }catch{return $false}
}
`;
const SCRIPT=String.raw`$ErrorActionPreference='Stop';[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);$v=[Console]::In.ReadToEnd()|ConvertFrom-Json
${GATEWAY_IPV4_ADDRESS_FUNCTIONS}
$principal=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent());if(-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){throw 'Administrator required'}
if(-not(Test-Path -LiteralPath $v.program -PathType Leaf)){throw 'Missing gateway program'}
foreach($protocol in @('TCP','UDP')){
 $name=$v.prefix+'-'+$protocol;$description='qp-tunnel-gateway:'+ $v.prefix;$rule=Get-NetFirewallRule -Name $name -ErrorAction SilentlyContinue
 if($rule){
  $app=$rule|Get-NetFirewallApplicationFilter;$port=$rule|Get-NetFirewallPortFilter;$address=$rule|Get-NetFirewallAddressFilter;$svc=$rule|Get-NetFirewallServiceFilter
  if(@($rule).Count -ne 1 -or $rule.Description -ne $description -or $rule.Direction -ne 'Inbound' -or $rule.Action -ne 'Allow' -or $rule.Enabled -ne 'True' -or $rule.Profile -ne 'Any' -or $rule.EdgeTraversalPolicy -ne 'Block' -or $port.Protocol -ne $protocol -or $port.LocalPort -ne 'Any' -or $port.RemotePort -ne 'Any' -or $svc.Service -ne 'Any' -or -not (Test-QpIpv4AddressSet -Actual @($address.LocalAddress) -Expected @($v.local)) -or -not (Test-QpIpv4AddressSet -Actual @($address.RemoteAddress) -Expected @($v.remote)) -or ($app.Program -ne $v.program -and $app.Program -ne $v.oldProgram)){throw 'Foreign or modified gateway firewall rule'}
  if($app.Program -ne $v.program){$app|Set-NetFirewallApplicationFilter -Program $v.program|Out-Null}
 }else{New-NetFirewallRule -Name $name -DisplayName $name -Description $description -Direction Inbound -Action Allow -Enabled True -Profile Any -Protocol $protocol -Program $v.program -LocalAddress $v.local -RemoteAddress $v.remote -EdgeTraversalPolicy Block|Out-Null}
}
`;
