# QP Tunnel's restricted macOS userspace adapter, sourced only after its hash and
# root-owned copy have been verified by macNetworkScript. Requires POSIX sh only.
# No wg-quick, Bash extensions, hooks, default routes or global DNS operations.

native_config() {
  /usr/bin/awk '
    function cidr(value, lease, parts, n, i) {
      n=split(value,parts,/[.\/]/); if(n!=5) return 0;
      for(i=1;i<=5;i++) if(parts[i]!~/^[0-9]+$/) return 0;
      for(i=1;i<=4;i++) if(parts[i]>255) return 0;
      return parts[5]>=1 && parts[5]<=32 && (!lease || parts[5]==32);
    }
    /^$/ { next }
    /^\[Interface\]$/ { if(++interfaces!=1 || peers) exit 1; section=1; next }
    /^\[Peer\]$/ { if(section!=1 || ++peers!=1) exit 1; section=2; next }
    /^PrivateKey = [A-Za-z0-9+\/]+=$/ { if(section!=1 || ++privateKeys!=1 || length($3)!=44) exit 1; next }
    /^Address = / { if(section!=1 || ++addresses!=1 || NF!=3 || !cidr($3,1)) exit 1; next }
    /^PublicKey = [A-Za-z0-9+\/]+=$/ { if(section!=2 || ++publicKeys!=1 || length($3)!=44) exit 1; next }
    /^Endpoint = [a-z0-9.-]+:[0-9]+$/ { if(section!=2 || ++endpoints!=1) exit 1; split($3,endpoint,":"); if(endpoint[2]<1 || endpoint[2]>65535) exit 1; next }
    /^AllowedIPs = / { if(section!=2 || ++allowed!=1) exit 1; count=split(substr($0,14),routes,", "); if(count<1 || count>128) exit 1; for(i=1;i<=count;i++) if(!cidr(routes[i],0)) exit 1; next }
    /^PersistentKeepalive = 25$/ { if(section!=2 || ++keepalive!=1) exit 1; next }
    { exit 1 }
    END { if(interfaces!=1 || peers!=1 || privateKeys!=1 || addresses!=1 || publicKeys!=1 || endpoints!=1 || allowed!=1 || keepalive!=1) exit 1 }
  ' "$ROOT/$NAME.conf" || return 1
  LEASE=$(/usr/bin/sed -n 's/^Address = //p' "$ROOT/$NAME.conf")
  ROUTES=$(/usr/bin/sed -n 's/^AllowedIPs = //p' "$ROOT/$NAME.conf" | /usr/bin/tr ',' ' ')
}

native_process() {
  NATIVE_PID=''; NATIVE_ALIVE=0
  if [ -e "$ROOT/native-process" ] || [ -L "$ROOT/native-process" ]; then
    plain "$ROOT/native-process" && protected "$ROOT/native-process" || return 1
    NATIVE_PID=$(/usr/bin/sed -n '1p' "$ROOT/native-process")
    NATIVE_START=$(/usr/bin/sed -n '2p' "$ROOT/native-process")
    [ "$(/usr/bin/sed -n '3p' "$ROOT/native-process")" = "$ACTIVE_HASH" ] && [ "$(/usr/bin/sed -n '4p' "$ROOT/native-process")" = "$(/usr/bin/sed -n '4p' "$ROOT/active")" ] || return 1
    case "$NATIVE_PID" in ''|*[!0-9]*) return 1;; esac
    [ "$NATIVE_PID" -gt 1 ] && [ -n "$NATIVE_START" ] || return 1
    if /bin/kill -0 "$NATIVE_PID" 2>/dev/null; then
      [ "$(/bin/ps -p "$NATIVE_PID" -o uid= | /usr/bin/tr -d ' ')" = 0 ] || return 1
      [ "$(/bin/ps -p "$NATIVE_PID" -o lstart=)" = "$NATIVE_START" ] || return 1
      [ "$(/bin/ps -ww -p "$NATIVE_PID" -o args=)" = "$BIN/wireguard-go utun" ] || return 1
      NATIVE_ALIVE=1
    fi
  fi
}

native_interface() {
  IFACE=''; NATIVE_SOCKET=''; NATIVE_SOCKET_ID=''; public_key=''
  if [ -e "$ROOT/native-interface" ] || [ -L "$ROOT/native-interface" ]; then
    plain "$ROOT/native-interface" && protected "$ROOT/native-interface" || return 1
    IFACE=$(/usr/bin/sed -n '1p' "$ROOT/native-interface")
    NATIVE_SOCKET_ID=$(/usr/bin/sed -n '2p' "$ROOT/native-interface")
    printf '%s' "$IFACE" | /usr/bin/grep -Eq '^utun[0-9]+$' || return 1
    printf '%s' "$NATIVE_SOCKET_ID" | /usr/bin/grep -Eq '^[0-9]+:[0-9]+$' || return 1
    [ "$(/usr/bin/sed -n '3p' "$ROOT/native-interface")" = "$ACTIVE_HASH" ] && [ "$(/usr/bin/sed -n '4p' "$ROOT/native-interface")" = "$(/usr/bin/sed -n '4p' "$ROOT/active")" ] || return 1
    [ -z "$RECORDED_IFACE" ] || [ "$RECORDED_IFACE" = "$IFACE" ] || return 1
    NATIVE_SOCKET="/var/run/wireguard/$IFACE.sock"
    if [ -e "$NATIVE_SOCKET" ] || [ -L "$NATIVE_SOCKET" ]; then
      [ ! -L "$NATIVE_SOCKET" ] && [ -S "$NATIVE_SOCKET" ] && protected "$NATIVE_SOCKET" && [ "$(/usr/bin/stat -f '%d:%i' "$NATIVE_SOCKET")" = "$NATIVE_SOCKET_ID" ] || return 1
      public_key=$("$BIN/wg" show "$IFACE" public-key) || return 1
      [ "$public_key" = "$LOCAL_KEY" ] || [ "$public_key" = '(none)' ] || return 1
    elif /sbin/ifconfig "$IFACE" >/dev/null 2>&1; then
      # The interface number may have been reused by another VPN.
      return 1
    fi
  fi
  if [ -e "/var/run/wireguard/$NAME.name" ] || [ -L "/var/run/wireguard/$NAME.name" ]; then
    plain "/var/run/wireguard/$NAME.name" && protected "/var/run/wireguard/$NAME.name" && [ -n "$IFACE" ] && [ "$(/bin/cat "/var/run/wireguard/$NAME.name")" = "$IFACE" ] || return 1
  fi
}

native_up() {
  native_config || return 1
  for statefile in native-process native-process.next native-interface native-interface.next native-routes native-wg.conf; do [ ! -e "$ROOT/$statefile" ] && [ ! -L "$ROOT/$statefile" ] || return 1; done
  if [ ! -e /private/var/run/wireguard ] && [ ! -L /private/var/run/wireguard ]; then /bin/mkdir /private/var/run/wireguard || return 1; fi
  ancestors /private/var/run/wireguard
  (set -C; : > "$ROOT/native-routes") || return 1
  # The fixed child records its own identity before exec. A failed journal write
  # cannot leave an unrecorded wireguard-go process or utun interface running.
  WG_PROCESS_FOREGROUND=1 WG_TUN_NAME_FILE="/var/run/wireguard/$NAME.name" /bin/sh -c '
    set -eu
    start=$(/bin/ps -p "$$" -o lstart=)
    [ -n "$start" ]
    (set -C; printf "%s\n%s\n%s\n%s\n" "$$" "$start" "$3" "$4" > "$1/native-process.next")
    /bin/mv "$1/native-process.next" "$1/native-process"
    exec "$2/wireguard-go" utun
  ' qp-native-launch "$ROOT" "$BIN" "$ACTIVE_HASH" "$(/usr/bin/sed -n '4p' "$ROOT/active")" 9>&- </dev/null >/dev/null 2>&1 &
  NATIVE_PID=$!
  attempt=0
  while [ "$attempt" -lt 40 ]; do
    /bin/kill -0 "$NATIVE_PID" 2>/dev/null || return 1
    if [ -e "/var/run/wireguard/$NAME.name" ] || [ -L "/var/run/wireguard/$NAME.name" ]; then
      plain "/var/run/wireguard/$NAME.name" && protected "/var/run/wireguard/$NAME.name" || return 1
      IFACE=$(/bin/cat "/var/run/wireguard/$NAME.name")
      printf '%s' "$IFACE" | /usr/bin/grep -Eq '^utun[0-9]+$' || return 1
      # wireguard-go publishes the name before UAPIOpen creates its socket.
      if [ -e "/var/run/wireguard/$IFACE.sock" ] || [ -L "/var/run/wireguard/$IFACE.sock" ]; then break; fi
    fi
    /bin/sleep 0.2; attempt=$((attempt+1))
  done
  plain "/var/run/wireguard/$NAME.name" && protected "/var/run/wireguard/$NAME.name" || return 1
  IFACE=$(/bin/cat "/var/run/wireguard/$NAME.name")
  printf '%s' "$IFACE" | /usr/bin/grep -Eq '^utun[0-9]+$' || return 1
  NATIVE_SOCKET="/var/run/wireguard/$IFACE.sock"
  [ ! -L "$NATIVE_SOCKET" ] && [ -S "$NATIVE_SOCKET" ] && protected "$NATIVE_SOCKET" || return 1
  NATIVE_SOCKET_ID=$(/usr/bin/stat -f '%d:%i' "$NATIVE_SOCKET") || return 1
  (set -C; printf '%s\n%s\n%s\n%s\n' "$IFACE" "$NATIVE_SOCKET_ID" "$ACTIVE_HASH" "$(/usr/bin/sed -n '4p' "$ROOT/active")" > "$ROOT/native-interface.next") && /bin/mv "$ROOT/native-interface.next" "$ROOT/native-interface" || return 1
  /usr/bin/sed '/^Address = /d' "$ROOT/$NAME.conf" > "$ROOT/native-wg.conf" || return 1
  "$BIN/wg" setconf "$IFACE" "$ROOT/native-wg.conf" || return 1
  native_process && native_interface || return 1
  /sbin/ifconfig "$IFACE" inet "$LEASE" "${LEASE%/*}" alias || return 1
  /sbin/ifconfig "$IFACE" mtu 1420 up || return 1
  for route in $ROUTES; do
    /sbin/route -q -n add -inet "$route" -interface "$IFACE" >/dev/null || return 1
    # Darwin route may print a write error but exit zero: verify the kernel view.
    /sbin/route -n get -inet "$route" 2>/dev/null | /usr/bin/grep -Eq "^[[:space:]]*interface: $IFACE[[:space:]]*$" || return 1
    printf '%s\n' "$route" >> "$ROOT/native-routes" || return 1
  done
  [ "$("$BIN/wg" show "$IFACE" public-key)" = "$LOCAL_KEY" ] && [ "$NATIVE_ALIVE" = 1 ] || return 1
}

native_down() {
  native_config && native_process || return 1
  RECORDED_NATIVE=1
  if [ ! -e "$ROOT/native-interface" ] && [ ! -L "$ROOT/native-interface" ]; then
    # Startup may stop before the interface journal is committed. Only an owned
    # foreground process can be terminated here; never guess a socket to unlink.
    RECORDED_NATIVE=0; IFACE=''; NATIVE_SOCKET=''
    [ ! -e "$ROOT/native-wg.conf" ] && [ ! -L "$ROOT/native-wg.conf" ] || return 1
    if [ -e "$ROOT/native-routes" ] || [ -L "$ROOT/native-routes" ]; then plain "$ROOT/native-routes" && protected "$ROOT/native-routes" && [ ! -s "$ROOT/native-routes" ] || return 1; fi
    if [ -e "/var/run/wireguard/$NAME.name" ] || [ -L "/var/run/wireguard/$NAME.name" ]; then
      [ -n "$NATIVE_PID" ] && plain "/var/run/wireguard/$NAME.name" && protected "/var/run/wireguard/$NAME.name" || return 1
      IFACE=$(/bin/cat "/var/run/wireguard/$NAME.name")
      printf '%s' "$IFACE" | /usr/bin/grep -Eq '^utun[0-9]+$' || return 1
    fi
  else native_interface || return 1; fi
  if [ -e "$ROOT/native-routes" ] || [ -L "$ROOT/native-routes" ]; then
    plain "$ROOT/native-routes" && protected "$ROOT/native-routes" || return 1
    while IFS= read -r route; do
      case " $ROUTES " in *" $route "*) ;; *) return 1;; esac
      [ -n "$route" ] || return 1
      if [ -n "$IFACE" ] && /sbin/route -n get -inet "$route" 2>/dev/null | /usr/bin/grep -Eq "^[[:space:]]*interface: $IFACE[[:space:]]*$"; then
        /sbin/route -q -n delete -inet "$route" -interface "$IFACE" >/dev/null || return 1
      fi
    done < "$ROOT/native-routes"
  fi
  # Delete only the socket whose inode was recorded for this generation.
  native_process || return 1
  if [ "$RECORDED_NATIVE" = 1 ]; then native_interface || return 1; fi
  if [ -n "$NATIVE_SOCKET" ] && [ -e "$NATIVE_SOCKET" ]; then /bin/rm "$NATIVE_SOCKET" || return 1; fi
  # Unlinking the UAPI socket may already have stopped wireguard-go.
  native_process || return 1
  if [ "$NATIVE_ALIVE" = 1 ]; then
    if ! /bin/kill -TERM "$NATIVE_PID"; then native_process && [ "$NATIVE_ALIVE" = 0 ] || return 1; fi
  fi
  attempt=0
  while [ "$attempt" -lt 40 ]; do
    process_live=0; interface_live=0
    if [ -n "$NATIVE_PID" ] && /bin/kill -0 "$NATIVE_PID" 2>/dev/null; then process_live=1; fi
    if [ -n "$IFACE" ] && /sbin/ifconfig "$IFACE" >/dev/null 2>&1; then interface_live=1; fi
    [ "$process_live" = 0 ] && [ "$interface_live" = 0 ] && break
    /bin/sleep 0.2; attempt=$((attempt+1))
  done
  [ "$process_live" = 0 ] && [ "$interface_live" = 0 ] || return 1
  if [ -e "/var/run/wireguard/$NAME.name" ]; then /bin/rm "/var/run/wireguard/$NAME.name" || return 1; fi
  for statefile in native-process native-process.next native-interface native-interface.next native-routes native-wg.conf; do
    if [ -e "$ROOT/$statefile" ] || [ -L "$ROOT/$statefile" ]; then plain "$ROOT/$statefile" && protected "$ROOT/$statefile" || return 1; /bin/rm "$ROOT/$statefile" || return 1; fi
  done
}
