import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { buildDomesticNginxRepairInvocation, repairDomesticNginx, NGINX_REPAIR_PROGRAM } from '../src/domestic-nginx-repair.mjs';

const profile = JSON.parse(await readFile(new URL('../../launcher-bootstrap/examples/windows-internal.example.json', import.meta.url), 'utf8'));
const sha = value => createHash('sha256').update(value).digest('hex');
const settings = invocation => JSON.parse(Buffer.from(invocation.input.match(/b64decode\('([^']+)'\)/)[1], 'base64'));

test('repair defaults to read-only preview and only builds the fixed template with strict SSH', () => {
  const preview = buildDomesticNginxRepairInvocation(profile), apply = buildDomesticNginxRepairInvocation(profile, { apply: true });
  assert.equal(settings(preview).apply, false); assert.equal(settings(apply).apply, true);
  assert.equal(preview.shell, false); assert.ok(preview.args.includes('StrictHostKeyChecking=yes')); assert.ok(preview.args.includes('ProxyCommand=none'));
  assert.match(settings(preview).previous, /proxy_ssl_name "203\.0\.113\.10";/);
  assert.doesNotMatch(settings(preview).previous, /error_page 497|native-pairing|location = \/ \{ return 302/);
  assert.doesNotMatch(settings(preview).beforeHttp, /error_page 497|native-pairing/);
  assert.match(settings(preview).desired, /location = \/ \{ return 302 \/admin\/; \}/);
  assert.match(settings(preview).desired, /proxy_ssl_verify on;/);
  assert.doesNotMatch(preview.input, /BEGIN PRIVATE KEY|systemctl (?:stop|start|restart)|daemon-reload/);
  assert.throws(() => buildDomesticNginxRepairInvocation(profile, { apply: 'yes' }), { code: 'NGINX_REPAIR_INVALID' });
  const bad = structuredClone(profile); bad.access.dns.zone = 'x; exit 0';
  assert.throws(() => buildDomesticNginxRepairInvocation(bad), { code: 'NGINX_REPAIR_INVALID' });
  const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
  assert.equal(spawnSync(bash, ['-n'], { input: apply.input, encoding: 'utf8', windowsHide: true }).status, 0);
});

test('transport requires a matching safe receipt and never reports timeout or lost output as rollback', async () => {
  const line = status => `QPJOY_NGINX_REPAIR_V1|${profile.deploymentId}|${status}|${'a'.repeat(64)}|${'b'.repeat(64)}|complete\n`;
  const planned = await repairDomesticNginx(profile, { run: async () => ({ exitCode: 0, stdout: line('planned') }) });
  assert.equal(planned.status, 'planned'); assert.deepEqual(planned.changedFiles, ['nginx.conf', 'manifest.json', 'SHA256SUMS']);
  assert.equal((await repairDomesticNginx(profile, { apply: true, run: async () => ({ exitCode: 0, stdout: line('repaired') }) })).status, 'repaired');
  for (const result of [{ exitCode: 0, stdout: line('repaired') }, { exitCode: 0, timedOut: true, stdout: line('planned') },
    { exitCode: 0, stdout: line('planned') + line('planned') }, { exitCode: 0, stdout: 'secret stderr must not escape', stderr: 'PRIVATE' }]) {
    const value = await repairDomesticNginx(profile, { run: async () => result });
    assert.equal(value.status, 'unknown'); assert.equal(JSON.stringify(value).includes('PRIVATE'), false);
  }
});

test('actual Python transaction preserves immutable release bytes, plans without writes, and rolls back failures', async t => {
  const parent = path.resolve('.state'); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(path.join(parent, 'nginx-repair-test-'));
  t.after(async () => { assert.ok(directory.startsWith(parent + path.sep + 'nginx-repair-test-')); await rm(directory, { recursive: true, force: true }); });
  const e = settings(buildDomesticNginxRepairInvocation(profile));
  const names = ['wireguard.conf', 'nginx.conf', 'network-apply.sh', 'network-remove.sh', 'network-start.sh', 'network-stop.sh', 'network.service', 'server.crt', 'server.key', 'ca.crt', 'peer-sync.py', 'peer-policy.json', 'peer-base.conf', 'peer-watchdog.service'];
  const contents = Object.fromEntries(names.map(name => [name, name === 'nginx.conf' ? e.previous : name === 'peer-policy.json' ? JSON.stringify({ deploymentId: e.deploymentId, profileHash: e.profileHash }) : `owned fixture ${name}\n`]));
  const manifest = { schemaVersion: 1, deploymentId: e.deploymentId, interface: `qpl-${e.suffix.slice(0, 8)}-d`, domesticAddress: e.domesticAddress,
    clientSubnet: e.clientSubnet, wireguardPort: e.wireguardPort, publicPort: e.publicPort, hostname: e.hostname,
    domesticPublicKey: 'fixture', internalPublicKey: 'fixture', control: { unit: `qpjoy-${e.suffix}-peers.service`, fingerprint: 'fixture', sshUser: e.sshUser },
    files: names.map(name => ({ name, sha256: sha(contents[name]), mode: name.endsWith('.sh') ? '0700' : '0600' })) };
  const originalManifest = JSON.stringify(manifest, null, 2) + '\n', oldId = sha(originalManifest);
  const updated = structuredClone(manifest); updated.files.find(row => row.name === 'nginx.conf').sha256 = sha(e.desired);
  const expectedId = sha(JSON.stringify(updated, null, 2) + '\n');
  const harness = String.raw`
import sys,os,json,pathlib,types,stat,copy
request=json.load(sys.stdin);source=request['source'];base=pathlib.Path(request['directory'])
sys.modules['fcntl']=types.SimpleNamespace(LOCK_EX=2,LOCK_NB=4,flock=lambda *a:None)
if not hasattr(os,'O_NOFOLLOW'): os.O_NOFOLLOW=0
if not hasattr(os,'fchmod'): os.fchmod=lambda *args:None
os.geteuid=lambda:0
compile(source,'nginx-repair','exec')
original_lstat=pathlib.Path.lstat;original_readlink=os.readlink;links={}
def fake_lstat(path):
    if str(path) in links: return types.SimpleNamespace(st_mode=stat.S_IFLNK|0o777,st_uid=0)
    return original_lstat(path)
pathlib.Path.lstat=fake_lstat
os.readlink=lambda path: links[str(path)] if str(path) in links else original_readlink(path)
for scenario in ['plan','apply','health-failure','reload-failure','rollback-failure','interrupted','tampered','wrong-sums','foreign-nginx','pending','certificate']:
    root=base/scenario;root.mkdir();(root/'releases').mkdir();old=root/'releases'/request['oldId'];old.mkdir()
    e=copy.deepcopy(request['settings']);e['root']=str(root);e['apply']=scenario!='plan'
    n={'EXPECTED':e,'__name__':'fixture'};exec(source,n)
    for name,value in request['contents'].items(): (old/name).write_bytes(value.encode())
    (old/'manifest.json').write_bytes(request['manifest'].encode())
    rows=json.loads(request['manifest'])['files']
    sums=''.join(row['sha256']+'  '+row['name']+'\n' for row in rows)+request['oldId']+'  manifest.json\n'
    (old/'SHA256SUMS').write_bytes(sums.encode())
    (root/'owner').write_bytes(('QPJOY_DEPLOYMENT_V1:'+e['deploymentId']+'\n').encode());(root/'deploy.lock').write_bytes(b'')
    receipt={'schemaVersion':1,'deploymentId':e['deploymentId'],'releaseId':request['oldId'],'stage':'network-installed','h2iVerified':False}
    receipt_bytes=n['encoded'](receipt);(root/'receipt.json').write_bytes(receipt_bytes);links[str(root/'current')]=str(old)
    commands=[];reloads=[]
    # Fixture substitutes only Unix ownership/links and privileged OS operations.
    # Actual manifest parsing, hashing, copying, atomic file publication and rollback run below.
    n['directory']=lambda p,private=False:pathlib.Path(p)
    n['ancestors']=lambda p:None
    n['read_owned']=lambda p,mode=None:pathlib.Path(p).read_bytes()
    def trusted_link(p,target): assert links[str(p)]==str(target)
    n['trusted_link']=trusted_link
    n['switch_current']=lambda r,target:links.__setitem__(str(r/'current'),str(target))
    n['verify_links']=lambda *args:{'untouched-service':'123'}
    n['unchanged_services']=lambda before: n['require'](before=={'untouched-service':'123'})
    def command(args):
        commands.append(args)
        assert args[0] in ['/usr/bin/openssl','/usr/sbin/nginx','/usr/bin/systemctl']
        if args[0]=='/usr/bin/systemctl':
            assert args[1:]==['reload','nginx.service'];reloads.append(1)
            if scenario=='interrupted' and len(reloads)==1: n['interrupted'](15,None)
            if scenario=='reload-failure' and len(reloads)==1: raise ValueError('reload failed')
            if scenario=='rollback-failure' and len(reloads)==2: raise ValueError('rollback reload failed')
        if scenario=='certificate' and args[0]=='/usr/bin/openssl': raise ValueError('certificate missing SAN')
        return ''
    n['command']=command
    def health(r):
        if scenario in ['health-failure','rollback-failure']: raise ValueError('health failed')
    n['health']=health;n['time'].sleep=lambda x:None
    if scenario=='tampered': (old/'wireguard.conf').write_bytes(b'foreign')
    if scenario=='wrong-sums': (old/'SHA256SUMS').write_bytes(b'foreign')
    if scenario=='foreign-nginx':
        # A fully hashed, but non-template Nginx config must still be refused.
        m=json.loads(request['manifest']);data=b'events {}';(old/'nginx.conf').write_bytes(data)
        for row in m['files']:
            if row['name']=='nginx.conf': row['sha256']=n['digest'](data)
        raw=n['encoded'](m);foreign_id=n['digest'](raw);new=root/'releases'/foreign_id;old.rename(new);old=new
        (old/'manifest.json').write_bytes(raw);(old/'SHA256SUMS').write_bytes((''.join(row['sha256']+'  '+row['name']+'\n' for row in m['files'])+foreign_id+'  manifest.json\n').encode())
        links[str(root/'current')]=str(old);receipt['releaseId']=foreign_id;receipt_bytes=n['encoded'](receipt);(root/'receipt.json').write_bytes(receipt_bytes)
    if scenario=='pending': (root/'nginx-repair.json').write_text('{"status":"pending"}')
    old_bytes={p.name:p.read_bytes() for p in old.iterdir()};before={str(p.relative_to(root)):p.read_bytes() for p in root.rglob('*') if p.is_file()}
    status,previous,new_id,stage=n['repair']()
    assert {p.name:p.read_bytes() for p in old.iterdir()}==old_bytes,scenario
    if scenario=='plan':
        assert status=='planned' and previous==request['oldId'] and new_id==request['expectedId'],(status,stage)
        assert {str(p.relative_to(root)):p.read_bytes() for p in root.rglob('*') if p.is_file()}==before
        assert not reloads and links[str(root/'current')]==str(old)
    elif scenario=='apply':
        assert status=='repaired' and new_id==request['expectedId'],(status,stage)
        target=root/'releases'/new_id;assert links[str(root/'current')]==str(target)
        assert json.loads((root/'receipt.json').read_bytes())==dict(receipt,releaseId=new_id)
        for name,value in request['contents'].items(): assert (target/name).read_bytes()==(e['desired'] if name=='nginx.conf' else value).encode()
        _,new_manifest,data,modes=n['validate_release'](root,new_id)
        assert len(reloads)==1
        # Repeated apply verifies live state without another reload or changing receipts.
        count=len(reloads);assert n['repair']()[0]=='already-current';assert len(reloads)==count
    elif scenario in ['health-failure','reload-failure','rollback-failure','interrupted']:
        assert status==('rollback-failed' if scenario=='rollback-failure' else 'rolled-back'),(scenario,status,stage)
        assert links[str(root/'current')]==str(old) and (root/'receipt.json').read_bytes()==receipt_bytes
        assert len(reloads)==2
        assert json.loads((root/'nginx-repair.json').read_bytes())['status']==status
    else:
        assert status=='preflight-blocked',(scenario,status,stage)
        assert not reloads and links[str(root/'current')]==str(old)
        assert {str(p.relative_to(root)):p.read_bytes() for p in root.rglob('*') if p.is_file()}==before
# Exercise actual health assertions independently from transaction fault injection.
n={'EXPECTED':request['settings'],'__name__':'health_fixture'};exec(source,n)
for failure in ['none','body','admin','redirect']:
    def response(root,route):
        if route=='/': return 302,('/wrong/' if failure=='redirect' else '/admin/'),b''
        if route=='/bootstrap-healthz': return 200,None,(b'wrong' if failure=='body' else b'ok')
        return (502 if failure=='admin' else 200),None,b'admin'
    n['request']=response
    try: n['health'](base);passed=True
    except ValueError: passed=False
    assert passed==(failure=='none')
print('11 transaction scenarios and 4 HTTP verification scenarios passed')
`;
  const python = process.env.PEER_TEST_PYTHON ?? (process.platform === 'win32' ? path.resolve('.state/tools/python-3.13.11/runtime/python.exe') : 'python3');
  const result = spawnSync(python, ['-I', '-B', '-c', harness], { input: JSON.stringify({ source: NGINX_REPAIR_PROGRAM, settings: e, directory, contents, manifest: originalManifest, oldId, expectedId }),
    encoding: 'utf8', windowsHide: true, timeout: 20000 });
  assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /11 transaction scenarios/);
});
