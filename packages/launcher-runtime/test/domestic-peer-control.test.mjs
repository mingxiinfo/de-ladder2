import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createHash } from 'node:crypto';
import { readFile, access } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { validateProfile } from '../../launcher-bootstrap/src/profile.mjs';
import { renderDomesticPeerControl, validateControlPublicKey, PEER_SYNC_PROGRAM, PEER_AUTHORIZE_PROGRAM } from '../src/domestic-peer-control.mjs';

const sample = JSON.parse(await readFile(new URL('../../launcher-bootstrap/examples/windows-internal.example.json', import.meta.url), 'utf8'));
const profile = validateProfile(sample).profile;
const publicJwk = generateKeyPairSync('rsa', { modulusLength: 3072 }).publicKey.export({ format: 'jwk' });
const field = value => { const size = Buffer.alloc(4); size.writeUInt32BE(value.length); return Buffer.concat([size, value]); };
const exponent = Buffer.from(publicJwk.e, 'base64url'), modulus = Buffer.from(publicJwk.n, 'base64url');
const key = 'ssh-rsa ' + Buffer.concat([field(Buffer.from('ssh-rsa')), field(exponent), field(Buffer.concat([Buffer.from([0]), modulus]))]).toString('base64');
const key32 = byte => Buffer.alloc(32, byte).toString('base64');
const root = '/opt/qpjoy-launcher/' + createHash('sha256').update(profile.deploymentId).digest('hex').slice(0, 10);
const input = () => ({ root, iface: 'qpl-test-d', internalPublicKey: key32(1), domesticPublicKey: key32(2), domesticPrivateKey: key32(3), controlPublicKey: key });

test('restricted RSA controller uses exact sudo command and separate fail-closed watchdog', () => {
  const result = renderDomesticPeerControl(profile, input());
  const policy = JSON.parse(result.files.find(file => file.name === 'peer-policy.json').content);
  assert.equal(policy.profileHash, createHash('sha256').update(JSON.stringify(profile)).digest('hex'));
  assert.ok(policy.authorizedLine.startsWith(`restrict,command="/usr/bin/sudo -n -- /usr/bin/python3 -I -B ${root}/current/peer-sync.py" ssh-rsa `));
  assert.ok(policy.authorizedLine.endsWith('qpjoy-peer-' + root.split('/').at(-1)));
  const sudo = result.files.find(file => file.name === 'peer-sudoers.conf').content;
  assert.equal(sudo, `deploy ALL=(root) NOPASSWD: /usr/bin/python3 -I -B ${root}/current/peer-sync.py\n`);
  const base = result.files.find(file => file.name === 'peer-base.conf').content;
  assert.match(base, /AllowedIPs = 10\.203\.0\.2\/32/); assert.doesNotMatch(base, /Address|PostUp|client|10\.204/);
  const service = result.files.find(file => file.name === 'peer-watchdog.service').content;
  assert.match(service, /--watchdog/); assert.match(service, /Restart=always/); assert.match(service, /CapabilityBoundingSet=CAP_NET_ADMIN/);
  assert.match(service, /ReadWritePaths=\/opt\/qpjoy-launcher\/[a-f0-9]+ \/etc\/wireguard\/qpjoy-[a-f0-9]+\n/);
  assert.match(PEER_SYNC_PROGRAM, /ROOT \/ 'peer\.lock'/); assert.doesNotMatch(PEER_SYNC_PROGRAM, /deploy\.lock|shell=True|os\.system|eval\(/);
  const gate = result.files.find(file => file.name === 'peer-gate-apply.sh').content;
  assert.match(gate, /hash:ip family inet timeout 15/);
  assert.match(gate, /--match-set '.+' src -j DROP/);
  assert.match(gate, /--match-set '.+' dst -j DROP/);
  assert.doesNotMatch(gate, /-j ACCEPT|ipset flush$/m);
  assert.doesNotMatch(result.files.find(file => file.name === 'peer-gate-close.sh').content, /ipt -D|ipt -F|ipset destroy/);
  assert.match(result.files.find(file => file.name === 'peer-gate-remove.sh').content, /if ip link show dev .+; then exit 1; fi/);
  const rootProfile = structuredClone(profile); rootProfile.domestic.ssh.user = 'root';
  assert.doesNotMatch(JSON.parse(renderDomesticPeerControl(rootProfile, input()).files[0].content).authorizedLine, /sudo/);
});

test('control public key rejects options, weak modulus, extra SSH fields and command injection', () => {
  assert.equal(validateControlPublicKey(key + ' launcher-control'), key);
  for (const invalid of ['command="sh" ' + key, key + '\ncommand=bad', 'ssh-ed25519 ' + key.split(' ')[1], key + ' comment with spaces', key.slice(0, -8)]) {
    assert.throws(() => validateControlPublicKey(invalid));
  }
  const weak = 'ssh-rsa ' + Buffer.concat([field(Buffer.from('ssh-rsa')), field(exponent), field(Buffer.concat([Buffer.from([0]), modulus.subarray(0, 256)]))]).toString('base64');
  assert.throws(() => validateControlPublicKey(weak));
});

const python = process.env.PEER_TEST_PYTHON ?? path.resolve('.state/tools/python-3.13.11/runtime/python.exe');
let available = true; try { await access(python); } catch { available = false; }
test('peer sync rejects foreign or replaceable WireGuard storage and requires root-only temporary files', { skip: !available }, () => {
  const script = String.raw`
import sys,json,types,pathlib,stat
fixture=json.load(sys.stdin);sys.modules['fcntl']=types.SimpleNamespace()
ns={'__name__':'peer_test','__file__':'/opt/qpjoy-launcher/0123456789/releases/test/peer-sync.py'}
exec(compile(fixture['program'],'peer-sync.py','exec'),ns)
scenario='safe'
class FakePath:
    def __init__(self,value):self.value=pathlib.PurePosixPath(value)
    def __truediv__(self,value):return FakePath(str(self.value/value))
    def __str__(self):return str(self.value)
    @property
    def parents(self):return [FakePath(str(p)) for p in self.value.parents]
    def lstat(self):
        leaf=str(self.value).startswith('/etc/wireguard/qpjoy-')
        mode=stat.S_IFDIR|(0o700 if leaf else 0o755);uid=0
        if scenario=='link' and leaf:mode=stat.S_IFLNK|0o777
        if scenario=='foreign-owner' and leaf:uid=1000
        if scenario=='replaceable-parent' and str(self.value)=='/etc':mode=stat.S_IFDIR|0o777
        if scenario=='public-leaf' and leaf:mode=stat.S_IFDIR|0o755
        return types.SimpleNamespace(st_mode=mode,st_uid=uid)
ns['pathlib']=types.SimpleNamespace(Path=FakePath)
ns['read_owned']=lambda file,maximum:'QPJOY_DEPLOYMENT_V1:' + ('foreign' if scenario=='foreign-marker' else 'fixture')
directory=ns['wireguard_directory']({'deploymentId':'fixture'})
assert str(directory).startswith('/etc/wireguard/qpjoy-')
for scenario in ['link','foreign-owner','replaceable-parent','public-leaf','foreign-marker']:
    try:ns['wireguard_directory']({'deploymentId':'fixture'})
    except ValueError:pass
    else:raise AssertionError(scenario)
for mode,uid,links,accepted in [(stat.S_IFREG|0o600,0,1,True),(stat.S_IFREG|0o644,0,1,False),(stat.S_IFREG|0o600,1000,1,False),(stat.S_IFREG|0o600,0,2,False),(stat.S_IFDIR|0o600,0,1,False)]:
    ns['os']=types.SimpleNamespace(fstat=lambda fd:types.SimpleNamespace(st_mode=mode,st_uid=uid,st_nlink=links))
    try:ns['assert_sync_file'](1);result=True
    except ValueError:result=False
    assert result==accepted,(mode,uid,links)
print('passed')
`;
  const result = spawnSync(python, ['-I', '-B', '-c', script], { input: JSON.stringify({ program: PEER_SYNC_PROGRAM }), encoding: 'utf8', shell: false, windowsHide: true, timeout: 10000 });
  assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout.trim(), 'passed');
});
test('actual Python validates snapshot protocol, replay/expiry, fixed peer config and sshd restrictions without system changes', { skip: !available }, () => {
  const rendered = renderDomesticPeerControl(profile, input());
  const policy = JSON.parse(rendered.files.find(file => file.name === 'peer-policy.json').content);
  const peer = { publicKey: key32(4), address: '10.204.0.3/32', userId: 'user-1', leaseId: 'lease-1' };
  const peers = [peer], now = Date.parse('2026-12-02T00:00:00.000Z') / 1000;
  const snapshot = { schemaVersion: 1, deploymentId: profile.deploymentId, profileHash: policy.profileHash,
    generation: createHash('sha256').update(JSON.stringify(peers)).digest('hex'), generatedAt: '2026-12-02T00:00:00.000Z', expiresAt: '2026-12-02T00:00:15.000Z', status: 'ready', peers };
  const script = String.raw`
import sys,json,types,pathlib,copy,contextlib,tempfile
fixture=json.load(sys.stdin)
sys.modules['fcntl']=types.SimpleNamespace()
sys.modules['pwd']=types.SimpleNamespace()
ns={'__name__':'peer_test','__file__':str(pathlib.Path.cwd()/'releases'/'test'/'peer-sync.py')}
exec(compile(fixture['sync'],'peer-sync.py','exec'),ns)
auth={'__name__':'auth_test','__file__':str(pathlib.Path.cwd()/'releases'/'test'/'peer-authorize.py')}
exec(compile(fixture['authorize'],'peer-authorize.py','exec'),auth)
policy,snapshot,now=fixture['policy'],fixture['snapshot'],fixture['now']
assert ns['validate_snapshot'](snapshot,policy,now)[0]==snapshot['peers']
def rejected(change):
    item=copy.deepcopy(snapshot);change(item)
    try: ns['validate_snapshot'](item,policy,now)
    except (ValueError,TypeError): return
    raise AssertionError('accepted invalid snapshot')
rejected(lambda d:d.update({'extra':'forbidden'}))
rejected(lambda d:d.update({'schemaVersion':True}))
rejected(lambda d:d.update({'profileHash':'wrong'}))
rejected(lambda d:d.update({'expiresAt':'2026-12-02T00:00:16.000Z'}))
rejected(lambda d:d.update({'generatedAt':'2026-12-02T00:00:03.000Z'}))
rejected(lambda d:d.update({'generation':'0'*64}))
rejected(lambda d:d['peers'][0].update({'address':'10.204.0.0/32'}))
rejected(lambda d:d['peers'][0].update({'address':'10.204.0.255/32'}))
rejected(lambda d:d['peers'][0].update({'address':'10.203.0.2/32'}))
rejected(lambda d:d['peers'][0].update({'publicKey':policy['internalPublicKey']}))
rejected(lambda d:d['peers'][0].update({'publicKey':policy['domesticPublicKey']}))
rejected(lambda d:d['peers'].append(copy.deepcopy(d['peers'][0])))
rejected(lambda d:d['peers'][0].update({'publicKey':'x\nPostUp=bad'}))
rejected(lambda d:d['peers'][0].update({'command':'sh'}))
try: json.loads('{"a":1,"a":2}',object_pairs_hook=ns['unique_object'])
except ValueError: pass
else: raise AssertionError('duplicate JSON field accepted')
state={'status':'applied','bootId':'boot','receivedMonotonic':100,'deadlineMonotonic':115,'expiresTimestamp':now+15}
assert not ns['expired'](state,now+10,110,'boot')
assert ns['expired'](state,now+10,116,'boot')
assert ns['expired'](state,now-1000,116,'boot')
assert ns['expired'](state,now+1,101,'new-boot')
assert ns['expired'](None,now,100,'boot')
assert ns['expired']({'status':'pending'},now,100,'boot')
# The subprocess is replaced before apply: no wg, SSH, service or network runs.
observed=[];gate_calls=[];unsafe_hooks=False;unsafe_nat=None
with tempfile.TemporaryDirectory(prefix='peer-python-test-',dir=fixture['temporaryRoot']) as temporary:
    ns['ROOT']=pathlib.Path(temporary)
    ns['wireguard_directory']=lambda policy:pathlib.Path(temporary)
    ns['assert_sync_file']=lambda fd:None
    ns['base_config']=lambda:fixture['base']
    ns['gate_owner']=lambda policy:None
    def fake_run(args,**kwargs):
        if args[0]=='/usr/sbin/ipset':
            gate_calls.append((args,kwargs));return types.SimpleNamespace(returncode=0)
        if args[0]=='/usr/sbin/iptables':
            chain=args[-1];gate=policy['gateChain'];forward=policy['forwardChain'];comment=policy['gateComment']
            if args[4]=='nat':
                dns=policy['dnsForwarding']
                if chain==dns['chain']:
                    rows=['-N '+chain]+['-A '+chain+' '+rule for rule in dns['rules']]+['-A '+chain+' -m comment --comment '+dns['comment']+' -j RETURN']
                    if unsafe_nat=='port':rows[1]=rows[1].replace(':15353',':15354')
                    if unsafe_nat=='source':rows[1]=rows[1].replace('-s '+policy['clientSubnet']+' ','')
                    if unsafe_nat=='extra':rows.insert(1,'-A '+chain+' -j RETURN')
                else:
                    assert chain=='PREROUTING'
                    rows=['-P PREROUTING ACCEPT','-A PREROUTING -m comment --comment '+dns['comment']+' -j '+dns['chain']]
                    if unsafe_nat=='hook':rows.insert(1,'-A PREROUTING -j FOREIGN')
            elif chain==forward:
                rows=['-N '+forward,'-A '+forward+' -m comment --comment '+comment+' -j '+gate]
            elif chain==gate:
                rows=['-N '+gate,'-A '+gate+' -s '+policy['clientSubnet']+' -i '+policy['interface']+' -m set ! --match-set '+policy['liveSet']+' src -j DROP',
                    '-A '+gate+' -d '+policy['clientSubnet']+' -o '+policy['interface']+' -m set ! --match-set '+policy['liveSet']+' dst -j DROP',
                    '-A '+gate+' -m comment --comment '+comment+' -j RETURN']
            else:
                rows=['-P FORWARD ACCEPT','-A FORWARD -m comment --comment owner -j '+forward,'-A FORWARD -m comment --comment '+comment+' -j '+gate]
                if unsafe_hooks:rows.insert(1,'-A FORWARD -j ACCEPT')
            return types.SimpleNamespace(stdout='\n'.join(rows))
        assert args[:3]==['/usr/bin/wg','syncconf',policy['interface']]
        config=pathlib.Path(args[3]).read_text();observed.append(config)
        assert 'Address' not in config and 'PostUp' not in config
        assert config.count('PublicKey = '+policy['internalPublicKey'])==fixture['fixedPeers']
        return types.SimpleNamespace(returncode=0)
    ns['subprocess']=types.SimpleNamespace(run=fake_run,DEVNULL=-3)
    ns['verify_gate'](policy)
    unsafe_hooks=True
    try:ns['verify_gate'](policy)
    except ValueError:pass
    else:raise AssertionError('foreign leading FORWARD rule accepted')
    unsafe_hooks=False
    if policy.get('dnsForwarding'):
        for unsafe_nat in ['port','source','extra','hook']:
            try:ns['verify_gate'](policy)
            except ValueError:pass
            else:raise AssertionError('unsafe DNS forwarding accepted: '+unsafe_nat)
        unsafe_nat=None
        ns['verify_gate'](policy)
    ns['apply'](policy,snapshot['peers']);ns['apply'](policy,[])
    assert snapshot['peers'][0]['publicKey'] in observed[0]
    assert snapshot['peers'][0]['publicKey'] not in observed[1]
    assert not list(pathlib.Path(temporary).glob('.wg-sync-*'))
    writes=[]
    ns['lock']=contextlib.nullcontext
    ns['state']=lambda:None
    ns['atomic']=lambda file,value:writes.append(value)
    ns['boot_id']=lambda:'boot'
    ns['time']=types.SimpleNamespace(time=lambda:now,monotonic=lambda:100)
    response=ns['accept'](policy,snapshot)
    assert response['status']=='applied' and response['generation']==snapshot['generation']
    assert writes[0]['status']=='pending' and writes[-1]['deadlineMonotonic']==115
    assert gate_calls[-2][0]==['/usr/sbin/ipset','flush',policy['liveSet']]
    assert gate_calls[-1][0]==['/usr/sbin/ipset','-exist','restore']
    restore=gate_calls[-1][1]['input']
    assert '10.204.0.3 timeout 12' in restore and 'swap '+policy['stagingSet']+' '+policy['liveSet'] in restore
    def failed_wg(args,**kwargs):
        if args[0]=='/usr/sbin/ipset':gate_calls.append((args,kwargs));return types.SimpleNamespace(returncode=0)
        raise RuntimeError('simulated wg failure')
    ns['subprocess']=types.SimpleNamespace(run=failed_wg,DEVNULL=-3)
    before=len(gate_calls)
    try:ns['revoke'](policy)
    except RuntimeError:pass
    else:raise AssertionError('WG failure was ignored')
    assert len(gate_calls)>before and gate_calls[-1][0]==['/usr/sbin/ipset','flush',policy['liveSet']]
    assert not list(pathlib.Path(temporary).glob('.wg-sync-*'))
    ns['subprocess']=types.SimpleNamespace(run=fake_run,DEVNULL=-3)
    ns['state']=lambda:{'status':'applied','generatedTimestamp':now+1,'generation':snapshot['generation']}
    try: ns['accept'](policy,snapshot)
    except ValueError: pass
    else: raise AssertionError('older snapshot accepted')
settings={'pubkeyauthentication':'yes','usedns':'no','authenticationmethods':'any','authorizedkeyscommand':'none','forcecommand':'none','permitrootlogin':'prohibit-password','pubkeyacceptedalgorithms':'rsa-sha2-256,rsa-sha2-512','authorizedkeysfile':'.ssh/authorized_keys'}
auth['subprocess']=types.SimpleNamespace(run=lambda *args,**kwargs:types.SimpleNamespace(stdout='\n'.join(k+' '+v for k,v in settings.items())))
auth['check_sshd'](policy,'198.51.100.5 12345 203.0.113.10 22',pathlib.Path('/home/deploy'))
for key,value in [('pubkeyauthentication','no'),('authenticationmethods','publickey,password'),('authorizedkeysfile','/elsewhere/keys'),('forcecommand','internal-sftp'),('pubkeyacceptedalgorithms','ssh-ed25519')]:
    before=settings[key];settings[key]=value
    try: auth['check_sshd'](policy,'198.51.100.5 12345 203.0.113.10 22',pathlib.Path('/home/deploy'))
    except ValueError: pass
    else: raise AssertionError('unsupported sshd policy accepted')
    settings[key]=before
# A failed reinstall must never consume a prior successful attempt's key journal.
# All files below are a temporary fake home; no real authorized_keys is accessed.
with tempfile.TemporaryDirectory(prefix='peer-authorization-test-',dir=fixture['temporaryRoot']) as temporary:
    target=pathlib.Path(temporary);here=target/'releases'/'fixture';here.mkdir(parents=True)
    home=target/'fake-home';ssh=home/'.ssh';ssh.mkdir(parents=True)
    configured=dict(policy,root=str(target));(here/'peer-policy.json').write_text(json.dumps(configured))
    keys=ssh/'authorized_keys';original=b'ssh-ed25519 EXISTING existing-user';keys.write_bytes(original)
    auth['HERE']=here;auth['ROOT']=target
    auth['os']=types.SimpleNamespace(geteuid=lambda:0,chmod=lambda *args:None,chown=lambda *args:None)
    auth['pwd']=types.SimpleNamespace(getpwnam=lambda name:types.SimpleNamespace(pw_dir=str(home),pw_uid=0,pw_gid=0))
    auth['safe_directory']=lambda *args:None
    auth['read_keys']=lambda file,uid:(file.read_bytes() if file.exists() else b'',None)
    auth['replace_keys']=lambda file,content,*args:file.write_bytes(content)
    auth['check_sshd']=lambda *args:None
    auth['sys']=types.SimpleNamespace(argv=['peer-authorize.py','install','198.51.100.5 12345 203.0.113.10 22','.upload.AAAAAAAA'])
    auth['main']();after_first=keys.read_bytes();assert configured['authorizedLine'].encode() in after_first
    def denied(*args):raise ValueError('sshd-root-key-disabled')
    auth['check_sshd']=denied
    auth['sys'].argv=['peer-authorize.py','install','198.51.100.5 12345 203.0.113.10 22','.upload.BBBBBBBB']
    try:auth['main']()
    except ValueError:pass
    else:raise AssertionError('sshd denial ignored')
    auth['sys'].argv=['peer-authorize.py','rollback','.upload.BBBBBBBB'];auth['main']()
    assert keys.read_bytes()==after_first
    auth['sys'].argv=['peer-authorize.py','rollback','.upload.AAAAAAAA'];auth['main']()
    assert keys.read_bytes()==original
print('Python validation, expiry, replay, atomic pending, fixed-peer retention and sshd rejection passed')
`;
  const openvpnProfile = structuredClone(profile); openvpnProfile.network.site = { driver: 'openvpn', port: 1194, transport: 'udp' };
  const openvpn = renderDomesticPeerControl(openvpnProfile, input());
  const forwarded = structuredClone(profile); forwarded.internal.ports.dns = 15353;
  const forwardedOpenvpn = structuredClone(openvpnProfile); forwardedOpenvpn.internal.ports.dns = 15353;
  for (const [material, fixedPeers] of [[rendered, 1], [openvpn, 0], [renderDomesticPeerControl(forwarded, input()), 1], [renderDomesticPeerControl(forwardedOpenvpn, input()), 0]]) {
    const currentPolicy = JSON.parse(material.files.find(file => file.name === 'peer-policy.json').content);
    const result = spawnSync(python, ['-I', '-B', '-c', script], { shell: false, windowsHide: true, encoding: 'utf8', timeout: 10000,
      input: JSON.stringify({ sync: PEER_SYNC_PROGRAM, authorize: PEER_AUTHORIZE_PROGRAM, policy: currentPolicy,
        snapshot: { ...snapshot, profileHash: currentPolicy.profileHash }, now, fixedPeers,
        base: material.files.find(file => file.name === 'peer-base.conf').content, temporaryRoot: path.resolve('.state') }) });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /fixed-peer retention and sshd rejection passed/);
  }
});
