import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { command } from '../src/io.mjs';
import { createOpenVpnPki } from '../src/openvpn-site.mjs';
import { createWindowsOpenVpnSpec, buildWindowsOpenVpnInvocation, inspectWindowsOpenVpn, installWindowsOpenVpn, healthWindowsOpenVpn, OPENVPN_WINDOWS_ARTIFACT } from '../src/windows-openvpn.mjs';

const profile = JSON.parse(await readFile(new URL('../../launcher-bootstrap/examples/windows-internal.example.json', import.meta.url)));
profile.network.site = { driver: 'openvpn', port: 1194, transport: 'udp' };
const pki = await createOpenVpnPki(profile.deploymentId);
const options = { installRoot: `C:\\Program Files\\QPJoyLauncher-${createHash('sha256').update(profile.deploymentId).digest('hex').slice(0,16)}`, programFiles: 'C:\\Program Files', programData: 'C:\\ProgramData' };
const spec = createWindowsOpenVpnSpec(profile, pki, options);
const response = (fields = {}) => ({ code: 0, stdout: JSON.stringify({ schemaVersion: 1, serviceId: spec.serviceId, configHash: spec.configHash, interface: spec.interface, prepared: true, serviceRunning: true, localReady: true, ...fields }), stderr: '' });
function source(invocation) {
  const loader = Buffer.from(invocation.args.at(-1), 'base64').toString('utf16le');
  return gunzipSync(Buffer.from(loader.match(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/)[1], 'base64')).toString();
}

test('OpenVPN uses independent protected roots and SYSTEM only for its network service', () => {
  assert.match(spec.paths.codeRoot, /^C:\\Program Files\\QPJoyOpenVPN-/);
  assert.match(spec.paths.stateRoot, /^C:\\ProgramData\\QPJoyOpenVPN-/);
  assert.ok(!spec.paths.codeRoot.startsWith(options.installRoot));
  assert.equal(spec.paths.executable, 'C:\\Program Files\\OpenVPN\\bin\\openvpn.exe');
  assert.match(spec.xml, /<user>SYSTEM<\/user>/);
  assert.ok(!spec.xml.includes(pki.internal.keyPem));
  assert.ok(!spec.xml.includes('node.exe'));
  assert.match(spec.config, new RegExp(`dev-node ${spec.interface}`));
  assert.equal(spec.configHash, createHash('sha256').update(spec.config).digest('hex'));
  assert.throws(() => createWindowsOpenVpnSpec(profile, pki, { ...options, installRoot: 'C:\\Users\\someone\\payload' }), /受保护/);
  assert.throws(() => createWindowsOpenVpnSpec(profile, pki, { ...options, programData: 'C:\\ProgramData\\..\\Users' }), /受保护/);
});

test('PowerShell receives data through stdin, with fixed MSI features, verified closure and owned adapter', () => {
  const invocation = buildWindowsOpenVpnInvocation(profile, pki, options, 'prepare'), script = source(invocation);
  assert.ok(invocation.args.at(-1).length < 25_000, 'CreateProcess command line limit');
  assert.ok(!invocation.args.join(' ').includes(pki.internal.keyPem));
  assert.ok(JSON.parse(invocation.input).config.includes(pki.internal.keyPem.trim()));
  assert.match(script, /ADDLOCAL=OpenVPN,Drivers,Drivers.Wintun/);
  assert.match(script, /HashCheck \$p.paths.installer \$p.artifact.sha256;Vendor \$p.paths.installer/);
  assert.match(script, /tapctl create --hwid wintun --name \$p.interface/);
  assert.match(script, /owner.adapterGuid -ne/);
  assert.match(script, /Start-Process[^\n]*-WindowStyle Hidden/);
  assert.match(script, /Get-AuthenticodeSignature/);
  assert.match(script, /Get-NetRoute/);
  assert.match(script, /Firewall \$false 'ActiveStore'/);
  assert.match(script, /LocalPolicyModifyState -eq 0/);
  assert.match(script, /\$ping.Send\(\$p.domesticAddress,1500/);
  assert.ok(!script.includes('Initialization Sequence Completed'));
  assert.match(script, /'S-1-5-19'\),'ReadAndExecute'/);
  assert.ok(!script.includes('Remove-Item'));
  assert.equal(OPENVPN_WINDOWS_ARTIFACT.sha256.length, 64);
});

test('installation polls real readiness after prepare/start and never confuses service running with connected', async () => {
  const actions = [], progress = []; let time = 0, inspections = 0;
  const result = await installWindowsOpenVpn(profile, pki, { ...options, platform: 'win32', now: () => time, wait: async () => { time += 500; }, onProgress: async value => progress.push(value),
    run: async (_exe, _args, request) => { const { action } = JSON.parse(request.input); actions.push(action); return response({ localReady: action === 'inspect' && ++inspections >= 2 }); } });
  assert.deepEqual(actions, ['prepare', 'start', 'inspect', 'inspect']);
  assert.deepEqual(progress, ['openvpn-installing', 'openvpn-connecting']);
  assert.equal(result.status, 'installed'); assert.equal(result.h2iReady, false);
  assert.equal(result.confFile, spec.paths.confFile);
});

test('failed dependency, cancellation, invalid receipt and connection timeout are observable without destructive rollback', async () => {
  let calls = 0;
  await assert.rejects(installWindowsOpenVpn(profile, pki, { ...options, platform: 'win32', run: async () => { calls++; return { code: 1, stderr: 'QPLOVPN:EXISTING_OPENVPN' }; } }), /其他版本/);
  assert.equal(calls, 1);
  await assert.rejects(inspectWindowsOpenVpn(profile, pki, { ...options, platform: 'win32', run: async () => response({ serviceId: 'foreign' }) }), /无法核实/);
  const abort = new AbortController(); abort.abort();
  await assert.rejects(installWindowsOpenVpn(profile, pki, { ...options, platform: 'win32', signal: abort.signal, run: async () => { throw new Error('must not run'); } }), /abort/i);
  let time = 0;
  await assert.rejects(installWindowsOpenVpn(profile, pki, { ...options, platform: 'win32', readyTimeoutMs: 1000, now: () => time, wait: async () => { time += 500; }, run: async () => response({ localReady: false }) }), /ICMP Echo/);
  time = 0;
  await assert.rejects(installWindowsOpenVpn(profile, pki, { ...options, platform: 'win32', readyTimeoutMs: 1000, now: () => time, wait: async () => { time += 500; }, run: async () => response({ localReady: false, reason: 'firewall-policy' }) }), /有效防火墙/);
});

test('LocalService health has no PKI/admin dependency and refuses changed receipt or unverified evidence', async () => {
  const installed = { schemaVersion: 1, serviceId: spec.serviceId, interface: spec.interface, configHash: spec.configHash,
    codeRoot: spec.paths.codeRoot, stateRoot: spec.paths.stateRoot, statusFile: spec.paths.statusFile };
  let healthSource;
  const run = async (_exe, args, request) => {
    healthSource = Buffer.from(args.at(-1), 'base64').toString('utf16le');
    assert.ok(!request.input.includes('PRIVATE KEY'));
    assert.ok(!healthSource.includes('IsInRole'));
    assert.ok(!healthSource.includes('internal.ovpn'));
    assert.match(healthSource, /OpenVPN STATISTICS/);
    assert.ok(!/Get-CimInstance|Get-NetAdapter|Get-NetRoute|Get-NetIPAddress|Get-NetFirewall/.test(healthSource));
    assert.match(healthSource, /ServiceProcess.ServiceController/);
    assert.match(healthSource, /NetworkInterface\]::GetAllNetworkInterfaces/);
    assert.match(healthSource, /\$ping.Send\(\$p.domesticAddress,1500/);
    assert.match(healthSource, /Get-FileHash/);
    assert.match(healthSource, /owner.adapterGuid\).Trim/);
    return { code: 0, stdout: JSON.stringify({ schemaVersion: 1, serviceId: spec.serviceId, healthy: true, connected: true, reason: 'connected' }) };
  };
  assert.equal((await healthWindowsOpenVpn(profile, installed, { ...options, platform: 'win32', run })).healthy, true);
  assert.deepEqual(await healthWindowsOpenVpn(profile, { ...installed, stateRoot: 'C:\\Users\\public' }, { ...options, platform: 'win32', run: async () => { throw new Error('must not run'); } }), { healthy: false, connected: false, reason: 'invalid-receipt' });
  assert.equal((await healthWindowsOpenVpn(profile, installed, { ...options, platform: 'win32', run: async () => ({ code: 1 }) })).reason, 'probe-failed');
  assert.equal((await healthWindowsOpenVpn(profile, installed, { ...options, platform: 'win32', run: async () => ({ code: 0, stdout: '{"healthy":true}' }) })).reason, 'invalid-evidence');
  if(process.platform === 'win32'){
    const parser = '$errors=$null;$tokens=$null;[Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(),[ref]$tokens,[ref]$errors)|Out-Null;if($errors.Count){$errors|ForEach-Object{$_.Message};exit 1}';
    const result = await command(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(parser, 'utf16le').toString('base64')], { input: healthSource, timeout: 5000 });
    assert.equal(result.code, 0, result.stdout + result.stderr);
  }
});

test('generated immutable PowerShell script parses without executing installation commands', { skip: process.platform !== 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qpjoy-openvpn-parser-'));
  try {
    const file = join(dir, 'parse-target.ps1'); await writeFile(file, source(buildWindowsOpenVpnInvocation(profile, pki, options)));
    const parser = '$errors=$null;$tokens=$null;[Management.Automation.Language.Parser]::ParseFile([Console]::In.ReadToEnd(),[ref]$tokens,[ref]$errors)|Out-Null;if($errors.Count){$errors|ForEach-Object{$_.Message};exit 1}';
    const result = await command(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(parser, 'utf16le').toString('base64')], { input: file, timeout: 5000 });
    assert.equal(result.code, 0, result.stdout + result.stderr);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('ordinary-token health APIs read interfaces, route, SCM and firewall policy without CIM or mutation', { skip: process.platform !== 'win32' }, async () => {
  const script = source(buildWindowsOpenVpnInvocation(profile, pki, options));
  const native = script.match(/Add-Type -TypeDefinition @'\n[\s\S]*?\n'@/)[0];
  const probe = `${native}\nAdd-Type -AssemblyName System.ServiceProcess
$ErrorActionPreference='Stop'
$adapters=@([Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces())
$route=[QPJoyRoute]::Best('127.0.0.1')
$service=[ServiceProcess.ServiceController]::new('Dnscache')
try{$running=($service.Status -eq 'Running')}finally{$service.Dispose()}
$key=[Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\\CurrentControlSet\\Services\\Dnscache',$false)
try{$hasImage=[bool]$key.GetValue('ImagePath')}finally{$key.Dispose()}
$policy=New-Object -ComObject HNetCfg.FwPolicy2
$principal=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
[pscustomobject]@{adapters=$adapters.Count;routeIndex=$route.InterfaceIndex;serviceReadable=$hasImage;firewallReadable=($policy.CurrentProfileTypes -ge 0);elevated=$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)}|ConvertTo-Json -Compress`;
  const result = await command(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(probe, 'utf16le').toString('base64')], { timeout: 10000 });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const state = JSON.parse(result.stdout.replace(/^\uFEFF/, ''));
  assert.ok(state.adapters > 0); assert.ok(state.routeIndex > 0); assert.equal(state.serviceReadable, true); assert.equal(state.firewallReadable, true);
});

test('persistent rules do not pass effective validation when ActiveStore says local rules are disallowed', { skip: process.platform !== 'win32' }, async () => {
  const script = source(buildWindowsOpenVpnInvocation(profile, pki, options));
  const firewall = script.slice(script.indexOf('function EqualSet'), script.indexOf("Add-Type -TypeDefinition @'"));
  const probe = `$ErrorActionPreference='Stop'
$p=[pscustomobject]@{firewallPrefix='test';serviceId='test';interface='test';localAddress='10.203.0.2';domesticAddress='10.203.0.1';clientSubnet='10.204.0.0/24';tcpPorts=@(18443,53);udpPorts=@(53)}
function Reject($code){throw $code}
function Get-NetFirewallRule($PolicyStore,$Name){$script:protocol=$Name.Split('-')[-1];[pscustomobject]@{Description='qpjoy:test';Enabled='True';Direction='Inbound';Action='Allow';Profile='Any';EdgeTraversalPolicy='Block';PrimaryStatus='OK';EnforcementStatus=if($PolicyStore -eq 'ActiveStore'){@($script:enforcement)}else{@('NotApplicable')}}}
function Get-NetFirewallAddressFilter{[pscustomobject]@{LocalAddress=@('10.203.0.2');RemoteAddress=@('10.203.0.1','10.204.0.0/24')}}
function Get-NetFirewallPortFilter{[pscustomobject]@{Protocol=$script:protocol;LocalPort=if($script:protocol -eq 'TCP'){@(18443,53)}else{@(53)};RemotePort=@('Any')}}
function Get-NetFirewallApplicationFilter{[pscustomobject]@{Program='Any'}}
function Get-NetFirewallServiceFilter{[pscustomobject]@{Service='Any'}}
function Get-NetFirewallInterfaceFilter{[pscustomobject]@{InterfaceAlias=@('test')}}
${firewall}
$script:enforcement='LocalFirewallRulesDisallowed'
$persistent=Firewall $false
$blocked=Firewall $false 'ActiveStore'
$script:enforcement='Full'
$effective=Firewall $false 'ActiveStore'
[pscustomobject]@{persistent=$persistent;blocked=$blocked;effective=$effective}|ConvertTo-Json -Compress`;
  const result = await command(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(probe, 'utf16le').toString('base64')], { timeout: 10000 });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.replace(/^\uFEFF/, '')), { persistent: 2, blocked: 0, effective: 2 });
});

test('long or rotated logs cannot determine connection health; data-plane failure stays unhealthy', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qpjoy-openvpn-logs-'));
  try {
    await writeFile(join(dir, `${spec.serviceId}.out.log`), 'Initialization Sequence Completed\n' + 'ordinary line\n'.repeat(513));
    await writeFile(join(dir, `${spec.serviceId}.1.out.log`), 'Initialization Sequence Completed\n');
    const installed = { schemaVersion: 1, serviceId: spec.serviceId, interface: spec.interface, configHash: spec.configHash, codeRoot: spec.paths.codeRoot, stateRoot: spec.paths.stateRoot, statusFile: spec.paths.statusFile };
    for (const healthy of [true, false]) {
      const result = await healthWindowsOpenVpn(profile, installed, { ...options, platform: 'win32', run: async (_exe, args) => {
        const healthSource = Buffer.from(args.at(-1), 'base64').toString('utf16le');
        assert.ok(!/out\.log|Tail 512|Initialization Sequence Completed/.test(healthSource));
        assert.match(healthSource, /DefaultDllImportSearchPaths\(DllImportSearchPath.System32\)/);
        assert.match(healthSource, /clientRoute.NextHop -ne \[QPJoyRoute\]::Address\(\$p.domesticAddress\)/);
        assert.match(healthSource, /reply.Buffer/);
        return { code: 0, stdout: JSON.stringify({ schemaVersion: 1, serviceId: spec.serviceId, healthy, connected: healthy, reason: healthy ? 'connected' : 'data-plane-unreachable' }) };
      } });
      assert.equal(result.healthy, healthy);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
