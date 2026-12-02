import { spawn } from 'node:child_process';
import { isIP } from 'node:net';
// No shell is selected by PATH; secrets are delivered through stdin, never argv.
export async function macCommand(file,args,{input='',timeout=10000}={}){
  return new Promise((resolve,reject)=>{
    const child=spawn(file,args,{shell:false,stdio:['pipe','pipe','pipe'],env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'en_US.UTF-8'}});
    let output='',bytes=0,done=false;
    const finish=(error)=>{if(done)return;done=true;clearTimeout(timer);error?reject(error):resolve(output);};
    const timer=setTimeout(()=>{child.kill();finish(new Error('macOS 网络操作超时，请检查连接状态后重试。'));},timeout);
    child.stdout.on('data',data=>{bytes+=data.length;if(bytes>65536){child.kill();finish(new Error('macOS 网络命令返回超出限制。'));}else output+=data;});
    child.stderr.resume();child.stdin.on('error',()=>{});
    child.once('error',()=>finish(new Error('无法运行 macOS 网络工具。')));
    child.once('close',code=>finish(code===0?null:new Error('macOS 未授权或网络操作未完成。请核对工具、路由与已有 DNS 设置。')));
    child.stdin.end(input);
  });
}

export async function authorizeMacScript(script,{run=macCommand}={}){
  // AppleScript literals escape only a fixed generated script; all data in that
  // script is encoded as base64 and decoded into quoted shell variables.
  const literal=script.replaceAll('\\','\\\\').replaceAll('"','\\"').replaceAll('\r','\\r').replaceAll('\n','\\n');
  return run('/usr/bin/osascript',['-l','AppleScript'],{input:`do shell script "${literal}" with administrator privileges\n`,timeout:120000});
}

const encoded=value=>Buffer.from(String(value)).toString('base64');
const assign=(name,value)=>`${name}=$(printf '%s' '${encoded(value)}' | /usr/bin/base64 -D)`;

/** Generates only the fixed up/down protocol. No caller-supplied commands. */
export function macNetworkScript(action,{names,profileId,uid,tools,config,configHash,publicKey,peerKey,clientPid,generation}){
  if(!['up','down'].includes(action)||!/^[a-f0-9]{64}$/.test(profileId)||!Number.isInteger(uid)||uid<0||!Number.isInteger(clientPid)||clientPid<1)throw new Error('Invalid macOS network request');
  if(!/^qph-[a-f0-9]{10}$/.test(names.name)||names.root!==`/Library/Application Support/QPTunnelConnect/${names.name}`||!/^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]+$/.test(names.zone)||names.resolver!==`/private/etc/resolver/${names.zone}`)throw new Error('Invalid owned macOS paths');
  if(isIP(names.dnsServer)!==4||names.resolverBody!==`# QP Tunnel Connect ${profileId}\nnameserver ${names.dnsServer}\ntimeout 2`)throw new Error('Invalid owned macOS resolver');
  const data=[assign('ROOT',names.root),assign('NAME',names.name),assign('OWNER',`${profileId}:${uid}`),assign('ZONE',names.zone),assign('RESOLVER',names.resolver),assign('RESOLVER_BODY',names.resolverBody),assign('PROFILE',profileId)];
  const base=`set -eu
PATH=/usr/bin:/bin:/usr/sbin:/sbin
LC_ALL=C
export PATH LC_ALL
umask 077
${data.join('\n')}
die(){ exit 1; }
plain(){ [ ! -L "$1" ] && [ -f "$1" ] && [ "$(/usr/bin/stat -f %l "$1")" = 1 ]; }
protected(){
  [ ! -L "$1" ] && [ "$(/usr/bin/stat -f %u "$1")" = 0 ] && [ $(( 0$(/usr/bin/stat -f %Lp "$1") & 022 )) = 0 ] || return 1
  acl=$(/bin/ls -lde "$1") || return 1
  # POSIX bits alone omit macOS extended ACL grants. Conservatively reject all
  # allow entries, while retaining ordinary system 'everyone deny delete'.
  printf '%s\\n' "$acl" | /usr/bin/awk 'NR > 1 && /[[:space:]]allow[[:space:]]/ { bad=1 } END { exit bad }'
}
ancestors(){ p="$1"; while [ "$p" != / ]; do protected "$p" || die; p=$(/usr/bin/dirname "$p"); done; }
digest(){ /usr/bin/shasum -a 256 "$1" | /usr/bin/awk '{print $1}'; }
check_owner(){ plain "$ROOT/owner" && protected "$ROOT/owner" && [ "$(/bin/cat "$ROOT/owner")" = "$OWNER" ] || die; }
acquire_lock(){
  LOCK="$ROOT/operation.lock"
  plain /usr/bin/lockf && protected /usr/bin/lockf && [ -x /usr/bin/lockf ] || die
  if [ ! -e "$LOCK" ] && [ ! -L "$LOCK" ]; then (set -C; : > "$LOCK") 2>/dev/null || true; fi
  plain "$LOCK" && protected "$LOCK" || die
  # Apple's FD mode holds flock on the shell's open description. The inode is
  # never unlinked; kernel release on exit/crash avoids stale-lock reclamation.
  exec 9>"$LOCK"
  /usr/bin/lockf -s -t 0 9 || die
}
release_lock(){
  exec 9>&-
}
check_tools(){ for tool in wg wg-quick wireguard-go bash; do plain "$ROOT/bin/$tool" && protected "$ROOT/bin/$tool" && plain "$ROOT/bin/$tool.sha256" && protected "$ROOT/bin/$tool.sha256" && [ "$(digest "$ROOT/bin/$tool")" = "$(/bin/cat "$ROOT/bin/$tool.sha256")" ] || die; done; }
check_active(){
  plain "$ROOT/active" && protected "$ROOT/active" || die
  ACTIVE_HASH=$(/usr/bin/sed -n '1p' "$ROOT/active"); LOCAL_KEY=$(/usr/bin/sed -n '2p' "$ROOT/active"); PEER_KEY=$(/usr/bin/sed -n '3p' "$ROOT/active"); RECORDED_IFACE=$(/usr/bin/sed -n '5p' "$ROOT/active")
  plain "$ROOT/$NAME.conf" && protected "$ROOT/$NAME.conf" && [ "$(digest "$ROOT/$NAME.conf")" = "$ACTIVE_HASH" ] || die
}
current_interface(){
  IFACE=''; STALE_NAME=0
  if [ -e "/var/run/wireguard/$NAME.name" ] || [ -L "/var/run/wireguard/$NAME.name" ]; then
    plain "/var/run/wireguard/$NAME.name" && protected "/var/run/wireguard/$NAME.name" || die
    IFACE=$(/bin/cat "/var/run/wireguard/$NAME.name")
    printf '%s' "$IFACE" | /usr/bin/grep -Eq '^utun[0-9]+$' || die
    [ -z "\${RECORDED_IFACE:-}" ] || [ "$IFACE" = "$RECORDED_IFACE" ] || die
    if [ ! -e "/var/run/wireguard/$IFACE.sock" ] && [ ! -L "/var/run/wireguard/$IFACE.sock" ] && ! /sbin/ifconfig "$IFACE" >/dev/null 2>&1; then
      [ -n "\${RECORDED_IFACE:-}" ] || die
      STALE_NAME=1; IFACE=''
    else [ "$("$ROOT/bin/wg" show "$IFACE" public-key)" = "$LOCAL_KEY" ] || die; fi
  fi
}
check_resolver(){
  if [ -e "$RESOLVER" ] || [ -L "$RESOLVER" ]; then
    plain "$RESOLVER" && protected "$RESOLVER" && [ "$(/bin/cat "$RESOLVER")" = "$RESOLVER_BODY" ] || die
  fi
}
`;
  if(action==='down')return base+`
if [ ! -e "$ROOT" ] && [ ! -L "$ROOT" ]; then
  [ ! -e "$RESOLVER" ] && [ ! -L "$RESOLVER" ] && [ ! -e "/var/run/wireguard/$NAME.name" ] && [ ! -L "/var/run/wireguard/$NAME.name" ] || die
  printf 'absent'; exit 0
fi
ancestors "$ROOT"; check_owner
acquire_lock
trap release_lock EXIT
if [ ! -e "$ROOT/active" ]; then [ ! -L "$ROOT/active" ] && [ ! -e "$ROOT/$NAME.conf" ] && [ ! -L "$ROOT/$NAME.conf" ] && [ ! -e "$RESOLVER" ] && [ ! -L "$RESOLVER" ] && [ ! -e "/var/run/wireguard/$NAME.name" ] && [ ! -L "/var/run/wireguard/$NAME.name" ] || die; printf 'absent'; exit 0; fi
check_tools
check_active; check_resolver; current_interface
if [ -n "$IFACE" ]; then PATH="$ROOT/bin:$PATH" WG_QUICK_USERSPACE_IMPLEMENTATION="$ROOT/bin/wireguard-go" "$ROOT/bin/bash" "$ROOT/bin/wg-quick" down "$ROOT/$NAME.conf" 9>&- >/dev/null 2>&1 || die; fi
if [ "$STALE_NAME" = 1 ]; then /bin/rm "/var/run/wireguard/$NAME.name"; fi
[ ! -e "/var/run/wireguard/$NAME.name" ] || die
check_resolver
if [ -e "$RESOLVER" ]; then /bin/rm "$RESOLVER"; fi
/bin/rm -f "$ROOT/active" "$ROOT/status" "$ROOT/$NAME.conf"
/usr/bin/dscacheutil -flushcache >/dev/null 2>&1 || true
printf 'cleaned'
`;
  if(!/^[a-f0-9]{64}$/.test(configHash??'')||!/^[a-f0-9-]{36}$/.test(generation??'')||![publicKey,peerKey].every(key=>/^[A-Za-z0-9+/]{43}=$/.test(key??''))||typeof config!=='string'||config.length>32768)throw new Error('Invalid macOS tunnel configuration');
  const copies=Object.entries(tools).map(([name,tool])=>{
    if(!['wg','wg-quick','wireguard-go','bash'].includes(name)||!/^[a-f0-9]{64}$/.test(tool.sha256)||typeof tool.path!=='string'||!tool.path.startsWith('/'))throw new Error('Invalid macOS tool');
    return `${assign('SOURCE',tool.path)}
plain "$SOURCE" && [ "$(digest "$SOURCE")" = '${tool.sha256}' ] || die
if [ ! -e "$ROOT/bin/${name}" ] && [ ! -L "$ROOT/bin/${name}" ]; then
  [ ! -e "$ROOT/bin/${name}.sha256" ] && [ ! -L "$ROOT/bin/${name}.sha256" ] || die
  /bin/cp -P "$SOURCE" "$ROOT/bin/${name}"
  # The Homebrew source can change between validation and cp. Check the newly
  # copied inode before any metadata operation; the destination is root-only.
  plain "$ROOT/bin/${name}" && [ "$(digest "$ROOT/bin/${name}")" = '${tool.sha256}' ] || die
  /usr/sbin/chown -h root:wheel "$ROOT/bin/${name}"
  /bin/chmod 755 "$ROOT/bin/${name}"
  (set -C; printf '%s' '${tool.sha256}' > "$ROOT/bin/${name}.sha256")
fi
[ "$(digest "$ROOT/bin/${name}")" = '${tool.sha256}' ] || die`;
  }).join('\n');
  if(Object.keys(tools).length!==4)throw new Error('Missing macOS tools');
  return base+`
ancestors '/Library/Application Support'
if [ ! -e '/Library/Application Support/QPTunnelConnect' ]; then /bin/mkdir '/Library/Application Support/QPTunnelConnect'; /bin/chmod 755 '/Library/Application Support/QPTunnelConnect'; fi
ancestors '/Library/Application Support/QPTunnelConnect'
if [ ! -e "$ROOT" ] && [ ! -L "$ROOT" ]; then /bin/mkdir "$ROOT"; /bin/chmod 755 "$ROOT"; printf '%s' "$OWNER" > "$ROOT/owner"; /bin/chmod 644 "$ROOT/owner"; /bin/mkdir "$ROOT/bin"; fi
ancestors "$ROOT"; check_owner
[ -d "$ROOT/bin" ]; ancestors "$ROOT/bin"
acquire_lock
trap release_lock EXIT
[ ! -e "$ROOT/active" ] && [ ! -L "$ROOT/active" ] && [ ! -e "/var/run/wireguard/$NAME.name" ] && [ ! -L "/var/run/wireguard/$NAME.name" ] || die
if [ ! -e /private/etc/resolver ]; then /bin/mkdir /private/etc/resolver; /bin/chmod 755 /private/etc/resolver; fi
ancestors /private/etc/resolver
for existing in /private/etc/resolver/*; do
  [ -e "$existing" ] || [ -L "$existing" ] || continue
  other=$(/usr/bin/basename "$existing")
  case "$other" in "$ZONE"|*."$ZONE") die;; esac
  case "$ZONE" in *."$other") die;; esac
done
${copies}
check_tools
[ ! -e "$ROOT/$NAME.conf" ] && [ ! -L "$ROOT/$NAME.conf" ] || die
for statusfile in "$ROOT/status" "$ROOT/status.next"; do if [ -e "$statusfile" ] || [ -L "$statusfile" ]; then plain "$statusfile" && protected "$statusfile" || die; /bin/rm "$statusfile"; fi; done
printf '%s' '${encoded(config)}' | /usr/bin/base64 -D > "$ROOT/$NAME.conf"
[ "$(digest "$ROOT/$NAME.conf")" = '${configHash}' ] || die
printf '%s\n%s\n%s\n%s\n' '${configHash}' '${publicKey}' '${peerKey}' '${generation}' > "$ROOT/active"
/bin/chmod 644 "$ROOT/active"
LOCAL_KEY='${publicKey}'; PEER_KEY='${peerKey}'
PATH="$ROOT/bin:$PATH" WG_QUICK_USERSPACE_IMPLEMENTATION="$ROOT/bin/wireguard-go" "$ROOT/bin/bash" "$ROOT/bin/wg-quick" up "$ROOT/$NAME.conf" 9>&- >/dev/null 2>&1 || die
current_interface; [ -n "$IFACE" ] || die
printf '%s\n' "$IFACE" >> "$ROOT/active"
[ ! -e "$RESOLVER" ] && [ ! -L "$RESOLVER" ] || die
(set -C; printf '%s\n' "$RESOLVER_BODY" > "$RESOLVER")
/bin/chmod 644 "$RESOLVER"
/usr/bin/dscacheutil -flushcache >/dev/null 2>&1 || true
# Fixed observer exposes only the peer key, handshake timestamp and interface.
# It has no command inbox, credentials, generic executor or startup registration.
(
  exec 9>&-
  while [ -f "$ROOT/active" ] && [ "$(/usr/bin/sed -n '4p' "$ROOT/active")" = '${generation}' ] && /bin/kill -0 ${clientPid} 2>/dev/null; do
    stamp=$(/bin/date +%s)
    handshake=$("$ROOT/bin/wg" show "$IFACE" latest-handshakes 2>/dev/null | /usr/bin/awk -v key="$PEER_KEY" '$1 == key && $2 ~ /^[0-9]+$/ {print $2}')
    case "$handshake" in ''|*[!0-9]*) handshake=0;; esac
    [ -f "$ROOT/active" ] && [ "$(/usr/bin/sed -n '4p' "$ROOT/active")" = '${generation}' ] || break
    (umask 022; printf '%s\n%s\n%s\n%s\n%s\n%s\n' "$PROFILE" "$IFACE" "$PEER_KEY" "$handshake" "$stamp" '${generation}' > "$ROOT/status.next")
    /bin/mv "$ROOT/status.next" "$ROOT/status"
    /bin/sleep 2
  done
) </dev/null >/dev/null 2>&1 &
printf 'applied'
`;
}
