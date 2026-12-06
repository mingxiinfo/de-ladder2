import { createHash } from 'node:crypto';
import { validateProfile } from '../../launcher-bootstrap/src/profile.mjs';
import { serviceReservedPorts } from './service-rules.mjs';
import { publicCertificatePaths } from './domestic-certificate.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const invalid = () => Object.assign(new Error('Domestic 服务控制器材料无效。'), { code: 'DOMESTIC_SERVICES_INVALID' });

/** Enriches the existing forced-command release without changing its key or sudo authorization. */
export function renderDomesticServicesControl(input, controlFiles) {
  const checked = validateProfile(input); if (!checked.valid || !Array.isArray(controlFiles)) throw invalid();
  const profile = checked.profile, suffix = hash(profile.deploymentId).slice(0, 10), root = `/opt/qpjoy-launcher/${suffix}`;
  const peer = controlFiles.find(file => file.name === 'peer-sync.py'), peerPolicy = controlFiles.find(file => file.name === 'peer-policy.json');
  if (!peer || !peerPolicy || controlFiles.some(file => file.name.startsWith('services-') || file.name === 'peer-sync-base.py')) throw invalid();
  const existing = JSON.parse(peerPolicy.content);
  if (existing.root !== root || existing.deploymentId !== profile.deploymentId || existing.profileHash !== hash(JSON.stringify(profile))) throw invalid();
  const url = new URL(profile.access.publicBaseUrl), iface = `qpl-${suffix.slice(0, 8)}-d`;
  const policy = { schemaVersion: 1, capability: 'services-v1', deploymentId: profile.deploymentId, profileHash: existing.profileHash,
    root, suffix, interface: iface, siteInterface: profile.network.site ? `qpo-${suffix}` : iface,
    internalAddress: profile.network.internalAddress, domesticAddress: profile.network.domesticAddress,
    clientSubnet: profile.network.clientSubnet, dnsPort: profile.internal.ports.dns, serviceAccess: 'published-services',
    publicHostname: url.hostname, publicHost: url.host, tlsName: `launcher.${profile.access.dns.zone}`,
    publicCertificate: publicCertificatePaths(profile, root),
    reserved: serviceReservedPorts(profile), natPosition: existing.dnsForwarding ? 2 : 1, peerBaseHash: hash(peer.content), peerGate: { chain: existing.gateChain, forward: existing.forwardChain, comment: existing.gateComment } };
  return { capability: 'services-v1', guardCommand: `/usr/bin/python3 -I -B ${root}/current/services-sync.py --guard`, blockCommand: `/usr/bin/python3 -I -B ${root}/current/services-sync.py --block`, restoreCommand: `/usr/bin/python3 -I -B ${root}/current/services-sync.py --restore`,
    files: [...controlFiles.map(file => file.name === 'peer-sync.py' ? { ...file, content: SERVICES_DISPATCHER } : { ...file }),
      { name: 'peer-sync-base.py', content: peer.content, mode: '0600' },
      { name: 'services-policy.json', content: JSON.stringify(policy, null, 2) + '\n', mode: '0600' },
      { name: 'services-sync.py', content: SERVICES_EXECUTOR, mode: '0600' }] };
}

export const SERVICES_DISPATCHER = String.raw`#!/usr/bin/python3
import hashlib,json,os,pathlib,runpy,signal,sys
HERE=pathlib.Path(__file__).resolve().parent
def main():
    if os.geteuid()!=0: raise ValueError('requires-root')
    # All files belong to the immutable root-owned release installed by an administrator.
    peer=runpy.run_path(str(HERE/'peer-sync-base.py'),run_name='qpjoy_peer_module')
    policy=json.loads(peer['read_owned'](HERE/'services-policy.json'))
    if hashlib.sha256(peer['read_owned'](HERE/'peer-sync-base.py').encode()).hexdigest()!=policy['peerBaseHash']: raise ValueError('changed-peer-base')
    if sys.argv[1:]:
        if sys.argv[1:] not in [['--watchdog'],['--revoke']]: raise ValueError('unsupported-arguments')
        peer['main']();return
    data=peer['receive_input']()
    if isinstance(data,dict) and 'kind' in data:
        services=runpy.run_path(str(HERE/'services-sync.py'),run_name='qpjoy_services_module')
        p=services['policy']();services['validate'](data,p)
        try: result=services['accept'](data)
        except Exception:
            pending=services['read'](services['STATE']/'pending.json',True)
            result=services['response'](p,data,'unknown' if pending else 'rejected',reason='pending-operation' if pending else 'service-preflight-rejected')
        print(json.dumps(result,separators=(',',':'),ensure_ascii=False),flush=True)
    else:
        peer_policy=json.loads(peer['read_owned'](HERE/'peer-policy.json'))
        print(peer['compact'](peer['accept'](peer_policy,data)),flush=True)
if __name__=='__main__':
    def interrupted(signum,frame): raise InterruptedError('services-interrupted')
    for name in ['SIGINT','SIGTERM','SIGHUP']:
        value=getattr(signal,name,None)
        if value is not None: signal.signal(value,interrupted)
    try: main()
    except Exception:
        print('{"schemaVersion":1,"status":"rejected","reason":"invalid-or-unavailable-control"}',flush=True);sys.exit(2)
`;

export const SERVICES_EXECUTOR = String.raw`#!/usr/bin/python3
import contextlib,fcntl,hashlib,json,os,pathlib,re,shlex,shutil,signal,socket,ssl,stat,subprocess,sys,tempfile,time
HERE=pathlib.Path(__file__).resolve().parent
ROOT=HERE.parent.parent
STATE=ROOT/'services'
MAX=1048576
def require(value,reason='invalid-services-state'):
    if not value: raise ValueError(reason)
def compact(value): return json.dumps(value,separators=(',',':'),ensure_ascii=False)
def digest(value): return hashlib.sha256(value if isinstance(value,bytes) else compact(value).encode()).hexdigest()
def unique(pairs):
    result={}
    for key,value in pairs: require(key not in result);result[key]=value
    return result
def decode(data): return json.loads(data,object_pairs_hook=unique)
def directory(path):
    item=path.lstat();require(stat.S_ISDIR(item.st_mode) and item.st_uid==0 and not item.st_mode&0o022)
def read(path,optional=False):
    try:
        for parent in [path.parent,*path.parent.parents]: directory(parent)
        fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW)
        with os.fdopen(fd,'rb') as handle:
            item=os.fstat(handle.fileno());require(stat.S_ISREG(item.st_mode) and item.st_uid==0 and item.st_nlink==1 and not item.st_mode&0o022)
            value=handle.read(MAX+1);require(len(value)<=MAX);return value
    except FileNotFoundError:
        if optional: return None
        raise
def atomic(path,value):
    directory(path.parent)
    if path.exists() or path.is_symlink(): read(path)
    fd,name=tempfile.mkstemp(prefix='.services-',dir=path.parent)
    try:
        with os.fdopen(fd,'wb') as handle: os.fchmod(handle.fileno(),0o600);handle.write(value);handle.flush();os.fsync(handle.fileno())
        os.replace(name,path)
    finally:
        with contextlib.suppress(FileNotFoundError): os.unlink(name)
def command(args,optional=False):
    result=subprocess.run(args,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=10,env={'PATH':'/usr/sbin:/usr/bin:/sbin:/bin','LC_ALL':'C'})
    require(len(result.stdout)+len(result.stderr)<=MAX)
    if not optional: require(result.returncode==0,'command-failed')
    return result.returncode,result.stdout.decode('utf8','strict').strip()
def ipt(table,args,optional=False): return command(['/usr/sbin/iptables','-w','5','-t',table,*args],optional)
def policy():
    p=decode(read(HERE/'services-policy.json'));require(p['schemaVersion']==1 and p['capability']=='services-v1' and p['root']==str(ROOT))
    # Only used to audit and migrate owned pre-access-policy releases.
    peer=decode(read(HERE/'peer-policy.json'))
    p.setdefault('clientSubnet',peer['clientSubnet']);p.setdefault('dnsPort',p['reserved']['internal']['udp'][-1])
    require(read(ROOT/'owner').decode().strip()=='QPJOY_DEPLOYMENT_V1:'+p['deploymentId']);return p
def exact(value,keys): require(isinstance(value,dict) and set(value)==set(keys))
def valid_port(value): return type(value) is int and 1<=value<=65535
def validate(data,p):
    fields=['schemaVersion','kind','deploymentId','profileHash','requestId']
    require(isinstance(data,dict) and data.get('kind') in ['services.plan','services.apply','services.status'])
    if data['kind']!='services.status': fields+=['expectedRevision','revision','generation','services']
    exact(data,fields);require(type(data['schemaVersion']) is int and data['schemaVersion']==1 and data['deploymentId']==p['deploymentId'] and data['profileHash']==p['profileHash'])
    require(isinstance(data['requestId'],str) and re.fullmatch('[A-Za-z0-9-]{8,80}',data['requestId']))
    if data['kind']=='services.status': return data
    require(type(data['expectedRevision']) is int and type(data['revision']) is int and 0<=data['expectedRevision']<9007199254740991 and data['revision']==data['expectedRevision']+1)
    rows=data['services'];require(isinstance(rows,list) and len(rows)<=32);ids=set();internal=set();domestic=set();normalized=[]
    for item in rows:
        exact(item,['id','name','protocol','upstream','internalPort','domesticPort','access','enabled'])
        require(isinstance(item['id'],str) and re.fullmatch('[A-Za-z0-9][A-Za-z0-9_-]{0,63}',item['id']) and item['id'] not in ids)
        require(isinstance(item['name'],str) and 1<=len(item['name'])<=80 and not any(ord(c)<32 or ord(c)==127 or 0xD800<=ord(c)<=0xDFFF for c in item['name']))
        require(item['protocol'] in ['http','tcp','udp'] and item['access'] in ['h2i','public'] and type(item['enabled']) is bool)
        upstream=item['upstream'];exact(upstream,['host','port','scheme'] if item['protocol']=='http' else ['host','port'])
        require(upstream['host'] in ['127.0.0.1','::1'] and valid_port(upstream['port']))
        if item['protocol']=='http': require(upstream['scheme'] in ['http','https'])
        transport='udp' if item['protocol']=='udp' else 'tcp';reserved=p['reserved']
        require(upstream['port'] not in reserved['internal'][transport] and (transport!='tcp' or upstream['port'] not in [18089,18099]))
        require(valid_port(item['internalPort']) and valid_port(item['domesticPort']) and item['internalPort'] not in reserved['internal'][transport])
        if item['access']=='public': require(item['domesticPort'] not in reserved['domestic'][transport])
        if item['enabled']:
            local=(transport,item['internalPort']);remote=(transport,item['domesticPort']);require(local not in internal);internal.add(local)
            if item['access']=='public': require(remote not in domestic);domestic.add(remote)
        ids.add(item['id'])
        normalized.append({'id':item['id'],'name':item['name'],'protocol':item['protocol'],'upstream':{'host':upstream['host'],'port':upstream['port'],**({'scheme':upstream['scheme']} if item['protocol']=='http' else {})},'internalPort':item['internalPort'],'domesticPort':item['domesticPort'],'access':item['access'],'enabled':item['enabled']})
    require(normalized==sorted(normalized,key=lambda item:item['id']) and digest(normalized)==data['generation'])
    return data
def render(p,services,generation,version=3):
    published=[s for s in services if s['enabled'] and s['access']=='public'];http=[s for s in published if s['protocol']=='http']
    root=p['root'];variable='qps_'+p['suffix']+'_connection'
    lines=['# QPJoy managed application services. Only explicit public services listen on Domestic.']
    if http: lines+=["map $http_upgrade $"+variable+" { default upgrade; '' close; }"]
    for s in http:
        cert=p.get('publicCertificate',{'certificateFile':root+'/current/server.crt','privateKeyFile':root+'/current/server.key'})
        lines+=['server {','    listen '+str(s['domesticPort'])+' ssl;','    server_name '+p['publicHostname']+';',
        '    ssl_certificate "'+cert['certificateFile']+'";','    ssl_certificate_key "'+cert['privateKeyFile']+'";','    ssl_protocols TLSv1.2 TLSv1.3;',
        '    error_page 497 = @plain_http;']
        for location in ['/', '@plain_http']:
            lines+=['    location '+location+' {','        proxy_pass https://'+p['internalAddress']+':'+str(s['internalPort'])+';','        proxy_ssl_verify on;',
            '        proxy_ssl_trusted_certificate "'+root+'/current/ca.crt";','        proxy_ssl_name "'+p['tlsName']+'";','        proxy_ssl_server_name on;',
            '        proxy_http_version 1.1;','        proxy_set_header Upgrade $http_upgrade;','        proxy_set_header Connection $'+variable+';',
            '        proxy_set_header Host "'+p['publicHost']+'";','        proxy_set_header X-Forwarded-Host "'+p['publicHostname']+':'+str(s['domesticPort'])+'";',
            '        proxy_set_header X-Forwarded-Proto '+('https' if location=='/' else 'http')+';','        proxy_set_header X-Forwarded-For $remote_addr;','        proxy_set_header X-Real-IP $remote_addr;']
            lines+=['        proxy_set_header '+header+' "";' for header in ['X-MX-Ops-Token','X-MX-Identity-Gateway','X-MX-Client-IP','Forwarded','X-QP-Service-ID','X-QP-Access']]
            lines+=['        proxy_connect_timeout 10s;','        proxy_read_timeout 60s;','    }']
        lines+=['}']
    owner='qpjoy-services:'+p['deploymentId']+':'+generation+(':v3' if version==3 else '');chains=[{'name':'QPS'+p['suffix']+role+generation[:8]+('v3' if version==3 else ''),'table':'nat' if role in ['PR','PO'] else 'filter','role':role,'owner':owner,'rules':[]} for role in ['IN','FW','PR','PO']]
    incoming,forward,pre,post=chains;site=p['siteInterface'];iface=p['interface'];address=p['internalAddress']
    incoming['rules']=[['-p','tcp','-m','tcp','--dport',str(s['domesticPort']),'-j','ACCEPT'] for s in http]
    if version==3:
        for s in [s for s in services if s['enabled']]:
            protocol='udp' if s['protocol']=='udp' else 'tcp';port=str(s['internalPort'])
            forward['rules']+=[['-i',iface,'-o',site,'-s',p['clientSubnet'],'-d',address+'/32','-p',protocol,'-m',protocol,'--dport',port,'-j','ACCEPT'],['-i',site,'-o',iface,'-s',address+'/32','-d',p['clientSubnet'],'-p',protocol,'-m',protocol,'--sport',port,'-m','conntrack','--ctstate','ESTABLISHED,RELATED','-j','ACCEPT']]
    pre['rules']=[['-i',device,'-j','RETURN'] for device in dict.fromkeys([iface,site])]
    for s in [s for s in published if s['protocol']!='http']:
        protocol=s['protocol'];public=str(s['domesticPort']);internal=str(s['internalPort'])
        pre['rules']+=[['-p',protocol,'-m',protocol,'--dport',public,'-m','addrtype','--dst-type','LOCAL','-j','DNAT','--to-destination',address+':'+internal]]
        forward['rules']+=[['-o',site,'-d',address+'/32','-p',protocol,'-m',protocol,'--dport',internal,'-m','conntrack','--ctstate','DNAT','--ctorigdstport',public,'--ctdir','ORIGINAL','-j','ACCEPT'],['-i',site,'-s',address+'/32','-p',protocol,'-m',protocol,'--sport',internal,'-m','conntrack','--ctstate','ESTABLISHED,RELATED','--ctorigdstport',public,'--ctdir','REPLY','-j','ACCEPT']]
        post['rules']+=[['-o',site,'-d',address+'/32','-p',protocol,'-m',protocol,'--dport',internal,'-m','conntrack','--ctstate','DNAT','--ctorigdstport',public,'--ctdir','ORIGINAL','-j','SNAT','--to-source',p['domesticAddress']]]
    for chain in chains: chain['rules']+=[['-m','comment','--comment',owner,'-j','RETURN']]
    hooks=[{'table':'filter','base':'INPUT','chain':incoming['name'],'position':1},{'table':'filter','base':p['peerGate']['forward'],'chain':forward['name'],'position':2},{'table':'nat','base':'PREROUTING','chain':pre['name'],'position':p['natPosition']},{'table':'nat','base':'POSTROUTING','chain':post['name'],'position':1}]
    return {'nginx':'\n'.join(lines)+'\n','firewall':{'chains':chains,'hooks':hooks,'peerGate':{'chain':p['peerGate']['chain'],'forward':p['peerGate']['forward']}}}
def rows(table,chain):
    code,text=ipt(table,['-S',chain],True)
    if code: return None
    return [shlex.split(line)[2:] for line in text.splitlines() if line.startswith('-A '+chain+' ')]
def check_chain(chain,missing=False):
    actual=rows(chain['table'],chain['name'])
    if actual is None: require(missing,'missing-owned-chain');return False
    require(len(actual)==len(chain['rules']),'changed-owned-chain')
    for rule in chain['rules']: require(ipt(chain['table'],['-C',chain['name'],*rule],True)[0]==0,'changed-owned-chain')
    # iptables reorders source/destination/interface arguments when printing -S.
    # Compare each rule in place after normalizing commuting option/value pairs.
    def canonical(rule):
        require(len(rule)%2==0,'unknown-owned-rule')
        return sorted((rule[i],','.join(sorted(rule[i+1].split(','))) if rule[i]=='--ctstate' else rule[i+1]) for i in range(0,len(rule),2))
    require([canonical(rule) for rule in actual]==[canonical(rule) for rule in chain['rules']],'changed-owned-rule-order');return True
def peer_gate(p):
    peer=__import__('runpy').run_path(str(HERE/'peer-sync-base.py'),run_name='qpjoy_peer_gate')
    peer_policy=decode(read(HERE/'peer-policy.json'));peer['verify_gate'](peer_policy)
    actual=rows('filter',p['peerGate']['forward']);require(actual and actual[0]==['-m','comment','--comment',p['peerGate']['comment'],'-j',p['peerGate']['chain']],'peer-gate-order')
def create_chains(config):
    for chain in config['firewall']['chains']:
        if check_chain(chain,True): continue
        ipt(chain['table'],['-N',chain['name']])
        for rule in chain['rules']: ipt(chain['table'],['-A',chain['name'],*rule])
def detach(config):
    if not config: return
    for hook in config['firewall']['hooks']:
        rule=['-m','comment','--comment','qpjoy-services-hook','-j',hook['chain']]
        while ipt(hook['table'],['-C',hook['base'],*rule],True)[0]==0: ipt(hook['table'],['-D',hook['base'],*rule])
def attach(p,config):
    peer_gate(p)
    for hook in config['firewall']['hooks']:
        rule=['-m','comment','--comment','qpjoy-services-hook','-j',hook['chain']]
        require(ipt(hook['table'],['-C',hook['base'],*rule],True)[0]!=0,'duplicate-owned-hook')
        ipt(hook['table'],['-I',hook['base'],str(hook['position']),*rule])
    peer_gate(p)
def check_hooks(config):
    for chain in config['firewall']['chains']: check_chain(chain)
    for hook in config['firewall']['hooks']:
        expected=['-m','comment','--comment','qpjoy-services-hook','-j',hook['chain']]
        actual=rows(hook['table'],hook['base']);require(actual and len(actual)>=hook['position'] and actual[hook['position']-1]==expected and actual.count(expected)==1,'missing-or-reordered-owned-hook')
def access_chain(p,blocked=False):
    name='QPA'+p['suffix']+('B' if blocked else 'D');owner='qpjoy-service-access:'+p['deploymentId']+(':blocked' if blocked else ':dns')
    rules=[];iface=p['interface'];site=p['siteInterface'];address=p['internalAddress'];pool=p['clientSubnet']
    if not blocked:
        for protocol in ['tcp','udp']:
            port=str(p['dnsPort'])
            rules+=[['-i',iface,'-o',site,'-s',pool,'-d',address+'/32','-p',protocol,'-m',protocol,'--dport',port,'-j','ACCEPT'],['-i',site,'-o',iface,'-s',address+'/32','-d',pool,'-p',protocol,'-m',protocol,'--sport',port,'-m','conntrack','--ctstate','ESTABLISHED,RELATED','-j','ACCEPT']]
    rules+=[['-i',iface,'-s',pool,'-j','DROP'],['-o',iface,'-d',pool,'-j','DROP'],['-m','comment','--comment',owner,'-j','RETURN']]
    return {'name':name,'table':'filter','role':'access','owner':owner,'rules':rules}
def access_jump(p,blocked=False): return ['-m','comment','--comment','qpjoy-service-access-block' if blocked else 'qpjoy-service-access','-j',access_chain(p,blocked)['name']]
def ensure_access_chain(p,blocked=False):
    chain=access_chain(p,blocked)
    if not check_chain(chain,True):
        ipt('filter',['-N',chain['name']])
        for rule in chain['rules']: ipt('filter',['-A',chain['name'],*rule])
    return chain
def block_access(p):
    ensure_access_chain(p,True);jump=access_jump(p,True);actual=rows('filter','FORWARD') or []
    if jump not in actual: ipt('filter',['-I','FORWARD','1',*jump])
    actual=rows('filter','FORWARD');require(actual[0]==jump and actual.count(jump)==1,'access-block-order')
def ensure_access_guard(p):
    # An immutable deny tail survives service-hook replacement. On a fresh boot
    # create the owned forward chain before network-apply can expose its hook.
    ensure_access_chain(p);base=p['peerGate']['forward'];actual=rows('filter',base)
    if actual is None:
        script=read(HERE/'network-apply.sh').decode()
        baseline=[]
        for line in script.splitlines():
            if not line.strip().startswith('ipt -t filter -A '+base+' '): continue
            tokens=shlex.split(line.strip());require(tokens[:5]==['ipt','-t','filter','-A',base] and not any('$' in value or chr(96) in value for value in tokens),'forward-rule-unconfirmed');baseline.append(tokens[5:])
        require(len(baseline)>=2 and baseline[0]==['-m','comment','--comment',p['peerGate']['comment'],'-j',p['peerGate']['chain']] and baseline[-1][:3]==['-m','comment','--comment'] and baseline[-1][3].startswith('qpjoy:'+p['deploymentId']+':domestic:') and baseline[-1][-2:]==['-j','RETURN'],'forward-owner-unconfirmed')
        ipt('filter',['-N',base])
        for rule in baseline: ipt('filter',['-A',base,*rule])
        actual=rows('filter',base)
    require(actual and actual[0]==['-m','comment','--comment',p['peerGate']['comment'],'-j',p['peerGate']['chain']],'peer-gate-order')
    jump=access_jump(p)
    if jump not in actual: ipt('filter',['-I',base,'2',*jump])
    require((rows('filter',base) or []).count(jump)==1,'access-guard-duplicate')
def unblock_access(p):
    # The deny tail must already be behind the lease gate before removing the
    # temporary global blocker; no broad legacy rule may run before that tail.
    check_chain(access_chain(p));actual=rows('filter',p['peerGate']['forward']);jump=access_jump(p)
    require(actual and actual[0]==['-m','comment','--comment',p['peerGate']['comment'],'-j',p['peerGate']['chain']] and actual.count(jump)==1 and actual.index(jump) in [1,2],'access-guard-order')
    if actual.index(jump)==2: require(actual[1][:4]==['-m','comment','--comment','qpjoy-services-hook'],'access-guard-preceded-by-foreign-rule')
    blocker=access_jump(p,True);global_rules=rows('filter','FORWARD') or []
    if blocker in global_rules:
        require(global_rules[0]==blocker and global_rules.count(blocker)==1,'access-block-order');ipt('filter',['-D','FORWARD',*blocker])
def check_access(p,state,config):
    require(p.get('serviceAccess')=='published-services','access-policy-unavailable')
    require(not state['generation'] or state.get('rendererVersion')==3,'access-renderer-unavailable')
    check_chain(access_chain(p));actual=rows('filter',p['peerGate']['forward']);position=2 if config else 1
    require(actual and len(actual)>position and actual[position]==access_jump(p) and actual.count(access_jump(p))==1,'access-guard-order')
    require(access_jump(p,True) not in (rows('filter','FORWARD') or []),'access-blocked')
def vhost(p): return pathlib.Path('/etc/nginx/conf.d/qpjoy-'+p['suffix']+'-services.conf')
def trusted_link(path,target):
    item=path.lstat();require(stat.S_ISLNK(item.st_mode) and item.st_uid==0 and os.readlink(path)==str(target),'foreign-service-link')
def switch(path,target):
    fd,temp=tempfile.mkstemp(prefix='.services-link-',dir=path.parent);os.close(fd);os.unlink(temp)
    try: os.symlink(str(target),temp);os.replace(temp,path)
    finally:
        with contextlib.suppress(FileNotFoundError): os.unlink(temp)

def state_target(state): return STATE/'releases'/(state['generation']+('-access-v3' if state.get('rendererVersion')==3 else '-http-v2' if state.get('rendererVersion')==2 else ''))

def render_state(p,state):
    require(state.get('rendererVersion') in [None,2,3],'unknown-service-renderer')
    config=render(p,state['services'],state['generation'],3 if state.get('rendererVersion')==3 else 2)
    if state.get('rendererVersion') not in [2,3]:
        # Preserve the exact immutable v1 bytes until an administrator upgrades them.
        config['nginx']=re.sub(r'    location @plain_http \{.*?\n    \}\n','',config['nginx'],flags=re.S).replace('    error_page 497 = @plain_http;\n','')
    return config
def load_state(p):
    raw=read(STATE/'state.json',True)
    if raw is None:
        require(not (STATE/'current').is_symlink() and not (STATE/'current').exists() and not vhost(p).is_symlink() and not vhost(p).exists(),'untracked-service-config')
        return {'revision':0,'generation':None,'services':[]},None
    state=decode(raw);require(state['schemaVersion']==1 and state['deploymentId']==p['deploymentId'] and state['generation']==digest(state['services']))
    data={'schemaVersion':1,'kind':'services.apply','deploymentId':p['deploymentId'],'profileHash':p['profileHash'],'requestId':state['requestId'],'expectedRevision':state['revision']-1,'revision':state['revision'],'generation':state['generation'],'services':state['services']};validate(data,p)
    config=render_state(p,state);target=state_target(state);directory(target)
    require(read(target/'nginx.conf')==config['nginx'].encode() and decode(read(target/'firewall.json'))==config['firewall'],'changed-service-release')
    require(read(target/'spec.json')==compact(state['services']).encode(),'changed-service-spec')
    trusted_link(STATE/'current',target);trusted_link(vhost(p),STATE/'current'/'nginx.conf')
    return state,config
def conflicts(p,data,old):
    old_http={s['domesticPort'] for s in old['services'] if s['enabled'] and s['access']=='public' and s['protocol']=='http'}
    nginx=command(['/usr/sbin/nginx','-T'])[1];section='';text=''
    desired=[s for s in data['services'] if s['enabled'] and s['access']=='public'];ports={s['domesticPort'] for s in desired if s['protocol']!='udp'}
    for line in nginx.splitlines():
        if line.startswith('# configuration file '): section=line[len('# configuration file '):].rstrip(':');text='';continue
        if section in [str(vhost(p)),str(STATE/'current'/'nginx.conf')]: continue
        text+=' '+line.split('#')[0]
        while ';' in text:
            directive,text=text.split(';',1);tokens=directive.replace('{',' ').replace('}',' ').split()
            if 'listen' in tokens:
                value=tokens[tokens.index('listen')+1].split(':')[-1]
                if value.isdigit(): require(int(value) not in ports,'public-port-conflict')
    for s in desired:
        transport='udp' if s['protocol']=='udp' else 'tcp';port=str(s['domesticPort'])
        listeners=command(['/usr/bin/ss','-H','-ln'+('u' if transport=='udp' else 't')+'p','sport = :'+port])[1]
        if listeners: require(s['protocol']=='http' and s['domesticPort'] in old_http and all('"nginx"' in line for line in listeners.splitlines()),'public-port-conflict')
    # Existing non-owned NAT ranges and multiport rules are treated as occupied.
    nat=command(['/usr/sbin/iptables-save','-t','nat'])[1]
    entries=[shlex.split(line) for line in nat.splitlines() if line.startswith('-A ')]
    known={row[1] for row in entries};reachable={'PREROUTING','OUTPUT'}
    while True:
        before=len(reachable)
        for row in entries:
            if row[1] in reachable:
                for flag in ['-j','-g']:
                    if flag in row and row[row.index(flag)+1] in known: reachable.add(row[row.index(flag)+1])
        if len(reachable)==before: break
    own={c['name'] for c in render(p,old['services'],old['generation'])['firewall']['chains']} if old['generation'] else set()
    for args in entries:
        if args[1] not in reachable or args[1] in own: continue
        if '-j' not in args or args[args.index('-j')+1] not in ['DNAT','REDIRECT']: continue
        for s in desired:
            transport='udp' if s['protocol']=='udp' else 'tcp'
            if '-p' in args and args[args.index('-p')+1] not in [transport,'6' if transport=='tcp' else '17']: continue
            values=[args[args.index(flag)+1] for flag in ['--dport','--dports'] if flag in args]
            require(values,'unbounded-foreign-nat')
            for value in ','.join(values).split(','):
                bounds=value.split(':');require(all(x.isdigit() for x in bounds),'unknown-foreign-nat-port')
                require(not int(bounds[0])<=s['domesticPort']<=int(bounds[-1]),'public-port-conflict')
def publish(data,config):
    target=state_target({**data,'rendererVersion':3})
    expected={'nginx.conf':config['nginx'].encode(),'firewall.json':compact(config['firewall']).encode(),'spec.json':compact(data['services']).encode()}
    if target.exists() or target.is_symlink():
        directory(target)
        for name,value in expected.items(): require(read(target/name)==value,'changed-service-release')
    else:
        stage=pathlib.Path(tempfile.mkdtemp(prefix='.services-release-',dir=STATE));os.chmod(stage,0o700)
        for name,value in expected.items(): atomic(stage/name,value)
        os.rename(stage,target)
    return target
def response(p,data,status,**extra): return {'schemaVersion':1,'deploymentId':p['deploymentId'],'requestId':data['requestId'],'status':status,**extra}
def status_snapshot(p,data,task):
    # Hold the same deployment lock as apply/upgrade while inspecting both
    # immutable release bytes and kernel hooks. Never report a mixed snapshot.
    read(ROOT/'deploy.lock');fd=os.open(ROOT/'deploy.lock',os.O_RDWR|os.O_NOFOLLOW)
    with os.fdopen(fd,'r+b') as lock:
        fcntl.flock(lock,fcntl.LOCK_SH|fcntl.LOCK_NB)
        saved=read(task,True)
        if read(STATE/'pending.json',True): return response(p,data,'unknown',capability='services-v1',reason='pending-operation',task=decode(saved) if saved else None)
        state,old=load_state(p);peer_gate(p)
        if old: check_hooks(old)
        check_access(p,state,old)
        return response(p,data,'status',revision=state['revision'],generation=state['generation'],services=state['services'],capability='services-v1',publicHttp=not state['generation'] or state.get('rendererVersion') in [2,3],serviceAccess='published-services',rendererVersion=3,task=decode(saved) if saved else None)
def accept(data):
    p=policy();validate(data,p)
    for path in [STATE,STATE/'releases',STATE/'tasks']: directory(path)
    require(read(STATE/'owner').decode().strip()=='QPJOY_SERVICES_V1:'+p['deploymentId'])
    task=STATE/'tasks'/(data['requestId']+'.json')
    if data['kind']=='services.status': return status_snapshot(p,data,task)
    read(ROOT/'deploy.lock');fd=os.open(ROOT/'deploy.lock',os.O_RDWR|os.O_NOFOLLOW)
    with os.fdopen(fd,'r+b') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB);state,old=load_state(p);request_hash=digest(data);saved=read(task,True)
        if saved:
            receipt=decode(saved);require(receipt['requestHash']==request_hash,'request-id-reused')
            if receipt['status']=='applied':
                require(state['revision']==receipt['revision'] and state['generation']==receipt['generation'],'superseded-request')
                peer_gate(p)
                if old: check_hooks(old)
                check_access(p,state,old)
            return response(p,data,receipt['status'] if receipt['status']!='pending' else 'unknown',revision=receipt['revision'],generation=receipt['generation'])
        require(not read(STATE/'pending.json',True),'pending-service-operation')
        if state['generation']==data['generation'] and state['revision']==data['revision']:
            peer_gate(p)
            if old: check_hooks(old)
            check_access(p,state,old)
            return response(p,data,'applied',revision=state['revision'],generation=state['generation'],reused=True)
        require(state['revision']==data['expectedRevision'],'revision-conflict');peer_gate(p);check_access(p,state,old)
        if old: check_hooks(old)
        conflicts(p,data,state);config=render(p,data['services'],data['generation'])
        if data['kind']=='services.plan': return response(p,data,'planned',revision=data['revision'],generation=data['generation'])
        target=publish(data,config);record={'schemaVersion':1,'deploymentId':p['deploymentId'],'requestId':data['requestId'],'requestHash':request_hash,'status':'pending','revision':data['revision'],'generation':data['generation'],'oldRevision':state['revision'],'oldGeneration':state['generation']}
        atomic(task,compact(record).encode());atomic(STATE/'pending.json',compact(record).encode());changed=False
        try:
            create_chains(config);changed=True
            if old: trusted_link(STATE/'current',state_target(state))
            else: require(not (STATE/'current').exists() and not (STATE/'current').is_symlink());require(not vhost(p).exists() and not vhost(p).is_symlink())
            switch(STATE/'current',target)
            if not old: os.symlink(str(STATE/'current'/'nginx.conf'),vhost(p))
            command(['/usr/sbin/nginx','-t']);command(['/usr/bin/systemctl','reload','nginx.service'])
            detach(old);attach(p,config);check_hooks(config)
            # Verify all HTTP sockets belong to nginx after reload; TCP/UDP use NAT and have no listening process.
            for s in data['services']:
                if s['enabled'] and s['access']=='public' and s['protocol']=='http':
                    ready=False
                    for attempt in range(10):
                        text=command(['/usr/bin/ss','-H','-lntp','sport = :'+str(s['domesticPort'])])[1]
                        if text and all('"nginx"' in line for line in text.splitlines()): ready=True;break
                        time.sleep(.1)
                    require(ready,'nginx-listener-missing')
            new={'schemaVersion':1,'deploymentId':p['deploymentId'],'requestId':data['requestId'],'revision':data['revision'],'generation':data['generation'],'services':data['services'],'rendererVersion':3}
            check_access(p,new,config)
            atomic(STATE/'state.json',compact(new).encode());record['status']='applied';atomic(task,compact(record).encode());os.unlink(STATE/'pending.json')
            return response(p,data,'applied',revision=data['revision'],generation=data['generation'])
        except Exception:
            outcome='rollback-failed'
            try:
                detach(config)
                if old:
                    switch(STATE/'current',state_target(state));detach(old);attach(p,old)
                else:
                    if vhost(p).is_symlink(): trusted_link(vhost(p),STATE/'current'/'nginx.conf');os.unlink(vhost(p))
                    if (STATE/'current').is_symlink(): trusted_link(STATE/'current',target);os.unlink(STATE/'current')
                command(['/usr/sbin/nginx','-t']);command(['/usr/bin/systemctl','reload','nginx.service'])
                if old: atomic(STATE/'state.json',compact(state).encode())
                else:
                    if (STATE/'state.json').exists(): read(STATE/'state.json');os.unlink(STATE/'state.json')
                outcome='rolled-back';os.unlink(STATE/'pending.json')
            except Exception: pass
            record['status']=outcome;atomic(task,compact(record).encode());return response(p,data,outcome,revision=data['revision'],generation=data['generation'])
def restore():
    p=policy()
    block_access(p);ensure_access_guard(p)
    if not STATE.exists() and not STATE.is_symlink():
        stage=pathlib.Path(tempfile.mkdtemp(prefix='.services-state-',dir=ROOT));os.chmod(stage,0o700)
        try:
            atomic(stage/'owner',('QPJOY_SERVICES_V1:'+p['deploymentId']+'\n').encode());(stage/'releases').mkdir(mode=0o700);(stage/'tasks').mkdir(mode=0o700);os.rename(stage,STATE)
        finally:
            if stage.exists(): shutil.rmtree(stage)
    directory(STATE);require(read(STATE/'owner').decode().strip()=='QPJOY_SERVICES_V1:'+p['deploymentId'])
    require(not read(STATE/'pending.json',True),'pending-service-operation')
    state,config=load_state(p)
    require(not state['generation'] or state.get('rendererVersion')==3,'access-upgrade-required')
    unblock_access(p)
    if config: create_chains(config);detach(config);attach(p,config);check_hooks(config)
    peer_gate(p);check_access(p,state,config)
def interrupted(signum,frame): raise InterruptedError('services-interrupted')
if __name__=='__main__':
    for name in ['SIGINT','SIGTERM','SIGHUP']:
        value=getattr(signal,name,None)
        if value is not None: signal.signal(value,interrupted)
    require(os.geteuid()==0)
    if sys.argv[1:]==['--restore']: restore()
    elif sys.argv[1:]==['--guard']: p=policy();block_access(p);ensure_access_guard(p)
    elif sys.argv[1:]==['--block']: block_access(policy())
    else: raise ValueError('services-require-fixed-dispatcher')
`;
