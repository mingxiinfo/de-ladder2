import { createHash,randomUUID } from 'node:crypto';
import { readFile,writeFile,lstat,realpath,mkdir,open,unlink,readdir } from 'node:fs/promises';
import { posix,join } from 'node:path';
import { homedir } from 'node:os';
import { containsCidr } from './profile.mjs';
import { authorizeMacScript,macNetworkScript,macCommand } from './macos-command.mjs';
const hash=value=>createHash('sha256').update(value).digest('hex');
const key=value=>typeof value==='string'&&/^[A-Za-z0-9+/]{43}=$/.test(value);
export function assertMacAclListing(value){if(String(value).split(/\r?\n/).slice(1).some(line=>/\sallow\s/.test(line)))throw new Error('macOS 路径包含额外 ACL 授权，未使用此目录。');}
async function checkAcl(file){assertMacAclListing(await macCommand('/bin/ls',['-lde',file]));}

export function macClientNames(imported){
  const name=`qph-${hash(imported.profile.deploymentId).slice(0,10)}`,zone=imported.profile.dns.matchDomains[0];
  return {name,zone,dnsServer:imported.profile.dns.server,root:`/Library/Application Support/QPTunnelConnect/${name}`,resolver:`/private/etc/resolver/${zone}`,
    resolverBody:`# QP Tunnel Connect ${imported.profileId}\nnameserver ${imported.profile.dns.server}\ntimeout 2`};
}
async function regular(file,{owner,privateFile=false,max=65536}={}){
  const stat=await lstat(file);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>max||(owner!==undefined&&stat.uid!==owner)||(stat.mode&(privateFile?0o077:0o022)))throw new Error('macOS 文件归属、权限或大小不符。');
  await checkAcl(file);
  return stat;
}
async function directory(path,owner,{privateDirectory=false}={}){
  const stat=await lstat(path);
  if(!stat.isDirectory()||stat.isSymbolicLink()||stat.uid!==owner||(stat.mode&(privateDirectory?0o077:0o022)))throw new Error('macOS 目录权限或归属不符。');
  await checkAcl(path);
}
async function protectedPath(path){for(let current=path;current!=='/';current=posix.dirname(current))await directory(current,0);}
export async function discoverMacTools({read=readFile,stat=lstat,canonical=realpath}={}){
  const tools={};
  for(const name of ['wg','wg-quick','wireguard-go','bash']){
    let found;
    for(const prefix of ['/opt/homebrew','/usr/local']){
      try{const file=await canonical(`${prefix}/bin/${name}`),info=await stat(file);
        if(!file.startsWith(`${prefix}/Cellar/`)||!info.isFile()||info.isSymbolicLink()||info.nlink!==1||(info.mode&0o022)||!(info.mode&0o111)||info.size>64*1024*1024)continue;
        found={path:file,sha256:hash(await read(file))};break;
      }catch(error){if(!['ENOENT','ENOTDIR'].includes(error.code))throw error;}
    }
    if(!found)throw new Error('请安装 Homebrew 的 wireguard-tools、wireguard-go 和 bash。');
    tools[name]=found;
  }
  return tools;
}
async function macSystemTools(){await regular('/usr/bin/lockf',{owner:0,max:1024*1024});const info=await lstat('/usr/bin/lockf');if(!(info.mode&0o111))throw new Error('System lockf unavailable');}
export function parseMacRoutes(text){
  const routes=[];
  for(const line of text.split(/\r?\n/)){
    const value=line.trim().split(/\s+/)[0];if(value==='default'||!/^\d+(?:\.\d+){0,3}(?:\/\d+)?$/.test(value))continue;
    const [address,prefix]=value.split('/'),parts=address.split('.');if(parts.some(part=>Number(part)>255))throw new Error('无法解析 macOS 路由。');
    const bits=prefix===undefined?parts.length*8:Number(prefix);if(bits<0||bits>32)throw new Error('无法解析 macOS 路由。');
    routes.push(`${[...parts,...Array(4-parts.length).fill('0')].join('.')}/${bits}`);
  }
  return routes;
}
export function validateMacRoutes(routes,desired){
  if(routes.some(route=>route!=='0.0.0.0/0'&&desired.some(cidr=>containsCidr(cidr,route)||containsCidr(route,cidr))))throw new Error('已有本机路由与部署网段重叠，未覆盖现有网络。');
}
export function parseMacStatus(text,{profileId,generation,peerKey,now=Date.now()}={}){
  const [owner,interfaceName,publicKey,handshake,stamp,recordGeneration,...rest]=String(text).trim().split('\n');
  if(rest.length||owner!==profileId||recordGeneration!==generation||publicKey!==peerKey||!/^utun\d+$/.test(interfaceName??'')||!/^\d+$/.test(handshake??'')||!/^\d+$/.test(stamp??'')||now/1000-Number(stamp)>8||Number(stamp)>now/1000+2)return {active:false,interfaceName:null,peers:[]};
  return {active:true,interfaceName,peers:[{publicKey,latestHandshakeSeconds:Number(handshake)>0&&Number(handshake)<=now/1000?Math.floor(now/1000-Number(handshake)):null}]};
}
export function renderMacConfig(options,imported){
  const plan=options.routePlan;
  if(!key(options.privateKey)||!key(plan.domesticRelayPublicKey)||plan.dnsServer!==imported.profile.dns.server||!containsCidr(imported.profile.network.clientSubnet,`${plan.leaseIp}/32`))throw new Error('WireGuard 租约或密钥无效。');
  const expected=`${imported.profile.config.domesticRelayHost}:${imported.profile.config.domesticRelayPort}`;
  const allowed=[imported.profile.network.subnet,imported.profile.network.clientSubnet,...imported.profile.network.lanCidrs];
  if(plan.domesticRelayEndpoint!==expected||!Array.isArray(plan.routeCidrs)||!plan.routeCidrs.length||plan.routeCidrs.some(cidr=>!allowed.some(scope=>containsCidr(scope,cidr))))throw new Error('WireGuard 端点或路由不符合连接资料。');
  // Fixed grammar: never permit DNS, hooks, SaveConfig, default routes or commands.
  return `[Interface]\nPrivateKey = ${options.privateKey}\nAddress = ${plan.leaseIp}/32\n\n[Peer]\nPublicKey = ${plan.domesticRelayPublicKey}\nEndpoint = ${expected}\nAllowedIPs = ${plan.routeCidrs.join(', ')}\nPersistentKeepalive = 25\n`;
}
async function inspectMac(imported,names){
  const routes=parseMacRoutes(await macCommand('/usr/sbin/netstat',['-rn','-f','inet']));
  try{await protectedPath('/private/etc/resolver');for(const name of await readdir('/private/etc/resolver')){if(name===names.zone||name.endsWith(`.${names.zone}`)||names.zone.endsWith(`.${name}`))throw new Error('已有程序管理此 DNS 范围，未接管。');}}catch(error){if(error.code!=='ENOENT')throw error;}
  return routes;
}

/** macOS host: explicit system authorization; ordinary polling reads a root-owned snapshot. */
export function createMacNetworkHost({core,platform=process.platform,uid=process.getuid?.(),userDataDir=join(homedir(),'Library','Application Support','QPJoy Connect','native-network'),
  tools=discoverMacTools,systemTools=macSystemTools,authorize=authorizeMacScript,inspect=inspectMac,run=macCommand,now=Date.now}={}){
  let active=false;
  const payload=(imported,names)=>({names,profileId:imported.profileId,uid,clientPid:process.pid});
  async function identity(imported){
    // The Electron userData parent is user-owned; do not change permissions of existing directories.
    const parent=posix.dirname(userDataDir);await directory(parent,uid);
    try{await mkdir(userDataDir,{mode:0o700});}catch(error){if(error.code!=='EEXIST')throw error;}
    await directory(userDataDir,uid,{privateDirectory:true});
    const root=join(userDataDir,macClientNames(imported).name);
    try{await mkdir(root,{mode:0o700});}catch(error){if(error.code!=='EEXIST')throw error;}
    await directory(root,uid,{privateDirectory:true});
    const file=join(root,'installation.json');let value;
    try{await regular(file,{owner:uid,privateFile:true});value=JSON.parse(await readFile(file,'utf8'));}
    catch(error){if(error.code!=='ENOENT')throw error;value={schemaVersion:1,profileId:imported.profileId,installId:randomUUID(),deviceId:randomUUID(),keyPair:core.createLauncherWireGuardKeyPair(),platform:'darwin',deviceLabel:'QP Tunnel Connect macOS'};await writeFile(file,JSON.stringify(value),{flag:'wx',mode:0o600});}
    if(value.schemaVersion!==1||value.profileId!==imported.profileId||!value.installId||!value.deviceId||!key(value.keyPair?.privateKey)||core.wireGuardPublicKeyFromPrivateKey(value.keyPair.privateKey)!==value.keyPair.publicKey)throw new Error('本机客户端身份与连接资料不符。');
    return {value,root};
  }
  return {
    async status(){if(platform!=='darwin')return {available:false,reason:'macOS 网络执行器仅可在 Mac 上使用。'};try{await systemTools();}catch{return {available:false,reason:'此 macOS 缺少可验证的系统 /usr/bin/lockf，暂不支持联网；请使用提供该系统工具的 macOS 版本。'};}try{await tools();return {available:true,reason:'连接与断开时需要 macOS 系统授权。'};}catch{return {available:false,reason:'请先执行 brew install wireguard-tools wireguard-go bash，再重新打开客户端。'};}},
    async prepare(imported){
      if(platform!=='darwin'||!Number.isInteger(uid))throw new Error('当前环境不是 macOS。');
      await systemTools();
      if(active)throw new Error('已有客户端连接持有网络。');
      const selected=await tools(),names=macClientNames(imported),saved=await identity(imported);
      let locked=false,attempted=false,generation,lockHandle;
      const lockFile=join(saved.root,'active.lock');
      const facade={
        async connectLauncherWireGuardPeer(options){
          if(!locked)throw new Error('未持有客户端网络所有权。');
          const routes=await inspect(imported,names);validateMacRoutes(routes,options.routePlan.routeCidrs);
          if(core.wireGuardPublicKeyFromPrivateKey(options.privateKey)!==saved.value.keyPair.publicKey)throw new Error('会话密钥与本机安装身份不符。');
          const config=renderMacConfig(options,imported);generation=randomUUID();attempted=true;
          const reply=await authorize(macNetworkScript('up',{...payload(imported,names),tools:selected,config,configHash:hash(config),publicKey:saved.value.keyPair.publicKey,peerKey:options.routePlan.domesticRelayPublicKey,generation}));
          return {ok:reply.trim()==='applied'};
        },
        async stopLauncherWireGuardPeer(){
          if(!locked)throw new Error('未持有客户端网络所有权。');
          if(!attempted)return {ok:true};
          const reply=await authorize(macNetworkScript('down',payload(imported,names)));return {ok:['cleaned','absent'].includes(reply.trim())};
        },
        async getLauncherWireGuardPeerStatus(options){
          try{await protectedPath(names.root);await regular(`${names.root}/status`,{owner:0});return parseMacStatus(await readFile(`${names.root}/status`,'utf8'),{profileId:imported.profileId,generation,peerKey:options.routePlan.domesticRelayPublicKey,now:now()});}catch{return {active:false,interfaceName:null,peers:[]};}
        },
        async getLauncherWireGuardSplitDnsStatus(){
          try{await protectedPath('/private/etc/resolver');await regular(names.resolver,{owner:0});return {ready:(await readFile(names.resolver,'utf8')).trimEnd()===names.resolverBody};}catch{return {ready:false};}
        },
        async probeLauncherWireGuardRoute({targetIp,expectedInterfaceName,expectedInterfaceAddresses}){
          if(targetIp!==imported.profile.dns.server||!/^utun\d+$/.test(expectedInterfaceName??''))return {ok:false};
          try{const route=await run('/sbin/route',['-n','get',targetIp]),addresses=await run('/sbin/ifconfig',[expectedInterfaceName]);
            return {ok:new RegExp(`^\\s*interface: ${expectedInterfaceName}\\s*$`,'m').test(route)&&expectedInterfaceAddresses.every(address=>addresses.split('\n').some(line=>line.trim().split(/\s+/).slice(0,2).join(' ')==='inet '+address))};}catch{return {ok:false};}
        }
      };
      return {installation:saved.value,engineOptions:{wireguard:facade,platform:'darwin'},context:{userDataDir:saved.root,profileName:`${names.name}.conf`,async acquireOwnership(){
        lockHandle=await open(lockFile,'wx',0o600);await lockHandle.writeFile(JSON.stringify({pid:process.pid,profileId:imported.profileId}));await lockHandle.close();locked=true;active=true;
        return {async release(){if(locked){await regular(lockFile,{owner:uid,privateFile:true});const lock=JSON.parse(await readFile(lockFile,'utf8'));if(lock.pid!==process.pid||lock.profileId!==imported.profileId)throw new Error('客户端连接锁已变化。');await unlink(lockFile);locked=false;active=false;}}};
      }}};
    },
    async recover(imported){
      if(platform!=='darwin'||active)throw new Error('请先断开当前客户端连接。');
      await systemTools();
      const names=macClientNames(imported),file=join(userDataDir,names.name,'active.lock');
      let lock;
      try{await directory(userDataDir,uid,{privateDirectory:true});await directory(join(userDataDir,names.name),uid,{privateDirectory:true});await regular(file,{owner:uid,privateFile:true});lock=JSON.parse(await readFile(file,'utf8'));
        if(lock.profileId!==imported.profileId||!Number.isInteger(lock.pid)||lock.pid<1)throw new Error('上次连接锁无法核对。');
        try{process.kill(lock.pid,0);throw new Error('原客户端进程仍在运行，请从原窗口断开。');}catch(error){if(error.code!=='ESRCH')throw error;}
      }catch(error){if(error.code!=='ENOENT')throw error;}
      const reply=await authorize(macNetworkScript('down',payload(imported,names)));
      if(!['cleaned','absent'].includes(reply.trim()))throw new Error('未确认网络清理完成。');
      if(lock)await unlink(file);return {cleaned:true,alreadyAbsent:reply.trim()==='absent'};
    }
  };
}
