import { createHash,randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile,writeFile,lstat,realpath,rename,unlink,open } from 'node:fs/promises';
import { join,win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { containsCidr } from './profile.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const same=(left,right)=>win32.resolve(left).toLowerCase()===win32.resolve(right).toLowerCase();
const powershell='C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const executable='C:\\Program Files\\WireGuard\\wireguard.exe',wg='C:\\Program Files\\WireGuard\\wg.exe';
export function windowsClientNames(imported){const tag=hash(imported.profile.deploymentId).slice(0,10),name=`qph-${tag}`;
  const root=`C:\\Program Files\\QPJoyNativeH2I-${tag}`;
  return {root,name,confFile:win32.join(root,'wireguard',`${name}.conf`),service:`WireGuardTunnel$${name}`,
    comment:`QPJoyNativeH2I:${imported.profileId}`,executable,wg,powershell};}

async function command(file,args,{input='',timeout=30000}={}){
  return new Promise((resolve,reject)=>{const child=spawn(file,args,{windowsHide:true,shell:false,env:{...process.env,PSModulePath:'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules'},stdio:['pipe','pipe','pipe']});let stdout='',size=0,done=false,inputFailed=false;
    const finish=(error,value)=>{if(done)return;done=true;clearTimeout(timer);error?reject(error):resolve(value);};
    const timer=setTimeout(()=>{child.kill();finish(new Error('Windows 网络操作超时；需核对归属状态。'));},timeout);
    child.stdout.on('data',data=>{size+=data.length;if(size>1024*1024){child.kill();return;}stdout+=data;});
    // Do not return shell stderr: a failed command can echo sensitive config paths/material.
    child.stderr.resume();child.stdin.on('error',()=>{inputFailed=true;});child.once('error',()=>finish(new Error('无法启动受控 Windows 网络命令。')));
    child.once('close',code=>{code===0&&size<=1024*1024&&!inputFailed?finish(null,stdout):finish(new Error('Windows 网络操作未通过；没有确认连接就绪。'));});child.stdin.end(input);
  });
}

export function windowsHostScript(action){
  if(!['probe','prepare','inspect','inspect-cleanup','inspect-absent','nrpt-apply','nrpt-remove','verify-path','secure-created','prepare-config-dir'].includes(action))throw new Error('Unsupported Windows network action');
  return `$ErrorActionPreference='Stop'
$inputData=ConvertFrom-Json ([Console]::In.ReadToEnd())
$admin=([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
function Assert-NoReparse([string]$path){$item=Get-Item -LiteralPath $path -Force;while($item){if($item.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'redirected path'};$item=$item.Parent}}
function Check-Acl([string]$path,[long]$mask){$trusted=@('S-1-5-18','S-1-5-32-544','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464');$acl=Get-Acl -LiteralPath $path;$owner=$acl.GetOwner([Security.Principal.SecurityIdentifier]).Value;if($owner -notin $trusted){throw 'unowned protected path'};foreach($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])){if($rule.AccessControlType -eq 'Allow' -and -not ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and ([long]$rule.FileSystemRights -band $mask) -and $rule.IdentityReference.Value -notin $trusted){throw 'writable protected path'}}}
function Assert-Protected([string]$path){Assert-NoReparse $path;Check-Acl $path 852310;$parent=Split-Path -Parent $path;while($parent){Check-Acl $parent 852032;$next=Split-Path -Parent $parent;if($next -eq $parent){break};$parent=$next}}
function Set-OwnedAcl([string]$path,[bool]$directory){if($directory){$acl=New-Object Security.AccessControl.DirectorySecurity}else{$acl=New-Object Security.AccessControl.FileSecurity};$acl.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'));$acl.SetAccessRuleProtection($true,$false);foreach($sid in @('S-1-5-18','S-1-5-32-544')){if($directory){$rule=[Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid),'FullControl','ContainerInherit,ObjectInherit','None','Allow')}else{$rule=[Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid),'FullControl','Allow')};$acl.AddAccessRule($rule)};Set-Acl -LiteralPath $path -AclObject $acl}
function Check-Binary([string]$file){Assert-Protected $file;$signature=Get-AuthenticodeSignature -LiteralPath $file;if($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(^|, )O=WireGuard LLC(,|$)'){throw 'untrusted WireGuard binary'}}
function Service { $service=Get-CimInstance Win32_Service -Filter ("Name='"+$inputData.service+"'");if($service){@{name=$service.Name;path=$service.PathName;state=$service.State;account=$service.StartName}}else{$null} }
function Rules { @(Get-DnsClientNrptRule -ErrorAction Stop | ForEach-Object {@{name=$_.Name;comment=$_.Comment;displayName=$_.DisplayName;namespaces=@($_.Namespace);servers=@($_.NameServers)}}) }
if('${action}' -eq 'probe'){Check-Binary $inputData.executable;Check-Binary $inputData.wg;@{elevated=$admin;binaryTrusted=$true}|ConvertTo-Json -Compress;exit}
if(-not $admin){throw 'administrator required'}
if('${action}' -eq 'inspect-absent'){@{service=(Service);rules=@(Rules)}|ConvertTo-Json -Depth 8 -Compress;exit}
if('${action}' -eq 'prepare'){
  Assert-Protected 'C:\\Program Files';
  $created=$false
  if(-not (Test-Path -LiteralPath $inputData.root)){
    New-Item -ItemType Directory -Path $inputData.root|Out-Null
    Set-OwnedAcl $inputData.root $true;$created=$true
  }
  Assert-Protected $inputData.root;@{ready=$true;created=$created}|ConvertTo-Json -Compress;exit
}
Assert-Protected $inputData.root
if('${action}' -eq 'prepare-config-dir'){$directory=Join-Path $inputData.root 'wireguard';if(-not(Test-Path -LiteralPath $directory)){New-Item -ItemType Directory -Path $directory|Out-Null;Set-OwnedAcl $directory $true};Assert-Protected $directory;@{ready=$true}|ConvertTo-Json -Compress;exit}
if('${action}' -in @('verify-path','secure-created')){
  $full=[IO.Path]::GetFullPath($inputData.path);if(-not $full.StartsWith($inputData.root+'\\',[StringComparison]::OrdinalIgnoreCase)){throw 'outside owned directory'}
  Assert-NoReparse $full
  if('${action}' -eq 'secure-created'){if([IO.Path]::GetFileName($full) -notmatch '^(\\.native-[a-f0-9-]+\\.tmp|active\\.lock)$'){throw 'not a staging file'};Set-OwnedAcl $full $false}
  Assert-Protected $full;@{ready=$true}|ConvertTo-Json -Compress;exit
}
$rules=Rules
if('${action}' -eq 'nrpt-apply'){
  foreach($namespace in $inputData.namespaces){Add-DnsClientNrptRule -Namespace $namespace -NameServers $inputData.dnsServer -DisplayName $inputData.name -Comment $inputData.comment -ErrorAction Stop|Out-Null}
}
if('${action}' -eq 'nrpt-remove'){
  foreach($rule in $rules){if($rule.comment -eq $inputData.comment -and $rule.displayName -eq $inputData.name){Remove-DnsClientNrptRule -Name $rule.name -Force -ErrorAction Stop}}
}
$routes=@();if('${action}' -eq 'inspect'){$routes=@(Get-NetRoute -AddressFamily IPv4 -ErrorAction Stop | ForEach-Object {$_.DestinationPrefix})}
@{service=(Service);rules=@(Rules);routes=$routes}|ConvertTo-Json -Depth 8 -Compress
`;
}

function scope(imported){const zone=imported.profile.dns.matchDomains[0];return {namespaces:[zone,`.${zone}`],dnsServer:imported.profile.dns.server};}
export function validateWindowsClientInspection(value,imported,names,{allowOwned=true,cleanupOnly=false}={}){
  if(!value||!Array.isArray(value.rules))throw new Error('无法确认 Windows NRPT 状态。');
  if(value.service){const item=value.service,match=/^\s*(?:"([^"]+)"|(\S+))\s+\/tunnelservice\s+(?:"([^"]+)"|(\S+))\s*$/i.exec(item.path??'');
    if(!allowOwned||item.name!==names.service||!match||!same(match[1]??match[2],names.executable)||!same(match[3]??match[4],names.confFile)||!['LocalSystem','NT AUTHORITY\\SYSTEM'].includes(item.account))throw new Error('同名 WireGuard 服务不属于此部署。');}
  const expected=scope(imported),own=[];
  for(const rule of value.rules){
    if(rule.comment===names.comment&&rule.displayName===names.name){if(!allowOwned||rule.namespaces.length!==1||!expected.namespaces.includes(rule.namespaces[0])||rule.servers.length!==1||rule.servers[0]!==expected.dnsServer)throw new Error('已有本部署 NRPT 规则与连接资料不符。');own.push(rule);continue;}
    if(!cleanupOnly)for(const namespace of rule.namespaces??[]){const normal=String(namespace).replace(/^\./,'').toLowerCase(),zone=expected.namespaces[0];if(!normal||normal===zone||normal.endsWith(`.${zone}`)||zone.endsWith(`.${normal}`))throw new Error('已有其他程序管理此 DNS 范围，未接管。');}
  }
  if(new Set(own.flatMap(rule=>rule.namespaces)).size!==own.length)throw new Error('本部署存在重复 NRPT 规则。');
  return {ownRules:own,ready:value.service?.state==='Running'&&own.length===expected.namespaces.length};
}

async function regular(path){const entry=await lstat(path);if(!entry.isFile()||entry.isSymbolicLink()||entry.nlink!==1||!same(await realpath(path),path))throw new Error('网络材料路径无效、硬链接或被重定向。');}
function assertConfig(config,options,imported){
  if(typeof config!=='string'||config.length>32768||/^\s*(?:PreUp|PostUp|PreDown|PostDown|Table|DNS)\s*=/im.test(config))throw new Error('不允许网络配置包含脚本或全局 DNS。');
  const values=name=>[...config.matchAll(new RegExp(`^${name}\\s*=\\s*(.+)$`,'gm'))].map(match=>match[1].trim());
  if(values('PrivateKey').length!==1||values('PrivateKey')[0]!==options.privateKey||values('Address').join()!==`${options.routePlan.leaseIp}/32`
    ||values('PublicKey').join()!==options.routePlan.domesticRelayPublicKey||values('Endpoint').join()!==options.routePlan.domesticRelayEndpoint
    ||(config.match(/^\[Peer\]$/gm)??[]).length!==1)throw new Error('WireGuard 配置与已验证租约不符。');
  const allowed=values('AllowedIPs').flatMap(line=>line.split(',').map(value=>value.trim()));
  if(!allowed.length||allowed.some(value=>!options.routePlan.routeCidrs.some(parent=>containsCidr(parent,value))))throw new Error('WireGuard 路由超出已授权快照。');
  if(options.routePlan.dnsServer!==imported.profile.dns.server)throw new Error('DNS 不匹配。');
}

/** First Windows delivery: explicit elevated GUI, dedicated per-deployment tunnel, no legacy pipe. */
export function createWindowsNetworkHost({core,wireguard,wireguardCore,platform=process.platform,run=command,verifyFile=regular}={}){
  let availability={available:false,reason:'Windows 客户端需以管理员身份启动，并已安装官方 WireGuard。'};
  const call=async(action,input)=>JSON.parse(await run(powershell,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(windowsHostScript(action),'utf16le').toString('base64')],{input:JSON.stringify(input)}));
  const checkFile=async(path,input)=>{await regular(path);await call('verify-path',{...input,path});};
  async function safeWrite(path,content,input,{exclusive=false}={}){
    try{await checkFile(path,input);if(exclusive)throw new Error('已有受保护材料，未覆盖。');}catch(error){if(error.code!=='ENOENT')throw error;}
    const temp=win32.join(win32.dirname(path),`.native-${randomUUID()}.tmp`);
    try{await writeFile(temp,content,{flag:'wx',mode:0o600});await regular(temp);await call('secure-created',{...input,path:temp});await rename(temp,path);await checkFile(path,input);}
    finally{await unlink(temp).catch(error=>{if(error.code!=='ENOENT')throw error;});}
  }
  return {
    async status(){if(platform!=='win32')return {available:false,reason:'此网络执行器仅支持 Windows；当前系统尚未配置对应执行器。'};try{await verifyFile(executable);await verifyFile(wg);const result=await call('probe',{executable,wg});availability=result.elevated?{available:true,reason:'以管理员运行；连接时仅安装本部署的独立隧道与 split DNS 规则。'}:{available:false,reason:'请关闭后以管理员身份运行客户端。不会自动提权或修改已有隧道。'};}catch{availability={available:false,reason:'未能完成 WireGuard 签名及目录权限核验。请确认官方 WireGuard 已安装至 C:\\Program Files\\WireGuard，且系统 PowerShell 模块可用。'};}return availability;},
    async prepare(imported){
      if(!(await this.status()).available)throw new Error(availability.reason);
      const names=windowsClientNames(imported),input={...names,...scope(imported)},ownerFile=join(names.root,'owner.json'),installationFile=join(names.root,'installation.json');
      // Creation is restricted to a deployment-specific Program Files directory.
      const preparedRoot=await call('prepare',input);
      let owner;
      try{await checkFile(ownerFile,input);owner=JSON.parse(await readFile(ownerFile,'utf8'));if(owner.profileId!==imported.profileId||owner.deploymentId!==imported.profile.deploymentId)throw new Error('已有客户端目录对应另一份连接资料，需显式迁移。');}
      catch(error){if(error.code!=='ENOENT')throw error;if(!preparedRoot.created)throw new Error('已有目录缺少本部署归属记录，未接管。');owner={schemaVersion:1,profileId:imported.profileId,deploymentId:imported.profile.deploymentId};await safeWrite(ownerFile,JSON.stringify(owner),input,{exclusive:true});}
      let installation;
      try{await checkFile(installationFile,input);installation=JSON.parse(await readFile(installationFile,'utf8'));if(!installation.installId||!installation.deviceId||core.wireGuardPublicKeyFromPrivateKey(installation.keyPair.privateKey)!==installation.keyPair.publicKey)throw new Error('已有客户端密钥材料不匹配。');}
      catch(error){if(error.code!=='ENOENT')throw error;installation={installId:randomUUID(),deviceId:randomUUID(),keyPair:core.createLauncherWireGuardKeyPair(),platform:'win32',deviceLabel:'Native H2I Windows'};await safeWrite(installationFile,JSON.stringify(installation),input,{exclusive:true});}
      let locked=false,lockFile=join(names.root,'active.lock'),installed=false;
      const inspect=async(cleanupOnly=false)=>{const value=await call(cleanupOnly?'inspect-cleanup':'inspect',input);return {value,...validateWindowsClientInspection(value,imported,names,{cleanupOnly})};};
      const facade={
        async connectLauncherWireGuardPeer(options){
          if(!locked)throw new Error('未持有客户端网络所有权。');
          const before=await inspect();if(before.value.service||before.ownRules.length)throw new Error('已有本部署隧道或 DNS 规则；请先明确清理上次连接。');
          if(!Array.isArray(before.value.routes)||before.value.routes.some(route=>route!=='0.0.0.0/0'&&options.routePlan.routeCidrs.some(cidr=>containsCidr(cidr,route)||containsCidr(route,cidr))))throw new Error('已有本机路由与本部署重叠，未覆盖现有网络。');
          if(typeof wireguardCore?.renderWireGuardInterface!=='function')throw new Error('缺少已核对的 WireGuard 配置渲染器。');
          const config=wireguardCore.renderWireGuardInterface({privateKey:options.privateKey,addresses:[`${options.routePlan.leaseIp}/32`],suppressInterfaceDns:true,
            hdoDnsServers:[options.routePlan.dnsServer],hdoDnsDomains:options.dnsDomains,peers:[{publicKey:options.routePlan.domesticRelayPublicKey,endpoint:options.routePlan.domesticRelayEndpoint,allowedIps:options.routePlan.routeCidrs,persistentKeepalive:25}]});
          assertConfig(config,options,imported);await call('prepare-config-dir',input);await safeWrite(names.confFile,config,input);
          await safeWrite(join(names.root,'active.json'),JSON.stringify({schemaVersion:1,profileId:imported.profileId,configHash:hash(config),interfaceName:names.name}),input);
          installed=true;await run(executable,['/installtunnelservice',names.confFile]);
          await call('nrpt-apply',input);
          let after;for(let i=0;i<20;i++){after=await inspect();if(after.ready)break;await delay(250);}return {ok:after.ready};
        },
        async stopLauncherWireGuardPeer(){
          if(!locked)throw new Error('未持有客户端网络所有权。');const current=await inspect(true);
          // Never remove an existing service when this process did not attempt its install.
          if(!installed&&(current.value.service||current.ownRules.length))throw new Error('上次连接仍在运行，未自动接管。');
          if(installed){await checkFile(join(names.root,'active.json'),input);const active=JSON.parse(await readFile(join(names.root,'active.json'),'utf8'));await checkFile(names.confFile,input);
            if(active.profileId!==imported.profileId||hash(await readFile(names.confFile))!==active.configHash)throw new Error('隧道配置已变化，未执行清理。');
            if(current.value.service)await run(executable,['/uninstalltunnelservice',names.name]);if(current.ownRules.length)await call('nrpt-remove',input);}
          const after=await inspect(true);return {ok:!after.value.service&&after.ownRules.length===0};
        },
        async getLauncherWireGuardPeerStatus(){const value=await inspect();let peers=[];if(value.value.service?.state==='Running'){const text=await run(wg,['show',names.name,'latest-handshakes']);peers=text.trim().split(/\r?\n/).filter(Boolean).map(line=>{const [publicKey,seconds]=line.trim().split(/\s+/);return {publicKey,latestHandshakeSeconds:Number(seconds)>0?Math.max(0,Math.floor(Date.now()/1000)-Number(seconds)):null};});}return {active:value.value.service?.state==='Running',interfaceName:names.name,peers};},
        async getLauncherWireGuardNrptStatus(){const value=await inspect();return {ready:value.ownRules.length===2,profileId:imported.profileId};},
        validateLauncherWindowsNrptDesiredState(status,desired){return {ready:status.ready&&status.profileId===imported.profileId&&desired.dnsServer===imported.profile.dns.server&&JSON.stringify(desired.dnsDomains)===JSON.stringify(imported.profile.dns.matchDomains)};},
        probeLauncherWireGuardRoute:wireguard.probeLauncherWireGuardRoute
      };
      return {installation,context:{userDataDir:names.root,profileName:`${names.name}.conf`,installDir:'C:\\Program Files\\WireGuard',
        windowsNetworkService:{tunnel(){throw new Error('Native runner uses no legacy Windows helper');}},
        async acquireOwnership(){await call('prepare',input);const handle=await open(lockFile,'wx',0o600);try{await handle.writeFile(JSON.stringify({pid:process.pid,profileId:imported.profileId}));}finally{await handle.close();}await regular(lockFile);await call('secure-created',{...input,path:lockFile});await checkFile(lockFile,input);locked=true;return {async release(){if(locked){await checkFile(lockFile,input);await unlink(lockFile);locked=false;}}};}},engineOptions:{wireguard:facade},
        async recoverPrevious(){await checkFile(join(names.root,'active.json'),input);const active=JSON.parse(await readFile(join(names.root,'active.json'),'utf8'));await checkFile(names.confFile,input);
          if(active.schemaVersion!==1||active.profileId!==imported.profileId||active.interfaceName!==names.name||hash(await readFile(names.confFile))!==active.configHash)throw new Error('上次网络归属记录与配置不匹配，不能清理。');
          installed=true;return facade.stopLauncherWireGuardPeer();}};
    },
    async recover(imported){
      if(!(await this.status()).available)throw new Error(availability.reason);
      const names=windowsClientNames(imported),input={...names,...scope(imported)},lockFile=join(names.root,'active.lock');
      try{await lstat(names.root);}catch(error){if(error.code!=='ENOENT')throw error;const current=await call('inspect-absent',input);const checked=validateWindowsClientInspection(current,imported,names,{cleanupOnly:true});if(!current.service&&!checked.ownRules.length)return {cleaned:true,alreadyAbsent:true};throw new Error('系统存在同名网络资源但缺少归属目录，未清理。');}
      await checkFile(join(names.root,'owner.json'),input);
      const previous=JSON.parse(await readFile(join(names.root,'owner.json'),'utf8'));if(previous.profileId!==imported.profileId)throw new Error('目录不属于导入的部署资料。');
      try{await checkFile(join(names.root,'active.json'),input);}catch(error){if(error.code!=='ENOENT')throw error;const current=await call('inspect',input);const checked=validateWindowsClientInspection(current,imported,names,{cleanupOnly:true});if(!current.service&&!checked.ownRules.length)return {cleaned:true,alreadyAbsent:true};throw new Error('缺少已有网络的归属记录，不能清理。');}
      try{await checkFile(lockFile,input);const lock=JSON.parse(await readFile(lockFile,'utf8'));if(lock.profileId!==imported.profileId||!Number.isInteger(lock.pid)||lock.pid<=0)throw new Error('已有连接锁无法验证。');
        try{process.kill(lock.pid,0);throw new Error('另一个客户端进程仍可能持有隧道，请先从该进程断开。');}catch(error){if(error.code!=='ESRCH')throw error;}
        await unlink(lockFile);
      }catch(error){if(error.code!=='ENOENT')throw error;}
      const prepared=await this.prepare(imported),ownership=await prepared.context.acquireOwnership();
      try{const result=await prepared.recoverPrevious();if(!result.ok)throw new Error('尚未确认上次连接已清理。');return {cleaned:true};}finally{await ownership.release();}
    }
  };
}
