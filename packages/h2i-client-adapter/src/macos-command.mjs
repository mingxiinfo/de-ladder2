import { spawn } from 'node:child_process';
import { isIP } from 'node:net';
// No shell is selected by PATH. Privileged scripts contain no private keys.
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

// BSD flock belongs to the inherited open file description, not the short-lived
// Perl process. No modules, startup file, ambient Perl options or PATH lookup.
export const macPerlLockCommand="/usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C /usr/bin/perl -f -T -e 'exit(flock(STDIN, 6) ? 0 : 75)'";
export function macLockProbeScript(){return `set -eu
LOCK="$1"
exec 9<>"$LOCK"
${macPerlLockCommand} <&9
# Reopen independently after the lock-taking Perl has exited. Inheriting the
# parent's original descriptor here would test the same owner, not exclusion.
if (exec 9<>"$LOCK"; ${macPerlLockCommand} <&9); then exit 1; else [ "$?" = 75 ] || exit 1; fi
exec 9>&-
(exec 9<>"$LOCK"; ${macPerlLockCommand} <&9)
# The previous owner shell has exited; its lock must have been released too.
(exec 9<>"$LOCK"; ${macPerlLockCommand} <&9)
printf 'system-lock-ready\\n'
`;}

/** Generates only the fixed up/down protocol. No caller-supplied commands. */
export function macNetworkScript(action,{names,profileId,uid,tools,config,configFile,configHash,publicKey,peerKey,clientPid,generation}){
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
NATIVE=0
BIN="$ROOT/bin"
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
  # Apple's single-version Perl may have official hardlinks. This exception is
  # only for the fixed system binary, never for lock/config/tool resources.
  [ ! -L /usr/bin/perl ] && [ -f /usr/bin/perl ] && protected /usr/bin/perl && [ -x /usr/bin/perl ] || die
  if [ ! -e "$LOCK" ] && [ ! -L "$LOCK" ]; then (set -C; : > "$LOCK") 2>/dev/null || true; fi
  plain "$LOCK" && protected "$LOCK" || die
  # LOCK_EX | LOCK_NB = 6. Parent FD 9 retains the BSD kernel lock after Perl
  # exits. Never unlink this inode or explicitly unlock it from a child.
  exec 9<>"$LOCK"
  ${macPerlLockCommand} <&9 || die
}
release_lock(){
  exec 9>&-
}
select_driver(){
  if [ -e "$ROOT/driver" ] || [ -L "$ROOT/driver" ]; then
    plain "$ROOT/driver" && protected "$ROOT/driver" || die
    DRIVER=$(/bin/cat "$ROOT/driver")
    printf '%s' "$DRIVER" | /usr/bin/grep -Eq '^native-(v1|[a-f0-9]{16})$' || die
    NATIVE=1; BIN="$ROOT/$DRIVER"
  fi
}
check_tools(){
  required='wg wg-quick wireguard-go bash'
  if [ "$NATIVE" = 1 ]; then required='wg wireguard-go network-helper'; fi
  ancestors "$BIN"
  for tool in $required; do plain "$BIN/$tool" && protected "$BIN/$tool" && plain "$BIN/$tool.sha256" && protected "$BIN/$tool.sha256" && [ "$(digest "$BIN/$tool")" = "$(/bin/cat "$BIN/$tool.sha256")" ] || die; done
}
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
if [ ! -e "$ROOT/active" ]; then [ ! -L "$ROOT/active" ] && [ ! -e "$ROOT/$NAME.conf" ] && [ ! -L "$ROOT/$NAME.conf" ] && [ ! -e "$RESOLVER" ] && [ ! -L "$RESOLVER" ] && [ ! -e "/var/run/wireguard/$NAME.name" ] && [ ! -L "/var/run/wireguard/$NAME.name" ] || die; for statefile in native-process native-process.next native-interface native-interface.next native-routes native-wg.conf; do [ ! -e "$ROOT/$statefile" ] && [ ! -L "$ROOT/$statefile" ] || die; done; printf 'absent'; exit 0; fi
select_driver
check_tools
check_active; check_resolver
if [ "$NATIVE" = 1 ]; then
  . "$BIN/network-helper"
  native_down || die
  IFACE=''; STALE_NAME=0
else
  check_active; check_resolver; current_interface
  if [ -n "$IFACE" ]; then PATH="$ROOT/bin:$PATH" WG_QUICK_USERSPACE_IMPLEMENTATION="$ROOT/bin/wireguard-go" "$ROOT/bin/bash" "$ROOT/bin/wg-quick" down "$ROOT/$NAME.conf" 9>&- >/dev/null 2>&1 || die; fi
fi
if [ "$STALE_NAME" = 1 ]; then /bin/rm "/var/run/wireguard/$NAME.name"; fi
[ ! -e "/var/run/wireguard/$NAME.name" ] || die
check_resolver
if [ -e "$RESOLVER" ]; then /bin/rm "$RESOLVER"; fi
/bin/rm -f "$ROOT/active" "$ROOT/status" "$ROOT/$NAME.conf"
/usr/bin/dscacheutil -flushcache >/dev/null 2>&1 || true
printf 'cleaned'
`;
  if(!/^[a-f0-9]{64}$/.test(configHash??'')||!/^[a-f0-9-]{36}$/.test(generation??'')||![publicKey,peerKey].every(key=>/^[A-Za-z0-9+/]{43}=$/.test(key??''))||typeof config!=='string'||config.length>32768||typeof configFile!=='string'||!configFile.startsWith('/')||!configFile.endsWith(`/request-${generation}.conf`))throw new Error('Invalid macOS tunnel configuration');
  const native=!!tools?.['network-helper'],toolDirectory=native?`native-${String(tools['network-helper'].sha256).slice(0,16)}`:'bin',required=native?['wg','wireguard-go','network-helper']:['wg','wg-quick','wireguard-go','bash'];
  if(!tools||Object.keys(tools).length!==required.length||required.some(name=>!tools[name]))throw new Error('Missing macOS tools');
  const copies=Object.entries(tools).map(([name,tool])=>{
    if(!required.includes(name)||!/^[a-f0-9]{64}$/.test(tool.sha256)||typeof tool.path!=='string'||!tool.path.startsWith('/'))throw new Error('Invalid macOS tool');
    return `${assign('SOURCE',tool.path)}
plain "$SOURCE" && [ "$(digest "$SOURCE")" = '${tool.sha256}' ] || die
if [ ! -e "$ROOT/${toolDirectory}/${name}" ] && [ ! -L "$ROOT/${toolDirectory}/${name}" ]; then
  [ ! -e "$ROOT/${toolDirectory}/${name}.sha256" ] && [ ! -L "$ROOT/${toolDirectory}/${name}.sha256" ] || die
  /bin/cp -P "$SOURCE" "$ROOT/${toolDirectory}/${name}"
  # A source can change between validation and cp. Check the newly
  # copied inode before any metadata operation; the destination is root-only.
  plain "$ROOT/${toolDirectory}/${name}" && [ "$(digest "$ROOT/${toolDirectory}/${name}")" = '${tool.sha256}' ] || die
  /usr/sbin/chown -h root:wheel "$ROOT/${toolDirectory}/${name}"
  /bin/chmod 755 "$ROOT/${toolDirectory}/${name}"
  (set -C; printf '%s' '${tool.sha256}' > "$ROOT/${toolDirectory}/${name}.sha256")
fi
[ "$(digest "$ROOT/${toolDirectory}/${name}")" = '${tool.sha256}' ] || die`;
  }).join('\n');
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
[ ! -e "$ROOT/$NAME.conf" ] && [ ! -L "$ROOT/$NAME.conf" ] && [ ! -e "$RESOLVER" ] && [ ! -L "$RESOLVER" ] || die
for statefile in native-process native-process.next native-interface native-interface.next native-routes native-wg.conf; do [ ! -e "$ROOT/$statefile" ] && [ ! -L "$ROOT/$statefile" ] || die; done
${native?`# Only a fully inactive owned installation may select a new pinned helper.
select_driver
NATIVE=1; BIN="$ROOT/${toolDirectory}"
if [ ! -e "$BIN" ] && [ ! -L "$BIN" ]; then /bin/mkdir "$BIN"; fi
ancestors "$BIN"`:`[ ! -e "$ROOT/driver" ] && [ ! -L "$ROOT/driver" ] || die`}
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
${native?`if [ -e "$ROOT/driver.next" ] || [ -L "$ROOT/driver.next" ]; then plain "$ROOT/driver.next" && protected "$ROOT/driver.next" || die; /bin/rm "$ROOT/driver.next"; fi
(set -C; printf '%s' '${toolDirectory}' > "$ROOT/driver.next")
/bin/mv "$ROOT/driver.next" "$ROOT/driver"`:''}
[ ! -e "$ROOT/$NAME.conf" ] && [ ! -L "$ROOT/$NAME.conf" ] || die
for statusfile in "$ROOT/status" "$ROOT/status.next"; do if [ -e "$statusfile" ] || [ -L "$statusfile" ]; then plain "$statusfile" && protected "$statusfile" || die; /bin/rm "$statusfile"; fi; done
CONFIG_PENDING=0; NETWORK_STARTED=0
cleanup_before_network(){
  # Both paths were absent under our operation lock. Only this request can
  # create them; a failed handoff must not strand an unjournaled private file.
  if [ "$CONFIG_PENDING" = 1 ] && [ "$NETWORK_STARTED" = 0 ]; then /bin/rm -f "$ROOT/$NAME.conf" "$ROOT/active"; fi
  release_lock
}
trap cleanup_before_network EXIT
${assign('CONFIG_SOURCE',configFile)}
plain "$CONFIG_SOURCE" && [ "$(/usr/bin/stat -f %u "$CONFIG_SOURCE")" = '${uid}' ] && [ "$(/usr/bin/stat -f %Lp "$CONFIG_SOURCE")" = 600 ] && [ "$(/usr/bin/stat -f %z "$CONFIG_SOURCE")" -le 32768 ] && [ "$(digest "$CONFIG_SOURCE")" = '${configHash}' ] || die
acl=$(/bin/ls -lde "$CONFIG_SOURCE") || die
printf '%s\\n' "$acl" | /usr/bin/awk 'NR > 1 && /[[:space:]]allow[[:space:]]/ { bad=1 } END { exit bad }' || die
CONFIG_PENDING=1
/bin/cp -P "$CONFIG_SOURCE" "$ROOT/$NAME.conf"
plain "$ROOT/$NAME.conf" && [ "$(digest "$ROOT/$NAME.conf")" = '${configHash}' ] || die
/usr/sbin/chown -h root:wheel "$ROOT/$NAME.conf"
/bin/chmod 600 "$ROOT/$NAME.conf"
printf '%s\n%s\n%s\n%s\n' '${configHash}' '${publicKey}' '${peerKey}' '${generation}' > "$ROOT/active"
/bin/chmod 644 "$ROOT/active"
LOCAL_KEY='${publicKey}'; PEER_KEY='${peerKey}'
${native?`check_active
. "$BIN/network-helper"
NETWORK_STARTED=1
native_up || die
[ -n "$IFACE" ] || die`:`NETWORK_STARTED=1
PATH="$ROOT/bin:$PATH" WG_QUICK_USERSPACE_IMPLEMENTATION="$ROOT/bin/wireguard-go" "$ROOT/bin/bash" "$ROOT/bin/wg-quick" up "$ROOT/$NAME.conf" 9>&- >/dev/null 2>&1 || die
current_interface; [ -n "$IFACE" ] || die`}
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
    ${native?`native_process && native_interface && [ "$NATIVE_ALIVE" = 1 ] && [ "$public_key" = "$LOCAL_KEY" ] || break`:''}
    stamp=$(/bin/date +%s)
    handshake=$("$BIN/wg" show "$IFACE" latest-handshakes 2>/dev/null | /usr/bin/awk -v key="$PEER_KEY" '$1 == key && $2 ~ /^[0-9]+$/ {print $2}')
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
