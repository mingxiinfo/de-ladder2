import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { gatewayFirewallInvocation, configureGatewayFirewall, GATEWAY_IPV4_ADDRESS_FUNCTIONS } from '../src/windows-gateway-firewall.mjs';

const profile=JSON.parse(await readFile(new URL('../../launcher-bootstrap/examples/windows-internal.example.json',import.meta.url),'utf8'));
const runtime={profile,serviceCode:{installRoot:'C:\\Program Files\\QPJoyLauncher-fixture-v-new'}};
const previousRoot='C:\\Program Files\\QPJoyLauncher-fixture';

test('gateway firewall keeps the exact ownership, transport and old/new program checks with normalized address comparison',()=>{
 const invocation=gatewayFirewallInvocation(runtime,{previousRoot}),input=JSON.parse(invocation.input);
 const script=Buffer.from(invocation.args.at(-1),'base64').toString('utf16le');
 assert.deepEqual(input.remote,[profile.network.domesticAddress,profile.network.clientSubnet]);assert.equal(input.local,profile.network.internalAddress);
 assert.equal(input.program,resolve(runtime.serviceCode.installRoot,'runtime','qp-gateway.exe'));assert.equal(input.oldProgram,resolve(previousRoot,'runtime','qp-gateway.exe'));
 for(const check of ['$rule.Description -ne $description',"$rule.Direction -ne 'Inbound'","$rule.Action -ne 'Allow'","$rule.Enabled -ne 'True'","$rule.Profile -ne 'Any'","$rule.EdgeTraversalPolicy -ne 'Block'",'$port.Protocol -ne $protocol',"$port.LocalPort -ne 'Any'","$port.RemotePort -ne 'Any'","$svc.Service -ne 'Any'",'$app.Program -ne $v.program -and $app.Program -ne $v.oldProgram'])assert.ok(script.includes(check),check);
 assert.match(script,/Test-QpIpv4AddressSet -Actual @\(\$address.LocalAddress\) -Expected @\(\$v.local\)/);
 assert.match(script,/Test-QpIpv4AddressSet -Actual @\(\$address.RemoteAddress\) -Expected @\(\$v.remote\)/);
});

test('actual Windows PowerShell parses the full script and compares IPv4 sets without accessing firewall state',{skip:process.platform!=='win32'},()=>{
 const expected=['10.203.0.1','10.204.0.0/24'];
 const cases=[
  {actual:['10.204.0.0/255.255.255.0','10.203.0.1'],expected,equal:true},
  {actual:['10.203.0.1/255.255.255.255','10.204.0.0/24'],expected,equal:true},
  {actual:['10.203.0.2/32'],expected:['10.203.0.2'],equal:true},
  {actual:['10.204.0.128/255.255.255.128'],expected:['10.204.0.128/25'],equal:true},
  {actual:['10.204.0.0/23','10.203.0.1'],expected,equal:false},
  {actual:['10.204.0.0/255.255.254.0','10.203.0.1'],expected,equal:false},
  {actual:['10.204.0.0/25','10.203.0.1'],expected,equal:false},
  {actual:['10.205.0.0/24','10.203.0.1'],expected,equal:false},
  {actual:['10.204.0.0/24','10.203.0.0/24'],expected,equal:false},
  {actual:['10.204.0.0/24','10.203.0.1','10.203.0.9'],expected,equal:false},
  {actual:['10.204.0.0/24','10.204.0.0/24'],expected,equal:false},
  ...['Any','LocalSubnet','*','0.0.0.0/0','10.204.0.0-10.204.0.255','10.204.0.0/255.0.255.0','10.204.0.0/33','010.204.0.0/24','10.204.0.256/24','10.204.0.0/024','10.204.0.0/24 ','::ffff:10.204.0.0/120','10.204.0.0//24','10.204.0.0/',''].map(value=>({actual:[value,'10.203.0.1'],expected,equal:false})),
  {actual:[null,'10.203.0.1'],expected,equal:false},
 ];
 const invocation=gatewayFirewallInvocation(runtime,{previousRoot}),full=Buffer.from(invocation.args.at(-1),'base64').toString('utf16le');
 const harness=`$ErrorActionPreference='Stop';[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);$request=[Console]::In.ReadToEnd()|ConvertFrom-Json
$tokens=$null;$errors=$null;[void][Management.Automation.Language.Parser]::ParseInput($request.full,[ref]$tokens,[ref]$errors);if($errors.Count){throw 'Firewall script parse failed'}
${GATEWAY_IPV4_ADDRESS_FUNCTIONS}
$results=@(foreach($case in $request.cases){Test-QpIpv4AddressSet -Actual @($case.actual) -Expected @($case.expected)})
ConvertTo-Json -InputObject $results -Compress`;
 const result=spawnSync(invocation.command,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(harness,'utf16le').toString('base64')],
  {input:JSON.stringify({full,cases}),env:invocation.env,encoding:'utf8',windowsHide:true,shell:false,timeout:15000});
 assert.equal(result.error,undefined);assert.equal(result.status,0,result.stderr);
 assert.deepEqual(JSON.parse(result.stdout),cases.map(item=>item.equal));
});

test('firewall command failures remain fixed and do not echo process diagnostics',async()=>{
 await assert.rejects(configureGatewayFirewall(runtime,{previousRoot,run:async()=>({code:1,stderr:'private command or secret'})}),error=>error.code==='WINDOWS_SERVICE_PUBLIC'&&!/private|command|secret/.test(error.message));
});
