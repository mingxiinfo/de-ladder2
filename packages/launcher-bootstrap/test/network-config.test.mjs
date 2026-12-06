import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { renderNetworkConfig, dnsPortForwardingPolicy, NETWORK_PROVENANCE } from '../src/network-config.mjs';

const sample = JSON.parse(await readFile(new URL('../examples/windows-internal.example.json', import.meta.url), 'utf8'));
const profile = () => structuredClone(sample);
function pair(byte) {
  const raw = Buffer.alloc(32, byte);
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), raw]), format: 'der', type: 'pkcs8' });
  return { privateKey: raw.toString('base64'), publicKey: Buffer.from(createPublicKey(privateKey).export({ format: 'jwk' }).x, 'base64url').toString('base64') };
}
function options() {
  return { keys: { domestic: pair(1), internal: pair(2) }, tls: { certificateFile: '/opt/launcher/tls/server.crt', privateKeyFile: '/opt/launcher/tls/server.key' },
    upstreams: { identityProtocol: 'https', trustedCertificateFile: '/opt/launcher/tls/ca.crt', serverName: `launcher.${profile().access.dns.zone}` } };
}

test('Windows site peer is portable, split tunnel, and keeps Internal private key off Domestic', () => {
  const p = profile(), o = options(), before = JSON.stringify({ p, o });
  const result = renderNetworkConfig(p, o);
  assert.equal(result.status, 'ready');
  assert.equal(result.capabilities.installationExecuted, false);
  assert.equal(JSON.stringify({ p, o }), before);
  assert.match(result.internal.wireguard, /Address = 10\.203\.0\.2\/32/);
  assert.match(result.internal.wireguard, /AllowedIPs = 10\.203\.0\.1\/32, 10\.204\.0\.0\/24/);
  assert.match(result.internal.wireguard, /Endpoint = 203\.0\.113\.10:51828\nPersistentKeepalive = 25/);
  assert.doesNotMatch(result.internal.wireguard, /PostUp|PostDown|Table|DNS|0\.0\.0\.0\/0/);
  assert.match(result.domestic.wireguard, /AllowedIPs = 10\.203\.0\.2\/32/);
  assert.doesNotMatch(result.domestic.wireguard, new RegExp(o.keys.internal.privateKey.replace(/[+]/g, '\\+')));
  assert.ok(result.artifacts.filter(a => a.path.endsWith('.conf') && a.path.includes('wireguard')).every(a => a.sensitive && a.mode === '0600'));
  assert.match(result.artifacts.find(a => a.target === 'internal').path, /^[A-Z]:\\/);
  assert.equal(result.h2i.fullTunnel, false);
  assert.equal(result.capabilities.peerEnrollment, 'required');
  assert.deepEqual(result.h2i.clientAllowedIps, ['10.203.0.2/32']);
});

test('H2I users are separate /32 peers with bounded, unique addresses and keys', () => {
  const o = options();
  o.h2iPeers = [{ id: 'home-1', publicKey: pair(3).publicKey, address: '10.204.0.3' }];
  const result = renderNetworkConfig(profile(), o);
  assert.match(result.domestic.wireguard, /# H2I home-1\n\[Peer\]\nPublicKey = .+\nAllowedIPs = 10\.204\.0\.3\/32/);
  assert.equal(result.capabilities.peerEnrollment, 'configured');
  assert.equal(result.h2i.peerCount, 1);
  for (const address of ['10.203.0.3', '10.204.0.0', '10.204.0.255', '10.204.0.3/32', '10.204.0.3\nPostUp = bad']) {
    assert.throws(() => renderNetworkConfig(profile(), { ...o, h2iPeers: [{ ...o.h2iPeers[0], address }] }), { code: 'INVALID_PEERS' });
  }
  for (const second of [o.h2iPeers[0], { id: 'home-2', address: '10.204.0.4', publicKey: pair(3).publicKey }, { id: 'home-2', address: '10.204.0.3', publicKey: pair(4).publicKey }]) {
    assert.throws(() => renderNetworkConfig(profile(), { ...o, h2iPeers: [...o.h2iPeers, second] }), { code: 'INVALID_PEERS' });
  }
  assert.throws(() => renderNetworkConfig(profile(), { ...o, h2iPeers: [{ id: 'home-2', address: '10.204.0.4', publicKey: o.keys.internal.publicKey }] }), { code: 'INVALID_PEERS' });
});

test('Domestic base relay denies clients until the services controller installs exact ports', () => {
  const result = renderNetworkConfig(profile(), options()), script = result.domestic.firewallApplyScript;
  const iface = result.interfaces.domestic;
  assert.ok(!script.includes(`-i ${iface} -o ${iface} -s 10.204.0.0/24 -d 10.203.0.2/32 -j ACCEPT`));
  assert.ok(!script.includes(`-i ${iface} -o ${iface} -s 10.203.0.2/32 -d 10.204.0.0/24 -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT`));
  assert.ok(script.includes(`-i ${iface} -j DROP`));
  assert.ok(script.includes(`-o ${iface} -j DROP`));
  assert.match(script, /sysctl -w net\.ipv4\.ip_forward=1/);
  assert.doesNotMatch(script, /MASQUERADE|SNAT|-P FORWARD|-F FORWARD|-F INPUT|iptables -F/);
  assert.match(script, /foreign or changed chain/);
  assert.match(script, /iptables -w 5/);
  assert.doesNotMatch(result.domestic.firewallRemoveScript, /ip_forward=0|-F FORWARD|-F INPUT/);
  for (const line of result.domestic.firewallRemoveScript.split('\n').filter(line => line.includes(' -F '))) assert.match(line, /-F QPL[a-f0-9]+DFW|-F QPL[a-f0-9]+DIN/);
  const changed = profile(); changed.network.endpoint.port += 1;
  assert.notEqual(renderNetworkConfig(changed, options()).domestic.firewallApplyScript, script);
  assert.deepEqual(renderNetworkConfig(profile(), options()), result);
});

test('OpenVPN owns the site addresses while H2I WireGuard relays only authorized client peers', () => {
  const p = profile(); p.network.site = { driver: 'openvpn', port: 1194, transport: 'tcp' };
  const o = options(); o.h2iPeers = [{ id: 'home', publicKey: pair(3).publicKey, address: '10.204.0.3' }];
  const result = renderNetworkConfig(p, o), { domestic: wg, site } = result.interfaces;
  assert.match(site, /^qpo-[a-f0-9]{10}$/);
  assert.doesNotMatch(result.domestic.wireguard, /Address =|Internal service peer|10\.203\.0\.2/);
  assert.match(result.domestic.wireguard, /ListenPort = 51828/);
  assert.match(result.domestic.wireguard, /# H2I home\n\[Peer\]/);
  assert.equal(result.artifacts.some(file => file.target === 'internal' && file.path.includes('wireguard')), false);
  const firewall = result.domestic.firewallApplyScript;
  assert.ok(!firewall.includes(`-i ${wg} -o ${site} -s 10.204.0.0/24 -d 10.203.0.2/32 -j ACCEPT`));
  assert.ok(!firewall.includes(`-i ${site} -o ${wg} -s 10.203.0.2/32 -d 10.204.0.0/24 -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT`));
  assert.ok(firewall.includes(`-i ${site} -j DROP`));
  assert.ok(firewall.includes(`-o ${site} -j DROP`));
  assert.match(firewall, /-p tcp --dport 1194 -j ACCEPT/);
  assert.match(firewall, /-p udp --dport 51828 -j ACCEPT/);
  assert.match(result.domestic.nginx, /proxy_pass https:\/\/10\.203\.0\.2:18443;/);
  assert.doesNotMatch(firewall, /MASQUERADE|SNAT|-F FORWARD/);
});

test('DNS port forwarding preserves the client address and original Internal:53 contract for both site protocols', () => {
  for (const protocol of ['wireguard', 'openvpn']) {
    const p = profile(); p.internal.ports.dns = 15353;
    if (protocol === 'openvpn') p.network.site = { driver: 'openvpn', port: 1194, transport: 'udp' };
    const result = renderNetworkConfig(p, options()), forward = result.domestic.dnsForwarding;
    const apply = result.domestic.firewallApplyScript, remove = result.domestic.firewallRemoveScript;
    assert.deepEqual(forward, dnsPortForwardingPolicy(p, result.interfaces.domestic));
    assert.equal(result.h2i.dnsServer, '10.203.0.2');
    assert.deepEqual(result.h2i.clientAllowedIps, ['10.203.0.2/32']);
    assert.equal(forward.publicPort, 53); assert.equal(forward.listenerPort, 15353);
    for (const transport of ['tcp', 'udp']) {
      const rule = `-s 10.204.0.0/24 -d 10.203.0.2/32 -i ${result.interfaces.domestic} -p ${transport} -m ${transport} --dport 53 -j DNAT --to-destination 10.203.0.2:15353`;
      assert.ok(apply.includes(`-A ${forward.chain} ${rule}`));
      assert.ok(apply.includes(`-C ${forward.chain} ${rule}`));
    }
    assert.match(apply, new RegExp(`-t nat -I PREROUTING 1 -m comment --comment '${forward.comment}' -j ${forward.chain}`));
    assert.ok(remove.includes(`-t nat -D PREROUTING -m comment --comment '${forward.comment}' -j ${forward.chain}`));
    assert.ok(remove.includes(`-t nat -F ${forward.chain}`));
    assert.match(remove, /changed DNS forwarding chain/);
    assert.doesNotMatch(apply + remove, /SNAT|MASQUERADE|-F PREROUTING|-P PREROUTING|-t nat -A OUTPUT/);
    const site = result.interfaces.site ?? result.interfaces.domestic;
    assert.ok(!apply.includes(`-i ${result.interfaces.domestic} -o ${site} -s 10.204.0.0/24 -d 10.203.0.2/32 -j ACCEPT`));
    assert.ok(apply.includes(`-i ${result.interfaces.domestic} -j DROP`));
    assert.ok(result.internal.requiredIngress.every(rule => rule.ports.includes(15353)));
    const changed = structuredClone(p); changed.internal.ports.dns = 15354;
    assert.notEqual(dnsPortForwardingPolicy(changed, result.interfaces.domestic).comment, forward.comment);
  }
  assert.equal(dnsPortForwardingPolicy(profile(), 'qpl-test'), null);
  assert.doesNotMatch(renderNetworkConfig(profile(), options()).domestic.firewallApplyScript, /DNAT|PREROUTING/);
});

test('actual DNS firewall shell is idempotent, removes only its rules, and refuses altered chains before mutation', () => {
  const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
  // All privileged commands are shell functions. No OS firewall or sysctl is called.
  const fixture = String.raw`
set -eu
declare -A entries
entries[filter:INPUT]='-j FOREIGN_INPUT'
entries[filter:FORWARD]='-j FOREIGN_FORWARD'
entries[nat:PREROUTING]='-j FOREIGN_NAT'
writes=0
id() { printf '0\n'; }
sysctl() { :; }
iptables() {
  [ "$1 $2 $3" = '-w 5 -t' ] || return 90
  local table="$4" operation="$5" chain="$6" key="$4:$6" row found output
  shift 6
  case "$operation" in
    -S)
      [[ -v 'entries[$key]' ]] || return 1
      printf '%s\n' "-N $chain"
      while IFS= read -r row; do [ -z "$row" ] || printf '%s\n' "-A $chain $row"; done <<< "@{entries[$key]}"
      ;;
    -C)
      [[ -v 'entries[$key]' ]] || return 1
      while IFS= read -r row; do [ "$row" != "$*" ] || return 0; done <<< "@{entries[$key]}"
      return 1
      ;;
    -N) [[ ! -v 'entries[$key]' ]] || return 1; entries[$key]=''; writes=$((writes+1));;
    -A) entries[$key]+="$*"$'\n'; writes=$((writes+1));;
    -I) [ "$1" = 1 ] || return 91; shift; entries[$key]="$*"$'\n'"@{entries[$key]}"; writes=$((writes+1));;
    -D)
      found=0; output=''
      while IFS= read -r row; do
        if [ "$found" = 0 ] && [ "$row" = "$*" ]; then found=1
        elif [ -n "$row" ]; then output+="$row"$'\n'; fi
      done <<< "@{entries[$key]}"
      [ "$found" = 1 ] || return 1
      entries[$key]="$output"; writes=$((writes+1));;
    -F) entries[$key]=''; writes=$((writes+1));;
    -X) unset 'entries[$key]'; writes=$((writes+1));;
    *) return 92;;
  esac
}
`.replaceAll('@{', '${');
  for (const protocol of ['wireguard', 'openvpn']) {
    const p = profile(); p.internal.ports.dns = 15353;
    if (protocol === 'openvpn') p.network.site = { driver: 'openvpn', port: 1194, transport: 'udp' };
    const { domestic } = renderNetworkConfig(p, options()), dns = domestic.dnsForwarding;
    const functions = `apply_rules() {\n${domestic.firewallApplyScript}\n}\nremove_rules() {\n${domestic.firewallRemoveScript}\n}\n`;
    const normal = fixture + functions + String.raw`
apply_rules
first=$writes
apply_rules
[ "$writes" = "$first" ]
remove_rules
first=$writes
remove_rules
[ "$writes" = "$first" ]
[ "@{#entries[@]}" = 3 ]
[ "$(printf '%s' "@{entries[filter:INPUT]}")" = '-j FOREIGN_INPUT' ]
[ "$(printf '%s' "@{entries[filter:FORWARD]}")" = '-j FOREIGN_FORWARD' ]
[ "$(printf '%s' "@{entries[nat:PREROUTING]}")" = '-j FOREIGN_NAT' ]
printf 'idempotent and isolated\n'
`.replaceAll('@{', '${');
    const successful = spawnSync(bash, ['-s'], { input: normal, encoding: 'utf8', shell: false, windowsHide: true });
    assert.equal(successful.status, 0, `${protocol}: ${successful.stderr}`);
    assert.match(successful.stdout, /idempotent and isolated/);
    for (const action of ['apply_rules', 'remove_rules']) {
      // Retain the ownership marker, but corrupt the DNS targets. A marker alone
      // must not let either operation replace or delete this changed policy.
      const altered = fixture + functions + `apply_rules\nentries[nat:${dns.chain}]=\"\${entries[nat:${dns.chain}]//:15353/:15354}\"\nwrites=0\ntrap 'printf \"mutations=%s\\n\" \"$writes\"' EXIT\n${action}\n`;
      const refused = spawnSync(bash, ['-s'], { input: altered, encoding: 'utf8', shell: false, windowsHide: true });
      assert.equal(refused.status, 1, `${protocol} ${action}: ${refused.stderr}`);
      assert.match(refused.stderr, /changed DNS forwarding rule/);
      assert.match(refused.stdout, /mutations=0/);
    }
  }
});

test('Nginx sends only allowlisted paths to verified HTTPS Identity, strips privileged headers, and preserves SDK Authorization', () => {
  const p = profile(); p.access.publicBaseUrl = 'https://edge.example.test:8443'; p.access.issuer = `${p.access.publicBaseUrl}/identity`;
  const o = options();
  const nginx = renderNetworkConfig(p, o).domestic.nginx;
  assert.match(nginx, /listen 8443 ssl;/);
  assert.match(nginx, /proxy_set_header Host "edge\.example\.test:8443";/);
  assert.match(nginx, /proxy_ssl_verify on;/);
  assert.ok(nginx.includes(`proxy_ssl_name "launcher.${p.access.dns.zone}";`));
  assert.match(nginx, /proxy_ssl_trusted_certificate "\/opt\/launcher\/tls\/ca\.crt";/);
  assert.match(nginx, /proxy_set_header X-Forwarded-For \$remote_addr;/);
  for (const header of ['X-MX-Ops-Token', 'X-MX-Identity-Gateway', 'X-MX-Client-IP', 'Forwarded']) assert.ok(nginx.includes(`proxy_set_header ${header} "";`));
  assert.match(nginx, /proxy_set_header Authorization \$http_authorization;/);
  assert.match(nginx, /location \/ \{ return 404; \}/);
  assert.match(nginx, /location = \/ \{ return 302 \/admin\/; \}/);
  assert.doesNotMatch(nginx, /http:\/\/|:18090|proxy_pass.*\$|location \^~ \/internal\/|\$proxy_add_x_forwarded_for/);
  assert.match(nginx, /location = \/bootstrap-healthz \{\n        if \(\$request_method != GET\) \{ return 405; \}\n        proxy_pass https:\/\/10\.203\.0\.2:18443\/healthz;/);
  assert.match(nginx, /location = \/internal\/v1\/sdk\/oauth\/token \{\n        if \(\$request_method != POST\)/);
  for (const prefix of ['= /admin', '^~ /admin/', '^~ /auth/admin/', '^~ /admin-api/', '^~ /identity/']) assert.ok(nginx.includes(`location ${prefix} {`));
});

test('IP and DNS public origins use the deployment DNS SAN without changing IP routing or exposing catch-all upstreams', () => {
  for (const origin of ['https://203.0.113.10', 'https://edge.example.test:8443']) {
    const p = profile(); p.access.publicBaseUrl = origin; p.access.issuer = `${origin}/identity`;
    const nginx = renderNetworkConfig(p, options()).domestic.nginx;
    const names = [...nginx.matchAll(/proxy_ssl_name "([^"]+)";/g)].map(match => match[1]);
    assert.ok(names.length > 0); assert.deepEqual([...new Set(names)], [`launcher.${p.access.dns.zone}`]);
    assert.ok(nginx.includes(`proxy_set_header Host "${new URL(origin).host}";`));
    assert.ok(nginx.includes(`proxy_pass https://${p.network.internalAddress}:${p.internal.ports.identity};`));
    const root = nginx.match(/location = \/ \{([^}]+)\}/)?.[1];
    assert.equal(root?.trim(), 'return 302 /admin/;');
    assert.match(nginx, /location \/ \{ return 404; \}/);
    assert.doesNotMatch(nginx, /proxy_ssl_verify off;|proxy_pass https:\/\/launcher\./);
  }
  for (const serverName of ['203.0.113.10', profile().network.internalAddress, 'other.example.test']) {
    const o = options(); o.upstreams.serverName = serverName;
    assert.throws(() => renderNetworkConfig(profile(), o), { code: 'INVALID_UPSTREAM' });
  }
});

test('Windows/macOS LAN is explicitly blocked; Linux LAN requires route mode and scopes optional NAT', () => {
  for (const os of ['windows', 'macos']) {
    const p = profile(); p.network.lanCidrs = ['192.168.70.0/24']; p.internal.os = os;
    if (os === 'macos') p.internal.dataDir = '/var/lib/launcher';
    const result = renderNetworkConfig(p, options());
    assert.equal(result.status, 'blocked'); assert.equal(result.reason, 'lan-forwarding-unimplemented'); assert.deepEqual(result.artifacts, []);
  }
  const p = profile(); p.internal.os = 'linux'; p.internal.dataDir = '/var/lib/launcher'; p.network.lanCidrs = ['192.168.70.0/24'];
  assert.equal(renderNetworkConfig(p, options()).reason, 'lan-mode-required');
  const o = options(); o.lan = { mode: 'masquerade', interface: 'eth0' };
  const result = renderNetworkConfig(p, o);
  assert.match(result.domestic.wireguard, /AllowedIPs = 10\.203\.0\.2\/32, 192\.168\.70\.0\/24/);
  assert.match(result.internal.firewallApplyScript, /-s 10\.204\.0\.0\/24 -d 192\.168\.70\.0\/24 -o eth0 -j MASQUERADE/);
  assert.doesNotMatch(result.domestic.firewallApplyScript, /MASQUERADE/);
  o.lan.mode = 'routed';
  const routed = renderNetworkConfig(p, o);
  assert.doesNotMatch(routed.internal.firewallApplyScript, /MASQUERADE/);
  assert.ok(routed.requirements.some(message => message.includes('LAN gateways must route')));
});

test('renderer rejects profile overlap and config/shell injection before emitting any material', () => {
  for (const edit of [
    p => { p.network.clientSubnet = p.network.subnet; }, p => { p.network.lanCidrs = ['10.204.0.0/16']; },
    p => { p.network.endpoint.host = 'edge; touch x'; }, p => { p.network.internalAddress = '10.203.0.2\nPostUp=bad'; },
  ]) { const p = profile(); edit(p); assert.throws(() => renderNetworkConfig(p, options()), { code: 'INVALID_PROFILE' }); }
  for (const edit of [
    o => { o.tls.certificateFile = '/opt/a;include /tmp/x'; }, o => { o.tls.privateKeyFile = '/opt/$x'; },
    o => { o.tls.certificateFile = '/opt/../secret'; }, o => { o.upstreams.trustedCertificateFile = '/opt/a\nreturn 200'; },
    o => { o.upstreams.serverName = 'edge"; #'; }, o => { o.upstreams.identityProtocol = 'http'; },
    o => { o.interfaces = { domestic: 'wg0;id' }; }, o => { o.keys.internal.privateKey += '\nPostUp = x'; },
    o => { o.keys.internal.publicKey = pair(3).publicKey; },
  ]) { const o = options(); edit(o); assert.throws(() => renderNetworkConfig(profile(), o)); }
  const p = profile(); p.network.clientSubnet = '10.204.0.0/32';
  assert.throws(() => renderNetworkConfig(p, options()), { code: 'INVALID_NETWORK' });
});

test('IPv6 public WG endpoint renders bracketed endpoint while private peer routing remains IPv4', () => {
  const p = profile(); p.network.endpoint.host = '2001:db8::1';
  assert.match(renderNetworkConfig(p, options()).internal.wireguard, /Endpoint = \[2001:db8::1\]:51828/);
});

test('reuse provenance identifies the source and documents the additional H2I relay boundary', () => {
  assert.ok(NETWORK_PROVENANCE.some(item => item.source.includes('edge.ts:1720')));
  assert.ok(NETWORK_PROVENANCE.some(item => item.policy.includes('backhaul-only')));
  assert.ok(NETWORK_PROVENANCE.some(item => item.policy.includes('Windows')));
  assert.ok(NETWORK_PROVENANCE.some(item => item.source.includes('admin.controller.ts')));
});
