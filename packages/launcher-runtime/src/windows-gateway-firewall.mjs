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
const SCRIPT=String.raw`$ErrorActionPreference='Stop';[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);$v=[Console]::In.ReadToEnd()|ConvertFrom-Json
$principal=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent());if(-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){throw 'Administrator required'}
if(-not(Test-Path -LiteralPath $v.program -PathType Leaf)){throw 'Missing gateway program'}
foreach($protocol in @('TCP','UDP')){
 $name=$v.prefix+'-'+$protocol;$description='qp-tunnel-gateway:'+ $v.prefix;$rule=Get-NetFirewallRule -Name $name -ErrorAction SilentlyContinue
 if($rule){
  $app=$rule|Get-NetFirewallApplicationFilter;$port=$rule|Get-NetFirewallPortFilter;$address=$rule|Get-NetFirewallAddressFilter;$svc=$rule|Get-NetFirewallServiceFilter
  if(@($rule).Count -ne 1 -or $rule.Description -ne $description -or $rule.Direction -ne 'Inbound' -or $rule.Action -ne 'Allow' -or $rule.Enabled -ne 'True' -or $rule.Profile -ne 'Any' -or $rule.EdgeTraversalPolicy -ne 'Block' -or $port.Protocol -ne $protocol -or $port.LocalPort -ne 'Any' -or $port.RemotePort -ne 'Any' -or $svc.Service -ne 'Any' -or (@($address.LocalAddress) -join ',') -ne $v.local -or ((@($address.RemoteAddress)|Sort-Object)-join ',') -ne ((@($v.remote)|Sort-Object)-join ',') -or ($app.Program -ne $v.program -and $app.Program -ne $v.oldProgram)){throw 'Foreign or modified gateway firewall rule'}
  if($app.Program -ne $v.program){$app|Set-NetFirewallApplicationFilter -Program $v.program|Out-Null}
 }else{New-NetFirewallRule -Name $name -DisplayName $name -Description $description -Direction Inbound -Action Allow -Enabled True -Profile Any -Protocol $protocol -Program $v.program -LocalAddress $v.local -RemoteAddress $v.remote -EdgeTraversalPolicy Block|Out-Null}
}
`;
