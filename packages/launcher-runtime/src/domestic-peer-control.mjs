import { createHash } from 'node:crypto';
import { validateProfile } from '../../launcher-bootstrap/src/profile.mjs';
import { dnsPortForwardingPolicy } from '../../launcher-bootstrap/src/network-config.mjs';

/** Fixed Python programs and policy files. No caller-supplied code or paths. */
export function renderDomesticPeerControl(profile, { root, iface, internalPublicKey, domesticPublicKey, domesticPrivateKey, controlPublicKey }) {
  const checked = validateProfile(profile);
  if (!checked.valid) throw new Error('Invalid peer controller profile.');
  profile = checked.profile;
  for (const value of [internalPublicKey, domesticPublicKey, domesticPrivateKey]) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(value) || Buffer.from(value, 'base64').toString('base64') !== value || Buffer.from(value, 'base64').every(byte => byte === 0)) throw new Error('Invalid peer controller WireGuard key.');
  }
  const suffix = createHash('sha256').update(profile.deploymentId).digest('hex').slice(0, 10);
  if (root !== `/opt/qpjoy-launcher/${suffix}` || !/^[a-zA-Z][a-zA-Z0-9_-]{0,14}$/.test(iface)) throw new Error('Invalid owned peer controller path.');
  const publicKey = validateControlPublicKey(controlPublicKey);
  const user = profile.domestic.ssh.user;
  const command = `${user === 'root' ? '' : '/usr/bin/sudo -n -- '}/usr/bin/python3 -I -B ${root}/current/peer-sync.py`;
  const unit = `qpjoy-${suffix}-peers.service`;
  const liveSet = `qpl${suffix}h2i`, stagingSet = `qpl${suffix}stage`;
  const setOwner = `QPJOY_PEER_SET_V1:${profile.deploymentId}:${liveSet}:${stagingSet}`;
  const policy = { schemaVersion: 1, deploymentId: profile.deploymentId,
    profileHash: createHash('sha256').update(JSON.stringify(profile)).digest('hex'), root, interface: iface,
    clientSubnet: profile.network.clientSubnet, internalPublicKey, domesticPublicKey, sshUser: user,
    authorizedLine: `restrict,command="${command}" ${publicKey} qpjoy-peer-${suffix}`,
    authorizedMarker: `qpjoy-peer-${suffix}`, publicKey, watchdogUnit: unit, liveSet, stagingSet, setOwner };
  const gate = peerGateScripts(profile, { root, iface, suffix, liveSet, stagingSet, setOwner });
  Object.assign(policy, { gateChain: gate.chain, gateComment: gate.comment, forwardChain: `QPL${suffix}DFW` });
  const dnsForwarding = dnsPortForwardingPolicy(profile, iface);
  if (dnsForwarding) policy.dnsForwarding = dnsForwarding;
  const base = `[Interface]\nPrivateKey = ${domesticPrivateKey}\nListenPort = ${profile.network.endpoint.port}\n`
    + (profile.network.site?.driver === 'openvpn' ? '' : `\n[Peer]\nPublicKey = ${internalPublicKey}\nAllowedIPs = ${profile.network.internalAddress}/32\n`);
  const service = `[Unit]\nDescription=QPJoy ${suffix} fail-closed peer lease watchdog\nRequires=wg-quick@${iface}.service\nAfter=wg-quick@${iface}.service\n[Service]\nType=simple\nUser=root\nExecStart=/usr/bin/python3 -I -B ${root}/current/peer-sync.py --watchdog\nRestart=always\nRestartSec=1\nNoNewPrivileges=true\nProtectSystem=strict\nProtectHome=true\nPrivateTmp=true\nReadWritePaths=${root} /etc/wireguard/qpjoy-${suffix}\nRestrictAddressFamilies=AF_UNIX AF_NETLINK\nCapabilityBoundingSet=CAP_NET_ADMIN\n[Install]\nWantedBy=multi-user.target\n`;
  return { unit, gate: { chain: gate.chain, comment: gate.comment }, fingerprint: `SHA256:${createHash('sha256').update(Buffer.from(publicKey.split(' ')[1], 'base64')).digest('base64').replace(/=+$/, '')}`,
    files: [
      { name: 'peer-policy.json', content: JSON.stringify(policy, null, 2) + '\n' },
      { name: 'peer-base.conf', content: base },
      { name: 'peer-sync.py', content: PEER_SYNC_PROGRAM },
      { name: 'peer-authorize.py', content: PEER_AUTHORIZE_PROGRAM },
      { name: 'peer-watchdog.service', content: service },
      { name: 'peer-sudoers.conf', content: user === 'root' ? '# Root control key needs no sudo rule.\n' : `${user} ALL=(root) NOPASSWD: /usr/bin/python3 -I -B ${root}/current/peer-sync.py\n` },
      { name: 'peer-gate-apply.sh', content: gate.apply },
      { name: 'peer-gate-close.sh', content: gate.close },
      { name: 'peer-gate-remove.sh', content: gate.remove },
    ].map(file => ({ ...file, mode: '0600' })) };
}

function peerGateScripts(profile, { root, iface, suffix, liveSet, stagingSet, setOwner }) {
  const chain = `QPL${suffix}DG`, clientSubnet = profile.network.clientSubnet;
  const tag = createHash('sha256').update(JSON.stringify({ iface, clientSubnet, liveSet })).digest('hex').slice(0, 12);
  const comment = `qpjoy:${profile.deploymentId}:peer-gate:${tag}`;
  const preamble = `#!/bin/sh\nset -eu\nPATH=/usr/sbin:/usr/bin:/sbin:/bin\nLC_ALL=C\nexport PATH LC_ALL\n[ "$(id -u)" = 0 ] || exit 1\nroot='${root}'\nipt() { iptables -w 5 "$@"; }\nowned() { [ -f "$root/peer-set-owner" ] && [ ! -L "$root/peer-set-owner" ] && [ "$(stat -c %u:%h "$root/peer-set-owner")" = '0:1' ] && [ "$(cat "$root/peer-set-owner")" = '${setOwner}' ]; }\n`;
  const exists = `ipset list '${liveSet}' >/dev/null 2>&1 || ipset list '${stagingSet}' >/dev/null 2>&1`;
  const requireOwner = `if ${exists}; then owned || exit 1; fi\nif [ -e "$root/peer-set-owner" ] || [ -L "$root/peer-set-owner" ]; then owned || exit 1; fi\n`;
  const close = `${preamble}${requireOwner}for name in '${liveSet}' '${stagingSet}'; do if ipset list "$name" >/dev/null 2>&1; then ipset flush "$name"; fi; done\n`;
  const apply = `${preamble}${requireOwner}if [ ! -e "$root/peer-set-owner" ]; then printf '%s\\n' '${setOwner}' > "$root/peer-set-owner.tmp"; chmod 600 "$root/peer-set-owner.tmp"; mv -f "$root/peer-set-owner.tmp" "$root/peer-set-owner"; fi
for name in '${liveSet}' '${stagingSet}'; do
  ipset create "$name" hash:ip family inet timeout 15 maxelem 8192 -exist
  ipset list -t "$name" | grep -Fx 'Type: hash:ip' >/dev/null
  ipset list -t "$name" | grep -E '^Header:.*family inet.*timeout 15( |$)' >/dev/null
  ipset flush "$name"
done
if ipt -S '${chain}' >/dev/null 2>&1; then
  ipt -C '${chain}' -m comment --comment '${comment}' -j RETURN || exit 1
else
  ipt -N '${chain}'
  ipt -A '${chain}' -i '${iface}' -s '${clientSubnet}' -m set ! --match-set '${liveSet}' src -j DROP
  ipt -A '${chain}' -o '${iface}' -d '${clientSubnet}' -m set ! --match-set '${liveSet}' dst -j DROP
  ipt -A '${chain}' -m comment --comment '${comment}' -j RETURN
fi
first=$(ipt -S FORWARD | sed -n '2p' | tr -d '"')
if [ "$first" != '-A FORWARD -m comment --comment ${comment} -j ${chain}' ]; then ipt -I FORWARD 1 -m comment --comment '${comment}' -j '${chain}'; fi
`;
  const remove = `${preamble}if ip link show dev '${iface}' >/dev/null 2>&1; then exit 1; fi\n${requireOwner}
if ipt -S '${chain}' >/dev/null 2>&1; then
  ipt -C '${chain}' -m comment --comment '${comment}' -j RETURN || exit 1
  while ipt -C 'QPL${suffix}DFW' -m comment --comment '${comment}' -j '${chain}' 2>/dev/null; do ipt -D 'QPL${suffix}DFW' -m comment --comment '${comment}' -j '${chain}'; done
  while ipt -C FORWARD -m comment --comment '${comment}' -j '${chain}' 2>/dev/null; do ipt -D FORWARD -m comment --comment '${comment}' -j '${chain}'; done
  ipt -F '${chain}'
  ipt -X '${chain}'
fi
for name in '${liveSet}' '${stagingSet}'; do if ipset list "$name" >/dev/null 2>&1; then ipset destroy "$name"; fi; done
if [ -e "$root/peer-set-owner" ]; then rm -f "$root/peer-set-owner"; fi
`;
  return { apply, close, remove, chain, comment };
}

export function validateControlPublicKey(value) {
  if (typeof value !== 'string' || value.length > 4096 || !/^ssh-rsa [A-Za-z0-9+/]+={0,2}(?: [A-Za-z0-9@_.-]+)?$/.test(value)) throw new Error('控制公钥必须是标准 ssh-rsa 公钥，不能包含选项或控制字符。');
  const encoded = value.split(' ')[1], bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded) throw new Error('控制公钥编码无效。');
  let offset = 0;
  const field = () => { if (offset + 4 > bytes.length) throw new Error('控制公钥结构无效。'); const size = bytes.readUInt32BE(offset); offset += 4; if (size > bytes.length - offset) throw new Error('控制公钥结构无效。'); const result = bytes.subarray(offset, offset + size); offset += size; return result; };
  const type = field(), exponent = field(), modulus = field();
  const unsigned = modulus[0] === 0 ? modulus.subarray(1) : modulus;
  if (type.toString() !== 'ssh-rsa' || !exponent.equals(Buffer.from([1, 0, 1])) || offset !== bytes.length
      || unsigned.length < 384 || unsigned.length > 1024 || !(unsigned[0] & 0x80) || (modulus[0] !== 0 && modulus[0] & 0x80)
      || (modulus[0] === 0 && modulus.length !== unsigned.length + 1)) throw new Error('控制公钥必须使用至少 3072 位 RSA 和指数 65537。');
  return `ssh-rsa ${encoded}`;
}

export const PEER_SYNC_PROGRAM = String.raw`#!/usr/bin/python3
import base64, contextlib, datetime, fcntl, hashlib, ipaddress, json, os, pathlib, re, select, shlex, stat, subprocess, sys, tempfile, time

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent.parent
MAX_INPUT = 1048576

def compact(value):
    return json.dumps(value, separators=(',', ':'), ensure_ascii=False)

def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result: raise ValueError('duplicate-field')
        result[key] = value
    return result

def read_owned(file, maximum=MAX_INPUT):
    fd = os.open(str(file), os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or info.st_mode & 0o022: raise ValueError('unsafe-owned-file')
        data = handle.read(maximum + 1)
        if len(data) > maximum: raise ValueError('oversized-file')
        return data.decode('utf-8')

def atomic(file, value):
    fd, name = tempfile.mkstemp(prefix='.peer-', dir=str(ROOT))
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as handle:
            handle.write(compact(value) + '\n'); handle.flush(); os.fsync(handle.fileno())
        os.replace(name, str(file))
    finally:
        with contextlib.suppress(FileNotFoundError): os.unlink(name)

def instant(value):
    if not isinstance(value, str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z', value): raise ValueError('invalid-time')
    return datetime.datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp()

def public_key(value):
    if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9+/]{43}=', value): raise ValueError('invalid-key')
    raw = base64.b64decode(value, validate=True)
    if len(raw) != 32 or raw == bytes(32) or base64.b64encode(raw).decode() != value: raise ValueError('invalid-key')
    return value

def validate_snapshot(data, policy, now):
    expected = {'schemaVersion', 'deploymentId', 'profileHash', 'generation', 'generatedAt', 'expiresAt', 'status', 'peers'}
    if not isinstance(data, dict) or set(data) != expected or type(data['schemaVersion']) is not int or data['schemaVersion'] != 1: raise ValueError('invalid-schema')
    if data['status'] != 'ready' or data['deploymentId'] != policy['deploymentId'] or data['profileHash'] != policy['profileHash']: raise ValueError('wrong-deployment')
    generated, expires = instant(data['generatedAt']), instant(data['expiresAt'])
    if generated > now + 2 or expires <= now or now - generated > 15 or not 0 < expires - generated <= 15.001: raise ValueError('expired-or-future-snapshot')
    if not isinstance(data['peers'], list) or len(data['peers']) > 4096: raise ValueError('invalid-peers')
    pool = ipaddress.IPv4Network(policy['clientSubnet'], strict=True)
    peers, keys, addresses, leases = [], set(), set(), set()
    for peer in data['peers']:
        if not isinstance(peer, dict) or set(peer) != {'publicKey', 'address', 'userId', 'leaseId'}: raise ValueError('invalid-peer-fields')
        key = public_key(peer['publicKey'])
        if key in keys or key in [policy['internalPublicKey'], policy['domesticPublicKey']]: raise ValueError('duplicate-or-site-key')
        address = peer['address']
        if not isinstance(address, str) or not address.endswith('/32'): raise ValueError('invalid-address')
        interface = ipaddress.IPv4Interface(address)
        if str(interface) != address or interface.ip not in pool or interface.ip in [pool.network_address, pool.broadcast_address] or address in addresses: raise ValueError('invalid-address')
        for name in ['userId', 'leaseId']:
            value = peer[name]
            if not isinstance(value, str) or not 1 <= len(value) <= 160 or any(ord(char) < 32 or ord(char) == 127 for char in value): raise ValueError('invalid-identity')
        if peer['leaseId'] in leases: raise ValueError('duplicate-lease')
        keys.add(key); addresses.add(address); leases.add(peer['leaseId'])
        peers.append({'publicKey': key, 'address': address, 'userId': peer['userId'], 'leaseId': peer['leaseId']})
    generation = hashlib.sha256(compact(peers).encode('utf-8')).hexdigest()
    if data['generation'] != generation: raise ValueError('generation-mismatch')
    return peers, generated, expires

def base_config():
    return read_owned(HERE / 'peer-base.conf', 16384)

def gate_owner(policy):
    if read_owned(ROOT / 'peer-set-owner', 512).strip() != policy['setOwner']: raise ValueError('foreign-ipset-owner')

def close_gate(policy):
    gate_owner(policy)
    subprocess.run(['/usr/sbin/ipset', 'flush', policy['liveSet']], check=True, timeout=3, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

def verify_gate(policy):
    def rules(chain, table='filter'):
        response = subprocess.run(['/usr/sbin/iptables', '-w', '5', '-t', table, '-S', chain], check=True, timeout=3, capture_output=True, text=True)
        if len(response.stdout) > 65536: raise ValueError('oversized-firewall-chain')
        return [shlex.split(line) for line in response.stdout.splitlines() if line.startswith('-A ')]
    gate, forward = policy['gateChain'], policy['forwardChain']
    jump = ['-m', 'comment', '--comment', policy['gateComment'], '-j', gate]
    forwarding = rules(forward)
    if not forwarding or forwarding[0] != ['-A', forward] + jump: raise ValueError('missing-first-peer-gate')
    expected = [
        ['-A', gate, '-s', policy['clientSubnet'], '-i', policy['interface'], '-m', 'set', '!', '--match-set', policy['liveSet'], 'src', '-j', 'DROP'],
        ['-A', gate, '-d', policy['clientSubnet'], '-o', policy['interface'], '-m', 'set', '!', '--match-set', policy['liveSet'], 'dst', '-j', 'DROP'],
        ['-A', gate, '-m', 'comment', '--comment', policy['gateComment'], '-j', 'RETURN'],
    ]
    if rules(gate) != expected: raise ValueError('unexpected-peer-gate-rules')
    hooks = rules('FORWARD')[:2]
    # Both guard and site policy must precede unrelated FORWARD rules. A partial
    # install or a foreign rule inserted above them must never open the IP set.
    if len(hooks) != 2 or {row[-1] for row in hooks} != {gate, forward}: raise ValueError('unsafe-forward-hook-order')
    for row in hooks:
        if len(row) != 8 or row[:5] != ['-A', 'FORWARD', '-m', 'comment', '--comment'] or row[-2] != '-j': raise ValueError('conditional-forward-hook')
    dns = policy.get('dnsForwarding')
    if dns:
        # PREROUTING translates only the destination port. FORWARD's first gate
        # still sees the original client source and can revoke established DNS.
        expected_dns = [['-A', dns['chain']] + shlex.split(rule) for rule in dns['rules']]
        expected_dns.append(['-A', dns['chain'], '-m', 'comment', '--comment', dns['comment'], '-j', 'RETURN'])
        if rules(dns['chain'], 'nat') != expected_dns: raise ValueError('unexpected-dns-forwarding-rules')
        expected_hook = ['-A', 'PREROUTING', '-m', 'comment', '--comment', dns['comment'], '-j', dns['chain']]
        nat_hooks = rules('PREROUTING', 'nat')
        if not nat_hooks or nat_hooks[0] != expected_hook: raise ValueError('unsafe-dns-forwarding-hook-order')

def open_gate(policy, peers, expires):
    gate_owner(policy)
    verify_gate(policy)
    # The restore subprocess may consume up to three seconds. Reserve that budget
    # rather than extending authorization beyond the supplied absolute expiry.
    remaining = min(15, int(expires - time.time()) - 3)
    if remaining < 1: raise ValueError('expired-before-gate-open')
    staging, live = policy['stagingSet'], policy['liveSet']
    commands = ['flush ' + staging]
    commands += ['add ' + staging + ' ' + peer['address'].split('/')[0] + ' timeout ' + str(remaining) for peer in peers]
    commands += ['swap ' + staging + ' ' + live, 'flush ' + staging]
    subprocess.run(['/usr/sbin/ipset', '-exist', 'restore'], input='\n'.join(commands) + '\n', text=True, check=True, timeout=3, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if time.time() >= expires:
        close_gate(policy)
        raise ValueError('expired-during-gate-open')

def wireguard_directory(policy):
    directory = pathlib.Path('/etc/wireguard') / ('qpjoy-' + hashlib.sha256(policy['deploymentId'].encode('utf-8')).hexdigest()[:10])
    for candidate in [directory] + list(directory.parents):
        info = candidate.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022: raise ValueError('unsafe-wireguard-directory')
    if stat.S_IMODE(directory.lstat().st_mode) != 0o700 or read_owned(directory / 'owner', 512).strip() != 'QPJOY_DEPLOYMENT_V1:' + policy['deploymentId']: raise ValueError('foreign-wireguard-directory')
    return directory

def assert_sync_file(fd):
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o600: raise ValueError('unsafe-wireguard-temporary')

def apply(policy, peers):
    config = base_config() + ''.join('\n[Peer]\nPublicKey = ' + peer['publicKey'] + '\nAllowedIPs = ' + peer['address'] + '\n' for peer in peers)
    fd, filename = tempfile.mkstemp(prefix='.wg-sync-', dir=str(wireguard_directory(policy)))
    try:
        with os.fdopen(fd, 'w', encoding='ascii') as handle:
            assert_sync_file(handle.fileno()); handle.write(config)
        subprocess.run(['/usr/bin/wg', 'syncconf', policy['interface'], filename], check=True, timeout=5, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    finally:
        with contextlib.suppress(FileNotFoundError): os.unlink(filename)

@contextlib.contextmanager
def lock():
    fd = os.open(str(ROOT / 'peer.lock'), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1: raise ValueError('unsafe-lock')
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally: os.close(fd)

def boot_id():
    return pathlib.Path('/proc/sys/kernel/random/boot_id').read_text().strip()

def state():
    try: return json.loads(read_owned(ROOT / 'peer-state.json'))
    except (OSError, ValueError): return None

def expired(previous, wall, monotonic, boot):
    try:
        return previous['status'] != 'applied' or previous['bootId'] != boot or monotonic < previous['receivedMonotonic'] or monotonic >= previous['deadlineMonotonic'] or wall >= previous['expiresTimestamp']
    except (TypeError, KeyError, ValueError): return True

def revoke(policy):
    previous = state() or {}
    close_gate(policy)
    apply(policy, [])
    receipt = {'status': 'revoked', 'deploymentId': policy['deploymentId'], 'checkedAt': iso_now()}
    if 'generatedTimestamp' in previous:
        receipt.update(generatedTimestamp=previous['generatedTimestamp'], generation=previous.get('generation'))
    atomic(ROOT / 'peer-state.json', receipt)

def iso_now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')

def receive_input():
    deadline, chunks, size = time.monotonic() + 3, [], 0
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not select.select([sys.stdin.buffer], [], [], remaining)[0]: raise ValueError('stdin-timeout')
        data = os.read(sys.stdin.fileno(), min(65536, MAX_INPUT + 1 - size))
        if not data: break
        chunks.append(data); size += len(data)
        if size > MAX_INPUT: raise ValueError('input-too-large')
    return json.loads(b''.join(chunks).decode('utf-8'), object_pairs_hook=unique_object)

def accept(policy, data):
    with lock():
        wall, mono = time.time(), time.monotonic()
        peers, generated, expires = validate_snapshot(data, policy, wall)
        previous = state()
        if previous and 'generatedTimestamp' in previous and (generated < previous['generatedTimestamp'] or (generated == previous['generatedTimestamp'] and data['generation'] != previous.get('generation'))): raise ValueError('older-snapshot')
        # A crash between syncconf and final receipt must leave an expired journal.
        atomic(ROOT / 'peer-state.json', {'status': 'pending', 'deploymentId': policy['deploymentId'], 'generatedTimestamp': generated, 'generation': data['generation']})
        try:
            close_gate(policy)
            verify_gate(policy)
            apply(policy, peers)
            if time.time() >= expires: raise ValueError('expired-during-apply')
            open_gate(policy, peers, expires)
            response = {'schemaVersion': 1, 'status': 'applied', 'generation': data['generation'], 'deploymentId': policy['deploymentId'], 'checkedAt': iso_now()}
            atomic(ROOT / 'peer-state.json', dict(response, generatedTimestamp=generated, expiresTimestamp=expires, receivedMonotonic=mono, deadlineMonotonic=mono + min(15, expires - wall), bootId=boot_id()))
            return response
        except Exception:
            with contextlib.suppress(Exception): close_gate(policy)
            with contextlib.suppress(Exception): revoke(policy)
            raise

def main():
    if os.geteuid() != 0: raise ValueError('requires-root')
    policy = json.loads(read_owned(HERE / 'peer-policy.json'))
    if policy['root'] != str(ROOT): raise ValueError('wrong-owned-root')
    if sys.argv[1:] == ['--watchdog']:
        while True:
            try:
                with lock():
                    if expired(state(), time.time(), time.monotonic(), boot_id()): revoke(policy)
            except Exception:
                print('peer-watchdog-revoke-failed', file=sys.stderr, flush=True)
            time.sleep(5)
    elif sys.argv[1:] == ['--revoke']:
        with lock(): revoke(policy)
    elif not sys.argv[1:]:
        print(compact(accept(policy, receive_input())), flush=True)
    else: raise ValueError('unsupported-arguments')

if __name__ == '__main__':
    try: main()
    except Exception:
        print(compact({'schemaVersion': 1, 'status': 'rejected', 'reason': 'invalid-or-unavailable-peer-control'}), flush=True)
        sys.exit(2)
`;

export const PEER_AUTHORIZE_PROGRAM = String.raw`#!/usr/bin/python3
import contextlib, ipaddress, json, os, pathlib, pwd, re, stat, subprocess, sys, tempfile

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent.parent

def safe_directory(directory, uid):
    for item in [directory] + list(directory.parents):
        info = item.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid not in [0, uid] or info.st_mode & 0o022: raise ValueError('unsafe-ssh-directory')

def read_keys(file, uid):
    try: fd = os.open(str(file), os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError: return b'', None
    with os.fdopen(fd, 'rb') as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid not in [0, uid] or info.st_mode & 0o022: raise ValueError('unsafe-authorized-keys')
        content = handle.read(4194305)
        if len(content) > 4194304: raise ValueError('authorized-keys-too-large')
        return content, (info.st_ino, info.st_size, info.st_mtime_ns)

def replace_keys(file, content, uid, gid, expected):
    if read_keys(file, uid)[1] != expected: raise ValueError('authorized-keys-concurrently-changed')
    fd, temporary = tempfile.mkstemp(prefix='.qpjoy-keys-', dir=str(file.parent))
    try:
        os.fchmod(fd, 0o600); os.fchown(fd, uid, gid)
        with os.fdopen(fd, 'wb') as handle: handle.write(content); handle.flush(); os.fsync(handle.fileno())
        if read_keys(file, uid)[1] != expected: raise ValueError('authorized-keys-concurrently-changed')
        os.replace(temporary, str(file))
    finally:
        with contextlib.suppress(FileNotFoundError): os.unlink(temporary)

def check_sshd(policy, connection, home):
    parts = connection.split()
    if len(parts) != 4: raise ValueError('missing-ssh-connection-context')
    remote, remote_port, local, local_port = parts
    ipaddress.ip_address(remote); ipaddress.ip_address(local)
    if not all(value.isdecimal() and 1 <= int(value) <= 65535 for value in [remote_port, local_port]): raise ValueError('invalid-ssh-connection-context')
    context = 'user=' + policy['sshUser'] + ',host=' + remote + ',addr=' + remote + ',laddr=' + local + ',lport=' + local_port
    result = subprocess.run(['/usr/sbin/sshd', '-T', '-C', context], capture_output=True, check=True, timeout=10, text=True)
    settings = dict(line.split(' ', 1) for line in result.stdout.splitlines() if ' ' in line)
    if settings.get('pubkeyauthentication') != 'yes' or settings.get('usedns') != 'no': raise ValueError('unsupported-sshd-pubkey-or-host-policy')
    if settings.get('authenticationmethods') not in ['any', 'publickey'] or settings.get('authorizedkeyscommand', 'none') != 'none': raise ValueError('unsupported-sshd-authentication-policy')
    if settings.get('forcecommand', 'none') != 'none': raise ValueError('sshd-forcecommand-conflict')
    if policy['sshUser'] == 'root' and settings.get('permitrootlogin') not in ['yes', 'prohibit-password', 'without-password', 'forced-commands-only']: raise ValueError('sshd-root-key-disabled')
    accepted = settings.get('pubkeyacceptedalgorithms', settings.get('pubkeyacceptedkeytypes', '')).split(',')
    if not any(item in accepted for item in ['rsa-sha2-256', 'rsa-sha2-512']): raise ValueError('sshd-rsa-sha2-disabled')
    allowed = ['.ssh/authorized_keys', '%h/.ssh/authorized_keys', str(home / '.ssh/authorized_keys')]
    if not any(item in allowed for item in settings.get('authorizedkeysfile', '').split()): raise ValueError('unsupported-authorized-keys-path')

def main():
    if os.geteuid() != 0: raise ValueError('requires-root')
    policy = json.loads((HERE / 'peer-policy.json').read_text())
    if policy['root'] != str(ROOT): raise ValueError('wrong-root')
    installing = len(sys.argv) == 4 and sys.argv[1] == 'install'
    rolling_back = len(sys.argv) == 3 and sys.argv[1] == 'rollback'
    if not installing and not rolling_back: raise ValueError('unsupported-arguments')
    attempt = sys.argv[-1]
    if not re.fullmatch(r'\.upload\.[A-Za-z0-9]{8}', attempt): raise ValueError('invalid-attempt-id')
    receipt = ROOT / ('authorized-' + attempt + '.json')
    if rolling_back and not receipt.exists(): return
    account = pwd.getpwnam(policy['sshUser']); home = pathlib.Path(account.pw_dir)
    if not home.is_absolute(): raise ValueError('invalid-home')
    safe_directory(home, account.pw_uid)
    ssh = home / '.ssh'
    if not ssh.exists(): ssh.mkdir(mode=0o700); os.chown(str(ssh), account.pw_uid, account.pw_gid)
    safe_directory(ssh, account.pw_uid)
    file = ssh / 'authorized_keys'; old, stamp = read_keys(file, account.pw_uid)
    line = policy['authorizedLine'].encode('ascii')
    if installing:
        check_sshd(policy, sys.argv[2], home)
        lines = old.splitlines()
        key_blob = policy['publicKey'].split(' ')[1].encode('ascii')
        marker = policy['authorizedMarker'].encode('ascii')
        if any((key_blob in item or marker in item) and item != line for item in lines): raise ValueError('control-key-or-owner-conflict')
        added = line not in lines
        receipt.write_text(json.dumps({'added': added, 'line': policy['authorizedLine'], 'separatorAdded': bool(old and not old.endswith(b'\n'))})); os.chmod(str(receipt), 0o600)
        if added: replace_keys(file, old + (b'\n' if old and not old.endswith(b'\n') else b'') + line + b'\n', account.pw_uid, account.pw_gid, stamp)
        print('authorized-key-ready')
    elif rolling_back:
        if receipt.exists():
            journal = json.loads(receipt.read_text())
            if journal['added']:
                lines = old.splitlines(keepends=True)
                content = b''.join(item for item in lines if item.rstrip(b'\r\n') != line)
                if journal['separatorAdded'] and old.endswith(line + b'\n') and content.endswith(b'\n'): content = content[:-1]
                replace_keys(file, content, account.pw_uid, account.pw_gid, stamp)
            receipt.unlink()
    else: raise ValueError('unsupported-arguments')

if __name__ == '__main__':
    try: main()
    except Exception as error:
        # Only fixed reason strings; never dump key files, sshd configuration or payloads.
        reason = str(error) if isinstance(error, ValueError) else 'peer-authorization-failed'
        print(reason, file=sys.stderr)
        sys.exit(2)
`;
