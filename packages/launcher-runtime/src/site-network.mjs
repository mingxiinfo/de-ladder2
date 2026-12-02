import { generateKeyPairSync, createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { join, resolve, dirname } from 'node:path';
import { homedir } from 'node:os';
import { readFile, writeFile, realpath, mkdir, lstat } from 'node:fs/promises';
import { validateProfile } from '../../launcher-bootstrap/src/profile.mjs';
import { createPlan } from '../../launcher-bootstrap/src/plan.mjs';
import { renderNetworkConfig } from '../../launcher-bootstrap/src/network-config.mjs';
import { renderDnsConfig } from '../../launcher-bootstrap/src/dns-config.mjs';
import { json, atomicJson, privateDirectory, requireCommand } from './io.mjs';
import { createOpenVpnPki, validateOpenVpnPki, renderOpenVpnSite } from './openvpn-site.mjs';

const systemPowerShell = () => join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
const powerShellEnvironment = () => ({...process.env,PSModulePath:join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','Modules')});
const hash = value => createHash('sha256').update(value).digest('hex');
const samePath=(left,right)=>process.platform==='win32'?resolve(left).toLowerCase()===resolve(right).toLowerCase():resolve(left)===resolve(right);
async function regularPath(path,type,{optional=false}={}) {
  let info;try{info=await lstat(path);}catch(error){if(optional&&error.code==='ENOENT')return false;throw error;}
  if(info.isSymbolicLink()||!(type==='directory'?info.isDirectory():info.isFile())||!samePath(await realpath(path),path))throw new Error('网络运行路径被重定向或类型无效。');
  return true;
}
async function ownedOutputDirectory(directory) {
  let parent=directory;
  while(!await regularPath(parent,'directory',{optional:true})){const next=dirname(parent);if(next===parent)throw new Error('网络输出目录无效。');parent=next;}
  await mkdir(directory,{recursive:true,mode:0o700});await regularPath(directory,'directory');
}
export async function systemPeerTools({check=regularPath}={}) {
  const directory=join(process.env.SystemRoot||'C:\\Windows','System32','OpenSSH'),sshPath=join(directory,'ssh.exe'),keygen=join(directory,'ssh-keygen.exe');
  try{await check(sshPath,'file');await check(keygen,'file');}
  catch{throw Object.assign(new Error('后台 peer 同步需要 Windows 系统 OpenSSH 客户端，请先安装该系统组件；不会使用用户 PATH 或 Git 目录中的程序。'),{code:'SITE_NETWORK_PUBLIC'});}
  return {sshPath,keygen};
}
const pair = () => {
  const keys=generateKeyPairSync('x25519');
  return {privateKey:Buffer.from(keys.privateKey.export({format:'jwk'}).d,'base64url').toString('base64'),publicKey:Buffer.from(keys.publicKey.export({format:'jwk'}).x,'base64url').toString('base64')};
};
function controlKey() {
  const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:3072});
  const jwk=publicKey.export({format:'jwk'});
  const field=bytes=>{const length=Buffer.alloc(4);length.writeUInt32BE(bytes.length);return Buffer.concat([length,bytes]);};
  const integer=value=>{const bytes=Buffer.from(value,'base64url');return bytes[0]&0x80?Buffer.concat([Buffer.from([0]),bytes]):bytes;};
  return {privateKey:privateKey.export({format:'pem',type:'pkcs1'}),publicKey:`ssh-rsa ${Buffer.concat([field(Buffer.from('ssh-rsa')),field(integer(jwk.e)),field(integer(jwk.n))]).toString('base64')}`};
}
async function ownedConfig(configFile) {
  await regularPath(configFile,'file');
  const config=await json(configFile),checked=validateProfile(config.profile);
  if(config.schemaVersion!==1||!checked.valid||!samePath(configFile,join(checked.profile.internal.dataDir,'runtime.json')))throw new Error('运行配置位置或内容无效。');
  await regularPath(checked.profile.internal.dataDir,'directory');
  const marker=join(checked.profile.internal.dataDir,'runtime-owner.json');await regularPath(marker,'file');
  const owner=await json(marker);
  if(owner.schemaVersion!==1||owner.deploymentId!==checked.profile.deploymentId)throw new Error('运行配置不属于本次部署。');
  return config;
}

/** Protected materials only: never return this object to a browser or task log. */
export async function prepareSiteNetwork(configFile,{dependencies={}}={}) {
  const config=await ownedConfig(configFile),profile=config.profile;
  if(profile.internal.runtime!=='native'||profile.domestic.runtime!=='native'||profile.network.lanCidrs.length)throw new Error('当前站点链路安装支持原生运行和 Internal 本机服务；LAN 转发需后续单独配置。');
  const directory=join(profile.internal.dataDir,'network');await mkdir(directory,{recursive:true,mode:0o700});await regularPath(directory,'directory');
  if(config.serviceCode){const marker=join(profile.internal.dataDir,'.launcher-service-owner.json');await regularPath(marker,'file');const owner=await json(marker);if(owner.schemaVersion!==1||owner.deploymentId!==profile.deploymentId||owner.role!=='state')throw new Error('常驻状态目录归属无效。');}
  else await (dependencies.privateDirectory??privateDirectory)(directory);
  const stateFile=join(directory,'materials.json'),profileDigest=createPlan(profile).profileDigest;
  let material;
  if(await regularPath(stateFile,'file',{optional:true}))material=await json(stateFile);
  if(!material){material={schemaVersion:1,profileDigest,keys:{domestic:pair(),internal:pair()},createdAt:new Date().toISOString()};await atomicJson(stateFile,material);}
  if(material.schemaVersion!==1||material.profileDigest!==profileDigest)throw new Error('网络材料对应其他部署配置；不能直接覆盖现有隧道。');
  if(!material.control){material.control=controlKey();await atomicJson(stateFile,material);}
  if(profile.network.site?.driver==='openvpn'){
    if(!material.openvpnPKI){material.openvpnPKI=await createOpenVpnPki(profile.deploymentId);await atomicJson(stateFile,material);}
    validateOpenVpnPki(material.openvpnPKI,profile.deploymentId);
  }
  try {
    const key=createPrivateKey(material.control.privateKey);
    const publicKey=createPublicKey(key).export({format:'jwk'});
    const parts=material.control.publicKey.split(' '),raw=Buffer.from(parts[1]??'','base64');let offset=0;
    const field=()=>{if(offset+4>raw.length)throw new Error();const length=raw.readUInt32BE(offset);offset+=4;if(offset+length>raw.length)throw new Error();const value=raw.subarray(offset,offset+length);offset+=length;return value;};
    const unsigned=bytes=>{while(bytes.length>1&&bytes[0]===0)bytes=bytes.subarray(1);return bytes.toString('base64url');};
    if(key.asymmetricKeyType!=='rsa'||parts.length!==2||parts[0]!=='ssh-rsa'||field().toString()!=='ssh-rsa'||unsigned(field())!==publicKey.e||unsigned(field())!==publicKey.n||offset!==raw.length)throw new Error();
  }catch{throw new Error('专用控制密钥与公钥不一致。');}
  const controlKeyFile=join(directory,'peer-control.key');
  await regularPath(controlKeyFile,'file',{optional:true});
  try{await writeFile(controlKeyFile,material.control.privateKey,{flag:'wx',mode:0o600});}
  catch(error){if(error.code!=='EEXIST')throw error;if(await readFile(controlKeyFile,'utf8')!==material.control.privateKey)throw new Error('控制密钥文件不符，未覆盖。');}
  const suffix=hash(profile.deploymentId).slice(0,10),remote=`/opt/qpjoy-launcher/${suffix}/current`;
  const network=renderNetworkConfig(profile,{keys:material.keys,tls:{certificateFile:`${remote}/server.crt`,privateKeyFile:`${remote}/server.key`},upstreams:{identityProtocol:'https',trustedCertificateFile:`${remote}/ca.crt`,serverName:`launcher.${profile.access.dns.zone}`}});
  if(network.status!=='ready')throw new Error(network.message??'网络配置未就绪。');
  if(material.openvpnPKI)network.openvpn=renderOpenVpnSite(profile,material.openvpnPKI);
  const dns=renderDnsConfig(profile,{serial:1,records:[{name:`launcher.${profile.access.dns.zone}`,type:'A',value:profile.network.internalAddress,ttlSeconds:60,source:'internal-service'}],views:[]});
  return {config,profileDigest,directory,material,network,dns,controlPublicKey:material.control.publicKey,controlKeyFile};
}

/** Called while the controller holds the supervisor lock, after both site installs succeeded. */
export async function enableSiteRuntime(configFile,{dnsDir}={}) {
  const {config,profileDigest,directory,dns,controlKeyFile,network,material}=await prepareSiteNetwork(configFile),profile=config.profile;
  if(!dnsDir)throw new Error('缺少固定 DNS 运行组件。');
  if(!config.serviceCode?.installRoot||!samePath(dnsDir,join(config.serviceCode.installRoot,'payload','dns')))throw new Error('DNS 必须使用受保护代码目录中的固定制品。');
  let openvpn;
  if(profile.network.site?.driver==='openvpn'){
    const {inspectWindowsOpenVpn}=await import('./windows-openvpn.mjs');
    openvpn=await inspectWindowsOpenVpn(profile,material.openvpnPKI,{installRoot:config.serviceCode.installRoot});
    if(!openvpn.prepared||!openvpn.serviceRunning||!openvpn.localReady)throw new Error('OpenVPN 尚未连接成功，请检查公网服务器端口和服务状态。');
  }else{
    const installedFile=join(directory,'windows-network.json');await regularPath(installedFile,'file');
    const installed=await json(installedFile),confFile=join(config.serviceCode.installRoot,'managed-network',`${network.interfaces.internal}.conf`);await regularPath(confFile,'file');
    if(installed.schemaVersion!==1||installed.status!=='installed'||installed.profileDigest!==profileDigest||installed.confFile!==confFile||installed.configHash!==hash(network.internal.wireguard)||hash(await readFile(confFile))!==installed.configHash)throw new Error('Windows 站点网络尚未安装成功或配置已变化。');
  }
  const {sshPath,keygen}=await systemPeerTools();
  const host=profile.domestic.ssh.port===22?profile.domestic.ssh.host:`[${profile.domestic.ssh.host}]:${profile.domestic.ssh.port}`;
  const files=profile.domestic.ssh.knownHostsFile?[profile.domestic.ssh.knownHostsFile]:[join(homedir(),'.ssh','known_hosts'),...(process.platform==='win32'?[join(process.env.ProgramData||'C:\\ProgramData','ssh','ssh_known_hosts')]:['/etc/ssh/ssh_known_hosts'])];
  const trusted=[];
  for(const file of files){
    try{const found=await requireCommand(keygen,['-F',host,'-f',file],{timeout:5000});trusted.push(...found.stdout.split(/\r?\n/).filter(line=>line&&!line.startsWith('#')));}
    catch{/* A missing file or no matching host is not trust. At least one match is required below. */}
  }
  if(!trusted.length)throw new Error('未找到本次 Domestic 已信任的 SSH 主机密钥，不能把无人值守连接交给系统服务。');
  const knownHostsFile=join(directory,'peer-known-hosts');await regularPath(knownHostsFile,'file',{optional:true});await writeFile(knownHostsFile,[...new Set(trusted)].join('\n')+'\n',{mode:0o600});
  for(const artifact of dns.artifacts){await ownedOutputDirectory(dirname(artifact.path));await regularPath(artifact.path,'file',{optional:true});await writeFile(artifact.path,artifact.content,{mode:0o600});}
  const executable=join(resolve(dnsDir),process.platform==='win32'?'coredns.exe':'coredns');
  const version=await requireCommand(executable,['-version'],{timeout:5000});if(!version.stdout.includes('CoreDNS-1.15.0'))throw new Error('DNS 组件版本与分发清单不符。');
  config.siteNetwork={schemaVersion:1,profileDigest,profileHash:hash(JSON.stringify(validateProfile(profile).profile)),interfaces:network.interfaces,
    domesticPublicKey:material.keys.domestic.publicKey,internalPublicKey:material.keys.internal.publicKey,
    dnsExecutable:executable,sshPath,controlKeyFile,knownHostsFile,enabledAt:new Date().toISOString(),...(openvpn?{protocol:'openvpn',openvpn}: {})};
  config.identityBindAddresses=['127.0.0.1',profile.network.internalAddress];
  await atomicJson(configFile,config);
  return {status:'enabled',scope:'site-network',h2iReady:false,systemServiceInstalled:false};
}

export function windowsNetworkScript(profile,interfaceName,action) {
  const checked=validateProfile(profile);
  if(!checked.valid||profile.internal.os!=='windows'||!/^[a-zA-Z][a-zA-Z0-9_-]{0,14}$/.test(interfaceName))throw new Error('Windows 网络配置无效。');
  if(!['inspect','apply-firewall','remove-firewall'].includes(action))throw new Error('网络动作无效。');
  const suffix=hash(profile.deploymentId).slice(0,10),prefix=`QPJoy-${suffix}`;
  const value=Buffer.from(JSON.stringify({service:`WireGuardTunnel$${interfaceName}`,prefix,localAddress:profile.network.internalAddress,remoteAddresses:[`${profile.network.domesticAddress}/32`,profile.network.clientSubnet],tcp:[profile.internal.ports.identity,profile.internal.ports.dns],udp:[profile.internal.ports.dns]})).toString('base64');
  const preamble=`$ErrorActionPreference='Stop'\n$v=([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${value}'))|ConvertFrom-Json)\n$identity=[Security.Principal.WindowsIdentity]::GetCurrent()\n$principal=[Security.Principal.WindowsPrincipal]::new($identity)\nif(-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){throw 'Administrator required'}\n`;
  if(action==='inspect')return preamble+`$service=Get-CimInstance Win32_Service -Filter ("Name='"+$v.service+"'")\n$rules=@(Get-NetFirewallRule -PolicyStore ActiveStore -Name ($v.prefix+'-*') -ErrorAction SilentlyContinue | ForEach-Object {\n$r=$_;$a=$r|Get-NetFirewallAddressFilter;$p=$r|Get-NetFirewallPortFilter;$app=$r|Get-NetFirewallApplicationFilter;$s=$r|Get-NetFirewallServiceFilter;$i=$r|Get-NetFirewallInterfaceFilter;$t=$r|Get-NetFirewallInterfaceTypeFilter\n@{name=$r.Name;description=$r.Description;enabled=[string]$r.Enabled;direction=[string]$r.Direction;action=[string]$r.Action;profile=[string]$r.Profile;edgeTraversal=[string]$r.EdgeTraversalPolicy;protocol=[string]$p.Protocol;localAddresses=@($a.LocalAddress);remoteAddresses=@($a.RemoteAddress);localPorts=@($p.LocalPort);remotePorts=@($p.RemotePort);program=$app.Program;service=$s.Service;interfaces=@($i.InterfaceAlias);interfaceType=[string]$t.InterfaceType}\n})\n@{service=if($service){@{name=$service.Name;path=$service.PathName;state=$service.State;startMode=$service.StartMode;account=$service.StartName}}else{$null};rules=$rules}|ConvertTo-Json -Depth 6 -Compress\n`;
  if(action==='remove-firewall')return preamble+`foreach($protocol in @('TCP','UDP')){$name=$v.prefix+'-'+$protocol;$rule=Get-NetFirewallRule -Name $name -ErrorAction SilentlyContinue;if($rule){if($rule.Description -ne ('qpjoy:'+ $v.prefix)){throw 'Foreign firewall rule'};Remove-NetFirewallRule -Name $name}}\n`;
  return preamble+`foreach($protocol in @('TCP','UDP')){\n$name=$v.prefix+'-'+$protocol\n$rule=Get-NetFirewallRule -Name $name -ErrorAction SilentlyContinue\nif($rule){throw 'Firewall rule already exists; inspect ownership before retry'}\n$ports=if($protocol -eq 'TCP'){$v.tcp}else{$v.udp}\nNew-NetFirewallRule -Name $name -DisplayName $name -Description ('qpjoy:'+ $v.prefix) -Direction Inbound -Action Allow -Profile Any -Protocol $protocol -LocalAddress $v.localAddress -LocalPort $ports -RemoteAddress $v.remoteAddresses | Out-Null\n}\n`;
}

const sameSet=(actual,expected)=>Array.isArray(actual)&&actual.length===expected.length&&[...actual].map(String).sort().join('\n')===[...expected].map(String).sort().join('\n');
const addressText=value=>{
  let text=String(value);const mask=/^([^/]+)\/(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if(mask){const bits=mask[2].split('.').map(part=>Number(part).toString(2).padStart(8,'0')).join('');if(/^1*0*$/.test(bits))text=`${mask[1]}/${bits.indexOf('0')<0?32:bits.indexOf('0')}`;}
  return text.replace(/\/32$/,'');
};
export function validateWindowsNetworkInspection(inspection,profile,interfaceName,{executable,confFile}={}) {
  if(!inspection||!Array.isArray(inspection.rules))throw new Error('无法确认 Windows 网络状态。');
  const prefix=`QPJoy-${hash(profile.deploymentId).slice(0,10)}`,names=new Set();
  if(inspection.service) {
    const service=inspection.service,match=typeof service.path==='string'&&/^\s*(?:"([^"]+)"|(\S+))\s+\/tunnelservice\s+(?:"([^"]+)"|(\S+))\s*$/i.exec(service.path);
    if(service.name!==`WireGuardTunnel$${interfaceName}`||!match||!samePath(match[1]??match[2],executable)||!samePath(match[3]??match[4],confFile)
      ||service.startMode!=='Auto'||!['LocalSystem','NT AUTHORITY\\SYSTEM'].includes(service.account))throw new Error('已有 WireGuard 服务程序、配置路径或身份不匹配。');
  }
  for(const rule of inspection.rules) {
    const protocol=rule.protocol==='6'?'TCP':rule.protocol==='17'?'UDP':rule.protocol;
    if(!['TCP','UDP'].includes(protocol)||rule.name!==`${prefix}-${protocol}`||names.has(rule.name)||rule.description!==`qpjoy:${prefix}`
      ||rule.enabled!=='True'||rule.direction!=='Inbound'||rule.action!=='Allow'||rule.profile!=='Any'||rule.edgeTraversal!=='Block'
      ||!sameSet(rule.localAddresses?.map(addressText),[profile.network.internalAddress])
      ||!sameSet(rule.remoteAddresses?.map(addressText),[profile.network.domesticAddress,profile.network.clientSubnet])
      ||!sameSet(rule.localPorts,protocol==='TCP'?[profile.internal.ports.identity,profile.internal.ports.dns]:[profile.internal.ports.dns])
      ||!sameSet(rule.remotePorts,['Any'])||rule.program!=='Any'||rule.service!=='Any'||!sameSet(rule.interfaces,['Any'])||rule.interfaceType!=='Any')throw new Error('已有防火墙规则与本部署的地址、端口或权限不一致。');
    names.add(rule.name);
  }
  return {complete:inspection.service?.state==='Running'&&names.size===2};
}

/** Explicit privileged action. Does not install a background Core service. */
export async function installWindowsSiteNetwork(configFile,{wireguardDir,networkConfigDir,installRoot:protectedRoot,signal,run=requireCommand,prepare=prepareSiteNetwork}={}) {
  const candidate=await prepare(configFile);
  if(candidate.config.profile.network.site?.driver==='openvpn'){
    if(!protectedRoot||!samePath(protectedRoot,candidate.config.serviceCode?.installRoot??''))throw new Error('OpenVPN 需要本次部署的受保护代码目录。');
    const {installWindowsOpenVpn}=await import('./windows-openvpn.mjs');
    return installWindowsOpenVpn(candidate.config.profile,candidate.material.openvpnPKI,{installRoot:protectedRoot,signal});
  }
  if(process.platform!=='win32')throw new Error('此执行器仅用于 Windows Internal。');
  if(!wireguardDir||!networkConfigDir)throw new Error('未提供受保护的 WireGuard 制品与配置目录。');
  signal?.throwIfAborted();
  const prepared=candidate,{config,network,directory,profileDigest}=prepared,profile=config.profile;
  const installRoot=config.serviceCode?.installRoot;
  if(!installRoot||!samePath(wireguardDir,join(installRoot,'payload','wireguard'))||!samePath(networkConfigDir,join(installRoot,'managed-network')))throw new Error('隧道服务只能使用受保护安装目录中的固定程序与配置。');
  await regularPath(networkConfigDir,'directory');const installOwnerFile=join(installRoot,'.launcher-service-owner.json');await regularPath(installOwnerFile,'file');const installOwner=await json(installOwnerFile);
  if(installOwner.schemaVersion!==1||installOwner.deploymentId!==profile.deploymentId||installOwner.role!=='install')throw new Error('受保护隧道目录归属不符。');
  const execute=script=>run(systemPowerShell(),['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{signal,timeout:30000,env:powerShellEnvironment()});
  const inspection=JSON.parse((await execute(windowsNetworkScript(profile,network.interfaces.internal,'inspect'))).stdout);
  const stateFile=join(directory,'windows-network.json'),confFile=join(networkConfigDir,`${network.interfaces.internal}.conf`);
  let state;if(await regularPath(stateFile,'file',{optional:true}))state=await json(stateFile);
  const desiredHash=hash(network.internal.wireguard);
  if(state&&(state.schemaVersion!==1||!['installing','installed','failed'].includes(state.status)||state.profileDigest!==profileDigest||state.configHash!==desiredHash||state.confFile!==confFile))throw new Error('已有网络安装记录与本次配置不同。');
  if(inspection.service&&!state)throw new Error('同名 WireGuard 系统服务已存在且不属于本次安装。');
  if(inspection.rules?.length&&!state)throw new Error('同名防火墙规则已存在且不属于本次安装。');
  const executable=join(resolve(wireguardDir),'wireguard.exe');
  const verified=validateWindowsNetworkInspection(inspection,profile,network.interfaces.internal,{executable,confFile});
  if(await regularPath(confFile,'file',{optional:true})) { if(hash(await readFile(confFile))!==desiredHash)throw new Error('WireGuard 配置已变化，未覆盖。'); }
  else if(inspection.service)throw new Error('已有 WireGuard 服务缺少受保护配置。');
  if(state?.status==='installed'&&verified.complete){const marker=join(installRoot,'.launcher-network-owner.json');await regularPath(marker,'file');const owner=await json(marker);if(owner.schemaVersion!==1||owner.deploymentId!==profile.deploymentId||owner.profileDigest!==profileDigest||owner.path!==`managed-network/${network.interfaces.internal}.conf`||owner.sha256!==desiredHash)throw new Error('受保护隧道配置归属不符。');return {status:'installed',interface:network.interfaces.internal,scope:'site-tunnel',h2iReady:false};}
  if(inspection.rules?.length)throw new Error('上次网络安装未完成，需先核对本部署已有防火墙规则。');
  try{await writeFile(confFile,network.internal.wireguard,{flag:'wx',mode:0o600});}
  catch(error){if(error.code!=='EEXIST')throw error;if(hash(await readFile(confFile))!==desiredHash)throw new Error('WireGuard 配置已变化，未覆盖。');}
  const protectedMarker=join(installRoot,'.launcher-network-owner.json'),protectedOwner={schemaVersion:1,deploymentId:profile.deploymentId,profileDigest,path:`managed-network/${network.interfaces.internal}.conf`,sha256:desiredHash};
  if(await regularPath(protectedMarker,'file',{optional:true})){const owner=await json(protectedMarker);if(Object.entries(protectedOwner).some(([key,value])=>owner[key]!==value))throw new Error('受保护隧道配置属于其他部署，未覆盖。');}
  else await atomicJson(protectedMarker,protectedOwner);
  await atomicJson(stateFile,{schemaVersion:1,profileDigest,configHash:desiredHash,confFile,status:'installing',startedAt:new Date().toISOString()});
  let attemptedInstall=false;
  try {
    signal?.throwIfAborted();
    if(!inspection.service){attemptedInstall=true;await run(executable,['/installtunnelservice',confFile],{signal,timeout:30000});}
    await execute(windowsNetworkScript(profile,network.interfaces.internal,'apply-firewall'));
    const after=JSON.parse((await execute(windowsNetworkScript(profile,network.interfaces.internal,'inspect'))).stdout);
    if(!validateWindowsNetworkInspection(after,profile,network.interfaces.internal,{executable,confFile}).complete)throw new Error('WireGuard 系统服务或防火墙尚未就绪。');
    signal?.throwIfAborted();
    await atomicJson(stateFile,{schemaVersion:1,profileDigest,configHash:desiredHash,confFile,status:'installed',completedAt:new Date().toISOString()});
    return {status:'installed',interface:network.interfaces.internal,scope:'site-tunnel',h2iReady:false};
  }catch(error){
    let rollback='completed';
    const rollbackRun=script=>run(systemPowerShell(),['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{timeout:30000,env:powerShellEnvironment()});
    let current;
    try{current=JSON.parse((await rollbackRun(windowsNetworkScript(profile,network.interfaces.internal,'inspect'))).stdout);}catch{rollback='unknown';}
    if(current) {
      try{validateWindowsNetworkInspection({...current,service:null},profile,network.interfaces.internal,{executable,confFile});await rollbackRun(windowsNetworkScript(profile,network.interfaces.internal,'remove-firewall'));}catch{rollback='unknown';}
      if(attemptedInstall&&current.service)try{validateWindowsNetworkInspection({service:current.service,rules:[]},profile,network.interfaces.internal,{executable,confFile});await run(executable,['/uninstalltunnelservice',network.interfaces.internal],{timeout:30000});}catch{rollback='unknown';}
      try{const after=JSON.parse((await rollbackRun(windowsNetworkScript(profile,network.interfaces.internal,'inspect'))).stdout);validateWindowsNetworkInspection(after,profile,network.interfaces.internal,{executable,confFile});if(after.rules.length||(attemptedInstall&&after.service))rollback='unknown';}catch{rollback='unknown';}
    }
    await atomicJson(stateFile,{schemaVersion:1,profileDigest,configHash:desiredHash,confFile,status:'failed',rollback,failedAt:new Date().toISOString()});
    throw new Error(`Windows 站点网络安装失败；本次变更回退状态：${rollback}。`);
  }
}
