import { createHash } from 'node:crypto';
import { validateProfile } from '../../launcher-bootstrap/src/profile.mjs';
import { buildSshInvocation, findTool } from '../../launcher-bootstrap/src/preflight.mjs';
import { serviceReservedPorts } from './service-rules.mjs';
import { runDomesticSsh } from './domestic-install.mjs';
import { NGINX_REPAIR_PROGRAM } from './domestic-nginx-repair.mjs';
import { SERVICES_DISPATCHER, SERVICES_EXECUTOR } from './domestic-services-controller.mjs';
import { publicCertificatePaths } from './domestic-certificate.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const invalid = () => Object.assign(new Error('Domestic 服务控制升级参数无效。'), { code: 'DOMESTIC_SERVICES_INSTALL_INVALID' });
const changedFiles = ['peer-sync.py', 'peer-sync-base.py', 'services-policy.json', 'services-sync.py', 'network-start.sh', 'network-stop.sh', 'manifest.json', 'SHA256SUMS'];

/** Administrator-only, one-time upgrade of the existing immutable owned release. Defaults to read-only planning. */
export function buildDomesticServicesControllerInvocation(input, { apply = false, sshPath = 'ssh', platform = process.platform } = {}) {
  const checked = validateProfile(input); if (!checked.valid || typeof apply !== 'boolean') throw invalid();
  const p = checked.profile, url = new URL(p.access.publicBaseUrl);
  if (p.domestic.runtime !== 'native' || p.internal.runtime !== 'native' || url.hostname.startsWith('[')) throw invalid();
  const suffix = hash(p.deploymentId).slice(0, 10), root = `/opt/qpjoy-launcher/${suffix}`;
  const settings = { schemaVersion: 1, apply, deploymentId: p.deploymentId, root, suffix, hostname: url.hostname, publicPort: Number(url.port || 443),
    internalAddress: p.network.internalAddress, domesticAddress: p.network.domesticAddress, clientSubnet: p.network.clientSubnet, wireguardPort: p.network.endpoint.port,
    profileHash: hash(JSON.stringify(p)), sshUser: p.domestic.ssh.user, site: p.network.site ?? null,
    publicHost: url.host, tlsName: `launcher.${p.access.dns.zone}`, reserved: serviceReservedPorts(p),
    dnsPort: p.internal.ports.dns,
    publicCertificate: publicCertificatePaths(p, root),
    dispatcher: SERVICES_DISPATCHER, executor: SERVICES_EXECUTOR, restoreCommand: `/usr/bin/python3 -I -B ${root}/current/services-sync.py --restore` };
  const program = `EXPECTED = __import__('json').loads(__import__('base64').b64decode('${Buffer.from(JSON.stringify(settings)).toString('base64')}'))\n${SERVICES_UPGRADE_PROGRAM}`;
  const script = 'set -eu\numask 077\nif [ "$(id -u)" = 0 ]; then exec /usr/bin/python3 -I -B -; fi\nexec sudo -n /usr/bin/python3 -I -B -\n';
  return { ...buildSshInvocation(p, { sshPath, platform }), input: `sh -c '${script.replaceAll("'", "'\\''")}' <<'QPJOY_SERVICES_UPGRADE'\n${program}\nQPJOY_SERVICES_UPGRADE\n`, timeoutMs: 120000, maxOutputBytes: 16384,
    deploymentId: p.deploymentId, remoteJournal: `${root}/services-controller-upgrade.json` };
}

export async function installDomesticServicesController(profile, { apply = false, signal, sshPath, run, sshPassword } = {}) {
  signal?.throwIfAborted();
  const executable = sshPath ?? (run || sshPassword ? 'ssh' : await findTool('ssh')); if (!executable) throw invalid();
  const invocation = buildDomesticServicesControllerInvocation(profile, { apply, sshPath: executable });
  const runner = run ?? (sshPassword ? request => import('./ssh-transport.mjs').then(module => module.runPasswordSsh(profile, request, sshPassword)) : runDomesticSsh);
  let result; try { result = await runner({ ...invocation, signal }); } catch { result = {}; }
  const base = { schemaVersion: 1, deploymentId: invocation.deploymentId, capability: 'services-v1', remoteJournal: invocation.remoteJournal };
  const rows = String(result.stdout ?? '').split(/\r?\n/).filter(line => line.startsWith('QPJOY_SERVICES_UPGRADE_V1|'));
  if (!result.error && !result.timedOut && !result.expired && !result.aborted && !result.outputLimited && rows.length === 1) {
    const [, deploymentId, status, oldReleaseId, releaseId, stage] = rows[0].split('|'), code = result.exitCode ?? result.code;
    if (deploymentId === base.deploymentId && /^[a-f0-9]{64}$/.test(oldReleaseId) && /^[a-f0-9]{64}$/.test(releaseId) && ['ownership','release-integrity','service-links','controller-materials','publish','initialize','commit','complete'].includes(stage)) {
      if (code === 0 && (apply ? ['installed','already-current'] : ['planned']).includes(status)) return { ...base, status, stage, oldReleaseId, releaseId, changedFiles: oldReleaseId === releaseId ? [] : changedFiles };
      if (Number.isInteger(code) && code !== 0 && ['preflight-blocked','rolled-back','rollback-failed'].includes(status)) return { ...base, status, stage, oldReleaseId, releaseId };
    }
  }
  return { ...base, status: 'unknown', retryRequiresRemoteReceipt: true };
}

// The same strict immutable-release/owner/link audit used by the narrow nginx repair.
// No nginx repair logic or caller-supplied script is included in this executor.
export const SERVICES_UPGRADE_PROGRAM = NGINX_REPAIR_PROGRAM.slice(0, NGINX_REPAIR_PROGRAM.indexOf('\ndef request(')) + String.raw`

def materials(manifest,contents):
    e=EXPECTED;peer=decoded(contents['peer-policy.json']);suffix=e['suffix'];root=e['root'];iface='qpl-'+suffix[:8]+'-d'
    require(peer['root']==root and peer['interface']==iface and peer['sshUser']==e['sshUser'] and peer['gateChain']=='QPL'+suffix+'DG' and peer['forwardChain']=='QPL'+suffix+'DFW')
    present='services-policy.json' in contents
    base=contents['peer-sync-base.py'] if present else contents['peer-sync.py']
    policy={'schemaVersion':1,'capability':'services-v1','deploymentId':e['deploymentId'],'profileHash':e['profileHash'],
        'root':root,'suffix':suffix,'interface':iface,'siteInterface':'qpo-'+suffix if e['site'] else iface,
        'internalAddress':e['internalAddress'],'domesticAddress':e['domesticAddress'],'clientSubnet':e['clientSubnet'],'dnsPort':e['dnsPort'],'serviceAccess':'published-services','publicHostname':e['hostname'],'publicHost':e['publicHost'],'tlsName':e['tlsName'],'publicCertificate':e['publicCertificate'],
        'reserved':e['reserved'],'natPosition':2 if peer.get('dnsForwarding') else 1,'peerBaseHash':digest(base),'peerGate':{'chain':peer['gateChain'],'forward':peer['forwardChain'],'comment':peer['gateComment']}}
    extra={'peer-sync-base.py':base,'services-policy.json':encoded(policy),'services-sync.py':e['executor'].encode()}
    new=dict(contents)
    if present:
        require(contents['peer-sync.py']==e['dispatcher'].encode())
        existing=decoded(contents['services-policy.json'])
        additions={'publicCertificate','clientSubnet','dnsPort','serviceAccess'}
        require({key:value for key,value in existing.items() if key not in additions}=={key:value for key,value in policy.items() if key not in additions})
        require(all(existing.get(key,policy[key])==policy[key] for key in additions))
        require(existing.get('publicCertificate',e['publicCertificate'])==e['publicCertificate'])
        require(contents['network-start.sh'].endswith((e['restoreCommand']+'\n').encode()))
        new.update(extra)
    else:
        require(not any(name.startswith('services-') or name=='peer-sync-base.py' for name in contents))
        require(b'services-sync.py' not in contents['network-start.sh'])
        new['network-start.sh']=contents['network-start.sh']+(e['restoreCommand']+'\n').encode()
        new['peer-sync.py']=e['dispatcher'].encode();new.update(extra)
    guard=e['restoreCommand'].replace('--restore','--guard')+'\n';block=e['restoreCommand'].replace('--restore','--block')+'\n'
    start=new['network-start.sh'].decode();stop=new['network-stop.sh'].decode();apply="/bin/sh '"+root+"/current/network-apply.sh'\n"
    require(start.count(apply)==1 and stop.startswith('#!/bin/sh\nset -eu\n'))
    if guard not in start: start=start.replace(apply,guard+apply)
    else: require(start.count(guard)==1 and guard+apply in start)
    if block not in stop: stop=stop.replace('set -eu\n','set -eu\n'+block,1)
    else: require(stop.count(block)==1 and stop.startswith('#!/bin/sh\nset -eu\n'+block))
    new['network-start.sh']=start.encode();new['network-stop.sh']=stop.encode()
    for name in ['peer-sync.py','peer-sync-base.py','services-sync.py']: compile(new[name],name,'exec')
    updated=decoded(encoded(manifest))
    for row in updated['files']: row['sha256']=digest(new[row['name']])
    for name in extra:
        if name not in contents: updated['files'].append({'name':name,'sha256':digest(new[name]),'mode':'0600'})
    raw=encoded(updated);return updated,new,raw,digest(raw)

def service_state(root):
    state=root/'services'
    if state.exists() or state.is_symlink():
        directory(state,True);require(read_owned(state/'owner',0o600)==('QPJOY_SERVICES_V1:'+EXPECTED['deploymentId']+'\n').encode())
        directory(state/'tasks',True);directory(state/'releases',True)
        require(not (state/'pending.json').exists() and not (state/'pending.json').is_symlink())
    else: require(not pathlib.Path('/etc/nginx/conf.d/qpjoy-'+EXPECTED['suffix']+'-services.conf').exists() and not pathlib.Path('/etc/nginx/conf.d/qpjoy-'+EXPECTED['suffix']+'-services.conf').is_symlink())

def service_upgrade(root,release):
    # The new fixed reader verifies both prior v1 and current v2 service bytes.
    # It never executes caller-supplied code or changes firewall/tunnel state.
    module={'__name__':'qpjoy_upgrade_services','__file__':str(release/'services-sync.py')}
    exec(EXPECTED['executor'],module)
    state_file=root/'services'/'state.json'
    if not state_file.exists(): return module,None,None,None
    raw=read_owned(state_file,0o600);p=module['policy']();state,config=module['load_state'](p)
    module['peer_gate'](p);module['check_hooks'](config)
    if state.get('rendererVersion')==3: module['check_access'](p,state,config)
    return module,raw,state,config

def publish_controller(root,manifest,contents,modes):
    updated,new,raw,new_id=materials(manifest,contents);target=root/'releases'/new_id
    if target.exists() or target.is_symlink():
        _,existing,found,_=validate_release(root,new_id);require(encoded(existing)==raw and found==new);return target,new_id
    stage=pathlib.Path(tempfile.mkdtemp(prefix='.services-controller-',dir=root));os.chmod(stage,0o700)
    try:
        for name,value in new.items():
            path=stage/name;path.parent.mkdir(mode=0o700,parents=True,exist_ok=True);atomic_file(path,value,modes.get(name,0o600))
        atomic_file(stage/'manifest.json',raw)
        atomic_file(stage/'SHA256SUMS',(''.join(row['sha256']+'  '+row['name']+'\n' for row in updated['files'])+new_id+'  manifest.json\n').encode())
        os.rename(stage,target);_,_,verified,_=validate_release(root,new_id);require(verified==new);return target,new_id
    finally:
        if stage.exists(): shutil.rmtree(stage)

def install():
    e=EXPECTED;root=pathlib.Path(e['root']);old_id='0'*64;new_id=old_id;changed=False;lock=None;stage='ownership';service_changed=False
    try:
        require(os.geteuid()==0);ancestors(root);directory(root,True);directory(root/'releases',True)
        require(read_owned(root/'owner',0o600)==('QPJOY_DEPLOYMENT_V1:'+e['deploymentId']+'\n').encode())
        read_owned(root/'deploy.lock',0o600);lock=os.open(root/'deploy.lock',os.O_RDWR|os.O_NOFOLLOW);fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        current=root/'current';link=current.lstat();require(stat.S_ISLNK(link.st_mode) and link.st_uid==0)
        old=pathlib.Path(os.readlink(current));require(old.parent==root/'releases');old_id=old.name;new_id=old_id
        stage='release-integrity';old,manifest,contents,modes=validate_release(root,old_id);trusted_link(current,old)
        old_receipt=read_owned(root/'receipt.json',0o600);receipt=decoded(old_receipt)
        require(receipt['schemaVersion']==1 and receipt['deploymentId']==e['deploymentId'] and receipt['releaseId']==old_id and receipt['stage']=='network-installed')
        journal=root/'services-controller-upgrade.json'
        if journal.exists() or journal.is_symlink(): require(decoded(read_owned(journal,0o600)).get('status') in ['installed','already-current','rolled-back','preflight-blocked'])
        stage='service-links';before=verify_links(root,manifest,contents);service_state(root)
        stage='controller-materials';new_id=materials(manifest,contents)[3]
        services,service_raw,service_before,service_config=service_upgrade(root,old)
        if not e['apply']: return 'planned',old_id,new_id,'complete'
        if old_id==new_id:
            # Does not replay firewall changes for an already installed controller.
            require((root/'services').exists());unchanged_services(before);return 'already-current',old_id,new_id,'complete'
        if service_before is None: require(not (root/'services'/'current').exists() and not (root/'services'/'current').is_symlink())
        stage='publish';target,new_id=publish_controller(root,manifest,contents,modes)
        record={'schemaVersion':1,'deploymentId':e['deploymentId'],'oldReleaseId':old_id,'releaseId':new_id,'status':'pending',
            'previousServiceState':service_before};atomic_file(journal,encoded(record))
        trusted_link(current,old);changed=True;switch_current(root,target)
        stage='initialize'
        if service_before is None: command(['/usr/bin/python3','-I','-B',str(target/'services-sync.py'),'--restore'])
        elif service_before.get('rendererVersion')!=3:
            p=services['policy']();desired=services['render'](p,service_before['services'],service_before['generation'])
            previous_target=services['state_target'](service_before);service_changed=True
            services['block_access'](p);services['ensure_access_guard'](p)
            services['create_chains'](desired)
            published=services['publish'](service_before,desired)
            services['trusted_link'](root/'services'/'current',previous_target)
            services['switch'](root/'services'/'current',published)
            command(['/usr/sbin/nginx','-t']);command(['/usr/bin/systemctl','reload','nginx.service'])
            services['detach'](service_config);services['unblock_access'](p);services['attach'](p,desired);services['check_hooks'](desired)
            services['atomic'](root/'services'/'state.json',services['compact']({**service_before,'rendererVersion':3}).encode())
            services['load_state'](p)
            active={'__name__':'qpjoy_access_check','__file__':str(target/'services-sync.py')};exec(e['executor'],active)
            active_policy=active['policy']();active_state,active_config=active['load_state'](active_policy)
            active['peer_gate'](active_policy);active['check_hooks'](active_config);active['check_access'](active_policy,active_state,active_config)
        service_state(root);unchanged_services(before);trusted_link(current,target)
        stage='commit';new_receipt=dict(receipt);new_receipt['releaseId']=new_id;atomic_file(root/'receipt.json',encoded(new_receipt))
        record['status']='installed';atomic_file(journal,encoded(record));return 'installed',old_id,new_id,'complete'
    except Exception:
        outcome='preflight-blocked'
        if changed:
            outcome='rollback-failed'
            try:
                if service_changed:
                    services['block_access'](p)
                    services['detach'](desired)
                    services['switch'](root/'services'/'current',previous_target)
                    services['atomic'](root/'services'/'state.json',service_raw)
                    # Retain the fixed deny tail even after reverting the old
                    # public service hooks. This keeps the upgrade retryable
                    # without restoring legacy broad client reachability.
                    services['detach'](service_config)
                    services['unblock_access'](p);services['attach'](p,service_config)
                trusted_link(root/'current',root/'releases'/new_id);switch_current(root,old);atomic_file(root/'receipt.json',old_receipt)
                if service_changed: command(['/usr/sbin/nginx','-t']);command(['/usr/bin/systemctl','reload','nginx.service'])
                unchanged_services(before);outcome='rolled-back'
            except Exception: pass
            try: atomic_file(root/'services-controller-upgrade.json',encoded({'schemaVersion':1,'deploymentId':e['deploymentId'],'oldReleaseId':old_id,'releaseId':new_id,'status':outcome,'stage':stage}))
            except Exception: outcome='rollback-failed'
        return outcome,old_id,new_id,stage
    finally:
        if lock is not None: os.close(lock)
if __name__=='__main__':
    for name in ['SIGTERM','SIGHUP','SIGINT']:
        value=getattr(signal,name,None)
        if value is not None: signal.signal(value,interrupted)
    status,old_id,new_id,stage=install()
    print('QPJOY_SERVICES_UPGRADE_V1|'+EXPECTED['deploymentId']+'|'+status+'|'+old_id+'|'+new_id+'|'+stage)
    sys.exit(0 if status in ['planned','installed','already-current'] else 2)
`;
