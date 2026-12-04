import { createHash } from 'node:crypto';
import { validateProfile } from '../../launcher-bootstrap/src/profile.mjs';
import { renderDomesticNginxConfig } from '../../launcher-bootstrap/src/network-config.mjs';
import { buildSshInvocation, findTool } from '../../launcher-bootstrap/src/preflight.mjs';
import { runDomesticSsh } from './domestic-install.mjs';
import { domesticCertificatePlan, publicCertificatePaths } from './domestic-certificate.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const fail = message => Object.assign(new Error(message), { code: 'NGINX_REPAIR_INVALID' });

/** Only the known IP-name/root-route repair; no supplied files, paths or commands. */
export function buildDomesticNginxRepairInvocation(input, { apply = false, sshPath = 'ssh', platform = process.platform } = {}) {
  if (typeof apply !== 'boolean') throw fail('apply 必须明确为布尔值。');
  const checked = validateProfile(input);
  if (!checked.valid) throw fail('部署配置无效。');
  const profile = checked.profile, origin = new URL(profile.access.publicBaseUrl);
  if (profile.domestic.runtime !== 'native' || profile.internal.runtime !== 'native' || origin.hostname.startsWith('[')) throw fail('仅支持已有原生 IPv4/域名部署。');
  const suffix = hash(profile.deploymentId).slice(0, 10), root = `/opt/qpjoy-launcher/${suffix}`, current = `${root}/current`;
  const certificate = domesticCertificatePlan(profile);
  const desired = renderDomesticNginxConfig(profile, { ...publicCertificatePaths(profile, root), trustedCertificateFile: `${current}/ca.crt` }) + (certificate?.nginx ?? '');
  const beforeHttp = desired.replace(/^    error_page 497 =308 .*;\n/m, '')
    .replace(/    location = \/native-pairing\/exchange \{[\s\S]*?\n    \}\n/, '');
  const previous = beforeHttp.replaceAll(`proxy_ssl_name "launcher.${profile.access.dns.zone}";`, `proxy_ssl_name "${origin.hostname}";`)
    .replace('    location = / { return 302 /admin/; }\n', '');
  const settings = { schemaVersion: 1, apply, deploymentId: profile.deploymentId, root, suffix,
    hostname: origin.hostname, publicOrigin: origin.origin, publicHost: origin.host, publicPort: Number(origin.port || 443),
    upstreamName: `launcher.${profile.access.dns.zone}`, internalAddress: profile.network.internalAddress,
    domesticAddress: profile.network.domesticAddress, clientSubnet: profile.network.clientSubnet, wireguardPort: profile.network.endpoint.port,
    profileHash: hash(JSON.stringify(profile)), sshUser: profile.domestic.ssh.user, site: profile.network.site ?? null, desired, previous,
    beforeHttp, publicCertificate: certificate ? publicCertificatePaths(profile, root) : null };
  const program = `EXPECTED = __import__('json').loads(__import__('base64').b64decode('${Buffer.from(JSON.stringify(settings)).toString('base64')}'))\n${NGINX_REPAIR_PROGRAM}`;
  const script = `set -eu\numask 077\nif [ "$(id -u)" = 0 ]; then exec /usr/bin/python3 -I -B -; fi\nexec sudo -n /usr/bin/python3 -I -B -\n`;
  // A fixed heredoc supplies Python to the selected root/sudo path; secrets never enter arguments.
  return { ...buildSshInvocation(profile, { sshPath, platform }), input: `sh -c '${script.replaceAll("'", "'\\''")}' <<'QPJOY_NGINX_REPAIR'\n${program}\nQPJOY_NGINX_REPAIR\n`,
    timeoutMs: 120000, maxOutputBytes: 16384, deploymentId: profile.deploymentId, remoteReceipt: `${root}/receipt.json`, remoteJournal: `${root}/nginx-repair.json` };
}

export async function repairDomesticNginx(profile, { apply = false, signal, sshPath, run, sshPassword } = {}) {
  signal?.throwIfAborted();
  const executable = sshPath ?? (run || sshPassword ? 'ssh' : await findTool('ssh'));
  if (!executable) throw fail('未找到 SSH 程序。');
  const invocation = buildDomesticNginxRepairInvocation(profile, { apply, sshPath: executable });
  const runner = run ?? (sshPassword ? request => import('./ssh-transport.mjs').then(module => module.runPasswordSsh(profile, request, sshPassword)) : runDomesticSsh);
  let result; try { result = await runner({ ...invocation, signal }); } catch { result = {}; }
  const base = { schemaVersion: 1, deploymentId: invocation.deploymentId, remoteReceipt: invocation.remoteReceipt, remoteJournal: invocation.remoteJournal, h2iVerified: false };
  const lines = String(result.stdout ?? '').split(/\r?\n/).filter(line => line.startsWith('QPJOY_NGINX_REPAIR_V1|'));
  if (!result.error && !result.timedOut && !result.expired && !result.aborted && !result.outputLimited && lines.length === 1) {
    const [, deploymentId, status, oldReleaseId, releaseId, stage] = lines[0].split('|');
    if (deploymentId === base.deploymentId && /^[a-f0-9]{64}$/.test(oldReleaseId) && /^[a-f0-9]{64}$/.test(releaseId)) {
      const code = result.exitCode ?? result.code;
      const detail = ['ownership', 'release-integrity', 'service-links', 'tls-identity', 'nginx-configuration', 'publish', 'reload', 'health', 'commit', 'complete'].includes(stage) ? { stage } : {};
      if (code === 0 && (apply ? ['repaired', 'already-current'] : ['planned']).includes(status)) return { ...base, ...detail, status, oldReleaseId, releaseId,
        changedFiles: releaseId === oldReleaseId ? [] : ['nginx.conf', 'manifest.json', 'SHA256SUMS'] };
      if (Number.isInteger(code) && code !== 0 && ['preflight-blocked', 'rolled-back', 'rollback-failed'].includes(status)) return { ...base, ...detail, status, oldReleaseId, releaseId };
    }
  }
  return { ...base, status: 'unknown', retryRequiresRemoteReceipt: true };
}

export const NGINX_REPAIR_PROGRAM = String.raw`
import os,sys,stat,json,hashlib,pathlib,fcntl,subprocess,socket,ssl,http.client,tempfile,time,shutil,re,signal

def interrupted(signum,frame): raise InterruptedError('repair-interrupted')

def digest(value): return hashlib.sha256(value).hexdigest()
def encoded(value): return (json.dumps(value,ensure_ascii=False,indent=2)+'\n').encode()
def require(value):
    if not value: raise ValueError('unsafe-or-unexpected-state')
def unique(pairs):
    result={}
    for key,value in pairs:
        require(key not in result);result[key]=value
    return result
def decoded(value): return json.loads(value,object_pairs_hook=unique)
def directory(path,private=False):
    path=pathlib.Path(path);info=path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid==0 and not info.st_mode&0o022)
    if private: require(stat.S_IMODE(info.st_mode)==0o700)
    return path
def ancestors(path):
    path=pathlib.Path(path)
    for item in reversed([path,*path.parents]): directory(item)
def read_owned(path,mode=None):
    path=pathlib.Path(path);ancestors(path.parent);before=path.lstat()
    require(stat.S_ISREG(before.st_mode) and before.st_uid==0 and before.st_gid==0 and before.st_nlink==1 and not before.st_mode&0o022 and before.st_size<=2097152)
    if mode is not None: require(stat.S_IMODE(before.st_mode)==mode)
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW)
    with os.fdopen(fd,'rb') as handle:
        after=os.fstat(handle.fileno());require((before.st_dev,before.st_ino)==(after.st_dev,after.st_ino));value=handle.read(2097153)
    require(len(value)<=2097152);return value
def trusted_link(path,target):
    path=pathlib.Path(path);ancestors(path.parent);info=path.lstat()
    require(stat.S_ISLNK(info.st_mode) and info.st_uid==0 and os.readlink(path)==str(target))
def atomic_file(path,value,mode=0o600):
    path=pathlib.Path(path);directory(path.parent)
    if path.exists() or path.is_symlink(): read_owned(path)
    fd,name=tempfile.mkstemp(prefix='.nginx-repair-',dir=path.parent)
    try:
        with os.fdopen(fd,'wb') as handle: os.fchmod(handle.fileno(),mode);handle.write(value);handle.flush();os.fsync(handle.fileno())
        os.replace(name,path)
    finally:
        if os.path.exists(name): os.unlink(name)
def switch_current(root,target):
    fd,name=tempfile.mkstemp(prefix='.nginx-current-',dir=root);os.close(fd);os.unlink(name)
    try: os.symlink(str(target),name);os.replace(name,root/'current')
    finally:
        if os.path.lexists(name): os.unlink(name)
def command(args):
    result=subprocess.run(args,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=15,env={'PATH':'/usr/sbin:/usr/bin:/sbin:/bin','LC_ALL':'C'},check=False)
    require(result.returncode==0 and len(result.stdout)+len(result.stderr)<=1048576)
    return result.stdout.decode('utf8','strict').strip()
def valid_name(name):
    return isinstance(name,str) and len(name)<180 and bool(re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]*(?:/[A-Za-z0-9][A-Za-z0-9._-]*)?',name)) and all(part not in ['.','..'] for part in name.split('/'))
def validate_release(root,release_id):
    require(bool(re.fullmatch('[a-f0-9]{64}',release_id)))
    release=directory(root/'releases'/release_id,True)
    raw=read_owned(release/'manifest.json',0o600);require(digest(raw)==release_id)
    manifest=decoded(raw);e=EXPECTED
    require(manifest['schemaVersion']==1 and manifest['deploymentId']==e['deploymentId'] and manifest['hostname']==e['hostname'] and manifest['publicPort']==e['publicPort'])
    require(manifest['domesticAddress']==e['domesticAddress'] and manifest['clientSubnet']==e['clientSubnet'] and manifest['wireguardPort']==e['wireguardPort'])
    require(manifest['interface']=='qpl-'+e['suffix'][:8]+'-d')
    require(manifest.get('control') and manifest['control']['unit']=='qpjoy-'+e['suffix']+'-peers.service' and manifest['control']['sshUser']==e['sshUser'])
    site=manifest.get('siteBackhaul')
    require(bool(site)==bool(e['site']))
    if site: require(site['driver']=='openvpn' and site['port']==e['site']['port'] and site['transport']==e['site']['transport'] and site['internalAddress']==e['internalAddress'] and site['unit']=='qpjoy-'+e['suffix']+'-openvpn.service')
    rows=manifest['files'];require(isinstance(rows,list) and 10<=len(rows)<=40)
    contents={};modes={};total=0
    for row in rows:
        require(set(row)=={'name','sha256','mode'} and valid_name(row['name']) and row['name'] not in contents and row['name'] not in ['manifest.json','SHA256SUMS'])
        require(row['mode'] in ['0600','0700'])
        name=row['name'];value=read_owned(release/name,int(row['mode'],8));require(digest(value)==row['sha256'])
        contents[name]=value;modes[name]=int(row['mode'],8);total+=len(value)
    require(total<=8388608 and {'nginx.conf','wireguard.conf','server.crt','server.key','ca.crt','peer-sync.py','peer-policy.json','peer-base.conf','peer-watchdog.service','network.service'}<=contents.keys())
    found=set()
    for parent,dirs,files in os.walk(release,followlinks=False):
        for name in dirs: directory(pathlib.Path(parent)/name,True)
        for name in files: found.add(str((pathlib.Path(parent)/name).relative_to(release)))
    require(found==set(contents)|{'manifest.json','SHA256SUMS'})
    sums=''.join(row['sha256']+'  '+row['name']+'\n' for row in rows)+release_id+'  manifest.json\n'
    require(read_owned(release/'SHA256SUMS',0o600)==sums.encode())
    policy=decoded(contents['peer-policy.json']);require(policy['deploymentId']==e['deploymentId'] and policy['profileHash']==e['profileHash'])
    return release,manifest,contents,modes
def verify_links(root,manifest,contents):
    suffix=EXPECTED['suffix'];current=root/'current'
    trusted_link('/etc/nginx/conf.d/qpjoy-'+suffix+'.conf',current/'nginx.conf')
    units={'qpjoy-'+suffix+'-network.service':'network.service',manifest['control']['unit']:'peer-watchdog.service'}
    if manifest.get('siteBackhaul'): units[manifest['siteBackhaul']['unit']]='openvpn.service'
    for unit,name in units.items():
        link='/etc/systemd/system/'+unit;trusted_link(link,current/name)
        fragment=command(['/usr/bin/systemctl','show','-p','FragmentPath','--value',unit])
        require(fragment in [link,str(current/name)])
        require(command(['/usr/bin/systemctl','show','-p','DropInPaths','--value',unit])=='')
    if EXPECTED['sshUser']!='root': trusted_link('/etc/sudoers.d/qpjoy-'+suffix+'-peers',current/'peer-sudoers.conf')
    wg=pathlib.Path('/etc/wireguard/'+manifest['interface']+'.conf')
    if wg.is_symlink(): trusted_link(wg,current/'wireguard.conf');require(read_owned(wg.resolve(),0o600)==contents['wireguard.conf'])
    else: require(read_owned(wg,0o600)==contents['wireguard.conf'])
    units['wg-quick@'+manifest['interface']+'.service']=None
    before={}
    for unit in units:
        require(command(['/usr/bin/systemctl','is-active',unit])=='active')
        before[unit]=command(['/usr/bin/systemctl','show','-p','MainPID','--value',unit])
    require(command(['/usr/bin/systemctl','is-active','nginx.service'])=='active')
    return before
def unchanged_services(before):
    for unit,pid in before.items():
        require(command(['/usr/bin/systemctl','is-active',unit])=='active')
        require(command(['/usr/bin/systemctl','show','-p','MainPID','--value',unit])==pid)
def request(root,route):
    e=EXPECTED;current=(root/'current').resolve();context=ssl.create_default_context() if e.get('publicCertificate') else ssl.create_default_context(cadata=read_owned(current/'ca.crt').decode())
    # Resolve current explicitly after checking its exact owned target in the caller.
    sock=socket.create_connection(('127.0.0.1',e['publicPort']),timeout=8)
    try:
        tls=context.wrap_socket(sock,server_hostname=e['hostname'])
        certificate=pathlib.Path(e['publicCertificate']['certificateFile']).resolve() if e.get('publicCertificate') else current/'server.crt'
        leaf=read_owned(certificate).decode().split('-----END CERTIFICATE-----')[0]+'-----END CERTIFICATE-----'
        require(tls.getpeercert(binary_form=True)==ssl.PEM_cert_to_DER_cert(leaf))
        connection=http.client.HTTPConnection('127.0.0.1',e['publicPort'],timeout=8);connection.sock=tls
        connection.request('GET',route,headers={'Host':e['publicHost'],'Connection':'close'})
        response=connection.getresponse();body=response.read(65537);require(len(body)<=65536);result=(response.status,response.getheader('Location'),body);connection.close();return result
    finally: sock.close()
def health(root):
    status,location,_=request(root,'/');require(status==302 and location in ['/admin/',EXPECTED['publicOrigin']+'/admin/'])
    status,_,body=request(root,'/bootstrap-healthz');require(status==200 and body==b'ok')
    require(request(root,'/admin/')[0]==200)
def upgrade(manifest,contents):
    updated=decoded(encoded(manifest));new_contents=dict(contents);new_contents['nginx.conf']=EXPECTED['desired'].encode()
    for row in updated['files']:
        if row['name']=='nginx.conf': row['sha256']=digest(new_contents['nginx.conf'])
    raw=encoded(updated);return updated,new_contents,raw,digest(raw)
def publish(root,old,manifest,contents,modes):
    updated,new_contents,raw,new_id=upgrade(manifest,contents);target=root/'releases'/new_id
    if target.exists() or target.is_symlink():
        _,existing,data,_=validate_release(root,new_id);require(encoded(existing)==raw and data==new_contents);return target,new_id
    stage=pathlib.Path(tempfile.mkdtemp(prefix='.nginx-release-',dir=root));os.chmod(stage,0o700)
    try:
        for name,value in new_contents.items():
            path=stage/name;path.parent.mkdir(mode=0o700,parents=True,exist_ok=True);atomic_file(path,value,modes[name])
        atomic_file(stage/'manifest.json',raw)
        sums=''.join(row['sha256']+'  '+row['name']+'\n' for row in updated['files'])+new_id+'  manifest.json\n'
        atomic_file(stage/'SHA256SUMS',sums.encode());os.rename(stage,target)
        _,_,verified,_=validate_release(root,new_id);require(verified==new_contents)
        return target,new_id
    finally:
        if stage.exists(): shutil.rmtree(stage)
def repair():
    e=EXPECTED;root=pathlib.Path(e['root']);old_id='0'*64;new_id=old_id;changed=False;old_receipt=None;lock=None;old=None;stage='ownership'
    try:
        require(os.geteuid()==0);ancestors(root);directory(root,True);directory(root/'releases',True)
        require(read_owned(root/'owner',0o600)==('QPJOY_DEPLOYMENT_V1:'+e['deploymentId']+'\n').encode())
        read_owned(root/'deploy.lock',0o600);lock=os.open(root/'deploy.lock',os.O_RDWR|os.O_NOFOLLOW);fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        current=root/'current';link=current.lstat();require(stat.S_ISLNK(link.st_mode) and link.st_uid==0)
        old=pathlib.Path(os.readlink(current));require(old.parent==root/'releases');old_id=old.name;new_id=old_id
        stage='release-integrity';old,manifest,contents,modes=validate_release(root,old_id);trusted_link(current,old)
        old_receipt=read_owned(root/'receipt.json',0o600);receipt=decoded(old_receipt)
        require(receipt['schemaVersion']==1 and receipt['deploymentId']==e['deploymentId'] and receipt['releaseId']==old_id and receipt['stage']=='network-installed')
        journal=root/'nginx-repair.json'
        if journal.exists() or journal.is_symlink(): require(decoded(read_owned(journal,0o600)).get('status') in ['repaired','already-current','rolled-back','preflight-blocked'])
        stage='service-links';before=verify_links(root,manifest,contents)
        old_nginx=contents['nginx.conf'].decode();require(old_nginx in [e['previous'],e['desired'],e.get('beforeHttp')])
        stage='tls-identity';command(['/usr/bin/openssl','verify','-CAfile',str(old/'ca.crt'),'-purpose','sslserver','-verify_hostname',e['upstreamName'],str(old/'server.crt')])
        stage='nginx-configuration';command(['/usr/sbin/nginx','-t'])
        if not e['apply']:
            new_id=upgrade(manifest,contents)[3]
            return 'planned',old_id,new_id,'complete'
        if old_nginx==e['desired']:
            stage='health';health(root);unchanged_services(before);return 'already-current',old_id,old_id,'complete'
        stage='publish';target,new_id=publish(root,old,manifest,contents,modes)
        record={'schemaVersion':1,'deploymentId':e['deploymentId'],'oldReleaseId':old_id,'releaseId':new_id,'status':'pending','startedAt':time.time()}
        atomic_file(journal,encoded(record))
        trusted_link(current,old);changed=True;switch_current(root,target)
        stage='nginx-configuration';command(['/usr/sbin/nginx','-t']);stage='reload';command(['/usr/bin/systemctl','reload','nginx.service'])
        stage='health'
        healthy=False
        for attempt in range(4):
            try: health(root);healthy=True;break
            except Exception:
                if attempt<3: time.sleep(.5)
        require(healthy);unchanged_services(before);trusted_link(current,target)
        stage='commit';new_receipt=dict(receipt);new_receipt['releaseId']=new_id;atomic_file(root/'receipt.json',encoded(new_receipt))
        record['status']='repaired';record['finishedAt']=time.time();atomic_file(journal,encoded(record))
        return 'repaired',old_id,new_id,'complete'
    except Exception:
        outcome='preflight-blocked'
        if changed:
            outcome='rollback-failed'
            try:
                trusted_link(root/'current',root/'releases'/new_id);switch_current(root,old)
                atomic_file(root/'receipt.json',old_receipt)
                command(['/usr/sbin/nginx','-t']);command(['/usr/bin/systemctl','reload','nginx.service'])
                trusted_link(root/'current',old);unchanged_services(before);outcome='rolled-back'
            except Exception: pass
            try: atomic_file(root/'nginx-repair.json',encoded({'schemaVersion':1,'deploymentId':e['deploymentId'],'oldReleaseId':old_id,'releaseId':new_id,'status':outcome,'stage':stage,'finishedAt':time.time()}))
            except Exception: outcome='rollback-failed'
        return outcome,old_id,new_id,stage
    finally:
        if lock is not None: os.close(lock)
if __name__=='__main__':
    for name in ['SIGTERM','SIGHUP','SIGINT']:
        signum=getattr(signal,name,None)
        if signum is not None: signal.signal(signum,interrupted)
    status,old_id,new_id,stage=repair()
    print('QPJOY_NGINX_REPAIR_V1|'+EXPECTED['deploymentId']+'|'+status+'|'+old_id+'|'+new_id+'|'+stage)
    sys.exit(0 if status in ['planned','repaired','already-current'] else 2)
`;
