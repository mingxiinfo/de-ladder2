import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { validateProfile } from '../../launcher-bootstrap/src/profile.mjs';
import { renderDomesticServices, buildDomesticServicesRequest, applyDomesticServices } from '../src/domestic-services.mjs';
import { renderDomesticServicesControl, SERVICES_DISPATCHER, SERVICES_EXECUTOR } from '../src/domestic-services-controller.mjs';
import { buildDomesticServicesControllerInvocation, installDomesticServicesController, SERVICES_UPGRADE_PROGRAM } from '../src/domestic-services-install.mjs';

const input = JSON.parse(await readFile(new URL('../../launcher-bootstrap/examples/windows-internal.example.json', import.meta.url), 'utf8'));
const profile = validateProfile(input).profile, sha = value => createHash('sha256').update(value).digest('hex');
const suffix = sha(profile.deploymentId).slice(0,10), root = `/opt/qpjoy-launcher/${suffix}`;
const rules = [
  { id: 'web', name: '本地业务', protocol: 'http', upstream: { host: 'localhost', port: 8080, scheme: 'http' }, internalPort: 8080, domesticPort: 8443, access: 'public', enabled: true },
  { id: 'private', name: 'Private', protocol: 'http', upstream: { host: '127.0.0.1', port: 8081, scheme: 'http' }, internalPort: 8081, access: 'h2i', enabled: true },
  { id: 'tcp', name: 'TCP', protocol: 'tcp', upstream: { host: '127.0.0.1', port: 5433 }, internalPort: 5433, domesticPort: 25433, access: 'public', enabled: true },
  { id: 'udp', name: 'UDP', protocol: 'udp', upstream: { host: '127.0.0.1', port: 8082 }, internalPort: 8082, domesticPort: 25433, access: 'public', enabled: true },
];
const peerFiles = p => [{ name:'peer-sync.py',content:'def main(): pass\n',mode:'0600' }, { name:'peer-policy.json',mode:'0600',content:JSON.stringify({ root,deploymentId:p.deploymentId,profileHash:sha(JSON.stringify(p)),gateChain:`QPL${suffix}DG`,forwardChain:`QPL${suffix}DFW`,gateComment:'fixture-gate', ...(p.internal.ports.dns===53?{}:{dnsForwarding:{}}) }) }, { name:'peer-sudoers.conf',content:'unchanged',mode:'0600' }];
const control = p => renderDomesticServicesControl(p, peerFiles(p));
const pyPolicy = p => JSON.parse(control(p).files.find(file=>file.name==='services-policy.json').content);
const request = (kind='services.apply', services=rules, requestId='request-0001', expectedRevision=0) => buildDomesticServicesRequest(profile, {kind,requestId,...(kind==='services.status'?{}:{expectedRevision,revision:expectedRevision+1,services})});
const python = process.env.PEER_TEST_PYTHON || (process.platform==='win32'?path.resolve('.state/tools/python-3.13.11/runtime/python.exe'):'python3');
function runPython(program, data) { const result=spawnSync(python,['-I','-B','-X','utf8','-c',program],{input:JSON.stringify(data),encoding:'utf8',windowsHide:true,maxBuffer:2*1024*1024});assert.equal(result.status,0,result.stderr||result.error?.message);return result.stdout; }

test('public service renderer preserves H2I gate, explicit HTTPS trust and transport port isolation',()=>{
  const rendered=renderDomesticServices(profile,rules);
  assert.match(rendered.nginx,/listen 8443 ssl/);assert.doesNotMatch(rendered.nginx,/listen 8081/);
  assert.match(rendered.nginx,/error_page 497 = @plain_http;/);
  assert.match(rendered.nginx,/location @plain_http \{/);
  assert.match(rendered.nginx,/location @plain_http \{[\s\S]*?proxy_set_header X-Forwarded-Proto http;/);
  assert.match(rendered.nginx,/location \/ \{[\s\S]*?proxy_set_header X-Forwarded-Proto https;/);
  assert.equal((rendered.nginx.match(/proxy_set_header Upgrade \$http_upgrade;/g)||[]).length,2);
  assert.doesNotMatch(rendered.nginx,/proxy_method|proxy_pass_request_body off|error_page 497 = \/|return 30[1278]/);
  assert.match(rendered.nginx,/proxy_pass https:\/\/10\.203\.0\.2:8080;/);assert.match(rendered.nginx,/proxy_ssl_name "launcher\.lab\.internal"/);assert.match(rendered.nginx,/proxy_ssl_verify on/);
  assert.match(rendered.nginx,/proxy_set_header X-MX-Ops-Token ""/);assert.match(rendered.nginx,/proxy_set_header Upgrade \$http_upgrade/);
  assert.equal(rendered.firewall.hooks.find(h=>h.base.endsWith('DFW')).position,2);
  assert.equal(rendered.firewall.hooks.some(h=>h.base==='FORWARD'),false);
  const nat=rendered.firewall.chains.find(c=>c.role==='PR');assert.deepEqual(nat.rules[0],['-i',`qpl-${suffix.slice(0,8)}-d`,'-j','RETURN']);
  const snat=rendered.firewall.chains.find(c=>c.role==='PO');assert.ok(snat.rules.filter(r=>r.includes('SNAT')).every(r=>r.at(-1)===profile.network.domesticAddress));
  const alternate=structuredClone(profile);alternate.internal.ports.dns=18453;
  assert.equal(renderDomesticServices(alternate,rules).firewall.hooks.find(h=>h.base==='PREROUTING').position,2);
  for(const change of [{upstream:{host:'10.203.0.2',port:8080,scheme:'http'}},{upstream:{host:'127.0.0.1',port:18090,scheme:'http'}},{domesticPort:443},{id:'a;reboot'},{command:'reboot'}])assert.throws(()=>renderDomesticServices(profile,[{...rules[0],...change}]));
  assert.doesNotMatch(renderDomesticServices(profile,rules.map(row=>({...row,enabled:false}))).nginx,/\n\s*listen /);
  assert.equal(control(profile).files.find(f=>f.name==='peer-sudoers.conf').content,'unchanged');
  assert.match(control(profile).restoreCommand,/current\/services-sync\.py --restore$/);
});

test('dedicated key transport uses only canonical DTO and treats disconnect as unknown',async()=>{
  const dto=request(), config={profile,siteNetwork:{controlKeyFile:'C:\\ProgramData\\control.key',knownHostsFile:'C:\\ProgramData\\known_hosts',sshPath:path.join(process.env.SystemRoot||'C:\\Windows','System32','OpenSSH','ssh.exe')}};
  let call;const result=await applyDomesticServices(config,dto,{run:async(exe,args,options)=>{call={exe,args,options};return{code:0,stdout:JSON.stringify({schemaVersion:1,deploymentId:profile.deploymentId,requestId:dto.requestId,status:'applied',revision:dto.revision,generation:dto.generation})};}});
  assert.equal(result.status,'applied');assert.equal(call.args.at(-1),'qpjoy-services-control');assert.ok(call.args.includes('StrictHostKeyChecking=yes'));assert.ok(call.args.includes('IdentityAgent=none'));assert.equal(call.options.input,JSON.stringify(dto));
  assert.equal((await applyDomesticServices(config,dto,{run:async()=>({code:0,expired:true,stdout:'PRIVATE'})})).status,'unknown');
  assert.equal((await applyDomesticServices(config,dto,{run:async()=>{throw new Error('connection disappeared');}})).status,'unknown');
  assert.equal((await applyDomesticServices(config,dto,{run:async()=>({code:0,stdout:'unexpected server output'})})).status,'unknown');
  await assert.rejects(applyDomesticServices(config,{...dto,generation:'0'.repeat(64)}),{code:'DOMESTIC_SERVICES_INVALID'});
});

test('actual Python validates canonical schema and produces byte-identical nginx/firewall materials',()=>{
  const cases=[profile, {...profile,internal:{...profile.internal,ports:{...profile.internal.ports,dns:18453}}},
    {...profile,access:{...profile.access,publicBaseUrl:'https://tunnel.example.com',issuer:'https://tunnel.example.com/identity',tls:{mode:'letsencrypt',email:'admin@example.com',agreeToTerms:true}}}]
    .map(p=>({policy:pyPolicy(p),render:renderDomesticServices(p,rules),request:buildDomesticServicesRequest(p,{kind:'services.apply',requestId:'python-check',expectedRevision:0,revision:1,services:rules})}));
  const output=runPython(String.raw`
import sys,json,types,copy
r=json.load(sys.stdin);sys.modules['fcntl']=types.SimpleNamespace();n={'__name__':'fixture','__file__':'/opt/qpjoy/release/a/services-sync.py'};exec(r['source'],n)
for case in r['cases']:
 p=case['policy'];d=case['request'];n['validate'](d,p);made=n['render'](p,d['services'],d['generation']);assert made['nginx']==case['render']['nginx'];assert made['firewall']==case['render']['firewall']
 for mutation in ['unknown','revision','generation','host','reserved','port','order']:
  bad=copy.deepcopy(d)
  if mutation=='unknown':bad['command']='reboot'
  if mutation=='revision':bad['revision']=True
  if mutation=='generation':bad['generation']='0'*64
  if mutation=='host':bad['services'][0]['upstream']['host']='example.org'
  if mutation=='reserved':bad['services'][0]['upstream']['port']=18090
  if mutation=='port':bad['services'][0]['internalPort']=0
  if mutation=='order':bad['services'].reverse()
  try:n['validate'](bad,p)
  except Exception:pass
  else:raise AssertionError(mutation)
print('checked')
`,{source:SERVICES_EXECUTOR,cases});assert.equal(output.trim(),'checked');
});

test('controller upgrade is fixed, defaults to preview, and never upgrades authorization or restarts tunnel services',async()=>{
  const plan=buildDomesticServicesControllerInvocation(profile), apply=buildDomesticServicesControllerInvocation(profile,{apply:true});
  const extract=v=>JSON.parse(Buffer.from(v.input.match(/b64decode\('([^']+)'\)/)[1],'base64'));
  assert.equal(extract(plan).apply,false);assert.equal(extract(apply).apply,true);assert.equal(plan.shell,false);assert.ok(plan.args.includes('StrictHostKeyChecking=yes'));
  assert.doesNotMatch(SERVICES_UPGRADE_PROGRAM,/\['(?:restart|stop|start|reload)'|authorized_keys|NOPASSWD/);
  const line=`QPJOY_SERVICES_UPGRADE_V1|${profile.deploymentId}|planned|${'a'.repeat(64)}|${'b'.repeat(64)}|complete\n`;
  assert.equal((await installDomesticServicesController(profile,{run:async()=>({exitCode:0,stdout:line})})).status,'planned');
  assert.equal((await installDomesticServicesController(profile,{run:async()=>({exitCode:0,timedOut:true,stdout:line})})).status,'unknown');
  runPython("import sys,json\nr=json.load(sys.stdin)\nfor source in r:compile(source,'fixed-controller','exec')\n",[SERVICES_DISPATCHER,SERVICES_EXECUTOR,SERVICES_UPGRADE_PROGRAM]);
  const bash=process.platform==='win32'?'C:\\Program Files\\Git\\bin\\bash.exe':'bash';assert.equal(spawnSync(bash,['-n'],{input:apply.input,encoding:'utf8',windowsHide:true}).status,0);
});

test('actual Python transaction plans without writes, reuses revisions, restores on reload failure and reports pending as unknown',async t=>{
  const parent=path.resolve('.state');await mkdir(parent,{recursive:true});const directory=await mkdtemp(path.join(parent,'services-test-'));
  t.after(async()=>{assert.ok(directory.startsWith(parent+path.sep+'services-test-'));await rm(directory,{recursive:true,force:true});});
  const output=runPython(SERVICES_TRANSACTION_FIXTURE,{source:SERVICES_EXECUTOR,directory,policy:pyPolicy(profile),request:request()});assert.match(output,/scenarios: 7/);
});

test('actual administrator upgrade copies only controller files, preserves complete release hashes, and rolls back current/receipt',async t=>{
  const parent=path.resolve('.state');await mkdir(parent,{recursive:true});const directory=await mkdtemp(path.join(parent,'services-upgrade-test-'));
  t.after(async()=>{assert.ok(directory.startsWith(parent+path.sep+'services-upgrade-test-'));await rm(directory,{recursive:true,force:true});});
  const invocation=buildDomesticServicesControllerInvocation(profile),settings=JSON.parse(Buffer.from(invocation.input.match(/b64decode\('([^']+)'\)/)[1],'base64'));
  const output=runPython(SERVICES_UPGRADE_FIXTURE,{source:SERVICES_UPGRADE_PROGRAM,directory,settings,request:request()});assert.match(output,/upgrade scenarios: 12/);
});

test('actual Python access chains deny unpublished ports and peer transit through boot, rule replacement, stop and drift',()=>{
  const direct=pyPolicy(profile), openvpn={...direct,siteInterface:'qpo-testsite'};
  const output=runPython(SERVICE_ACCESS_FIXTURE,{source:SERVICES_EXECUTOR,policies:[direct,openvpn],request:request()});
  assert.match(output,/access transitions verified/);
});

const SERVICE_ACCESS_FIXTURE=String.raw`
import sys,json,types,copy,ipaddress,shlex
r=json.load(sys.stdin);sys.modules['fcntl']=types.SimpleNamespace()
for p in r['policies']:
 n={'__name__':'fixture','__file__':p['root']+'/releases/test/services-sync.py'};exec(r['source'],n)
 base=p['peerGate']['forward'];gate=p['peerGate']['chain'];iface=p['interface'];site=p['siteInterface'];client='10.204.0.10';internal=p['internalAddress']
 lease=True;chains={('filter','FORWARD'):[],('filter','INPUT'):[],('nat','PREROUTING'):[],('nat','POSTROUTING'):[]}
 def ipt(table,args,optional=False):
  op,name=args[:2];key=(table,name)
  if op=='-S':return (1,'') if key not in chains else (0,'\n'.join('-A '+name+' '+shlex.join(row) for row in chains[key]))
  if op=='-C':return (0 if args[2:] in chains.get(key,[]) else 1,'')
  if op=='-N':assert key not in chains;chains[key]=[]
  elif op=='-A':chains[key].append(args[2:])
  elif op=='-I':chains[key].insert(int(args[2])-1,args[3:])
  elif op=='-D':chains[key].remove(args[2:])
  else:raise AssertionError(args)
  return 0,''
 n['ipt']=ipt;n['peer_gate']=lambda p:None
 n['read']=lambda path:('ipt -t filter -A '+base+' -m comment --comment '+p['peerGate']['comment']+' -j '+gate+'\nipt -t filter -A '+base+" -m comment --comment 'qpjoy:"+p['deploymentId']+":domestic:fixture' -j RETURN\n").encode()
 def visit(name,packet):
  if name==gate:return 'RETURN' if lease else 'DROP'
  for rule in chains.get(('filter',name),[]):
   options={rule[i]:rule[i+1] for i in range(0,len(rule),2)};match=True
   for flag,key in [('-i','i'),('-o','o'),('-p','proto'),('--dport','dport'),('--sport','sport')]:
    if flag in options and str(packet.get(key))!=options[flag]:match=False
   for flag,key in [('-s','src'),('-d','dst')]:
    if flag in options and ipaddress.ip_address(packet[key]) not in ipaddress.ip_network(options[flag],strict=False):match=False
   if '--ctstate' in options and packet.get('state','NEW') not in options['--ctstate'].split(','):match=False
   if '--ctdir' in options and packet.get('dir')!=options['--ctdir']:match=False
   if not match:continue
   jump=options['-j'];out=jump if jump in ['ACCEPT','DROP','RETURN'] else visit(jump,packet)
   if out!='RETURN' or jump=='RETURN':return out
  return 'RETURN'
 def packet(port=8080,proto='tcp',dst=internal,reply=False):
  value={'i':iface,'o':site,'src':client,'dst':dst,'proto':proto,'dport':port,'sport':55000}
  if reply:value={'i':site,'o':iface,'src':internal,'dst':client,'proto':proto,'sport':port,'dport':55000,'state':'ESTABLISHED'}
  return value
 n['block_access'](p);n['ensure_access_guard'](p)
 # Simulate network-start exposing the owned chain in front of foreign ACCEPT.
 chains[('filter','FORWARD')]+=[['-j',gate],['-j',base],['-j','ACCEPT']]
 # A legacy blanket Internal ACCEPT must remain unreachable behind the guard.
 chains[('filter',base)].append(['-i',iface,'-s',p['clientSubnet'],'-d',internal+'/32','-j','ACCEPT'])
 assert visit('FORWARD',packet(p['dnsPort'],'udp'))=='DROP'
 n['unblock_access'](p)
 assert visit('FORWARD',packet(p['dnsPort'],'udp'))=='ACCEPT'
 assert visit('FORWARD',packet(p['dnsPort'],'tcp',reply=True))=='ACCEPT'
 for port in [22,3001,18090,18443,15432,8080]:assert visit('FORWARD',packet(port))=='DROP',port
 assert visit('FORWARD',packet(dst='10.204.0.11'))=='DROP'
 dto=r['request'];config=n['render'](p,dto['services'],dto['generation']);n['create_chains'](config);n['attach'](p,config)
 state={'generation':dto['generation'],'rendererVersion':3};n['check_hooks'](config);n['check_access'](p,state,config)
 for port,proto in [(8080,'tcp'),(8081,'tcp'),(5433,'tcp'),(8082,'udp')]:
  assert visit('FORWARD',packet(port,proto))=='ACCEPT';assert visit('FORWARD',packet(port,proto,reply=True))=='ACCEPT'
 assert visit('FORWARD',packet(8082,'tcp'))=='DROP'
 lease=False;assert visit('FORWARD',packet(8080))=='DROP';lease=True
 n['detach'](config)
 assert visit('FORWARD',packet(8080))=='DROP';assert visit('FORWARD',packet(18443))=='DROP'
 n['attach'](p,config);assert visit('FORWARD',packet(8080))=='ACCEPT'
 n['block_access'](p);n['block_access'](p)
 assert visit('FORWARD',packet(8080))=='DROP'
 # Stop removes the site hook, but the persistent blocker still precedes foreign rules.
 chains[('filter','FORWARD')].remove(['-j',base]);assert visit('FORWARD',packet(8080))=='DROP'
 chains[('filter','FORWARD')].insert(2,['-j',base]);n['unblock_access'](p)
 n['check_access'](p,state,config)
 chains[('filter',n['access_chain'](p)['name'])].insert(0,['-j','ACCEPT'])
 try:n['check_access'](p,state,config)
 except Exception:pass
 else:raise AssertionError('modified guard accepted')
print('access transitions verified')
`;

const SERVICES_TRANSACTION_FIXTURE=String.raw`
import sys,json,types,pathlib,os,copy,stat
r=json.load(sys.stdin);base=pathlib.Path(r['directory']);sys.modules['fcntl']=types.SimpleNamespace(LOCK_SH=1,LOCK_EX=2,LOCK_NB=4,flock=lambda *a:None)
if not hasattr(os,'O_NOFOLLOW'):os.O_NOFOLLOW=0
if not hasattr(os,'fchmod'):os.fchmod=lambda *a:None
original_symlink=os.symlink;original_unlink=os.unlink;original_exists=pathlib.Path.exists;original_islink=pathlib.Path.is_symlink
links={};pathlib.Path.exists=lambda p: str(p) in links or original_exists(p);pathlib.Path.is_symlink=lambda p:str(p) in links or original_islink(p)
os.symlink=lambda target,p:links.__setitem__(str(p),str(target))
def unlink(p,*a,**k):
 if str(p) in links:del links[str(p)]
 else:original_unlink(p,*a,**k)
os.unlink=unlink
for scenario in ['plan','apply','reload-failure','rollback-failure','interrupted','pending','conflict']:
 root=base/scenario;root.mkdir();state=root/'services';state.mkdir();(state/'tasks').mkdir();(state/'releases').mkdir();(root/'deploy.lock').write_bytes(b'')
 p=copy.deepcopy(r['policy']);p['root']=str(root);(state/'owner').write_text('QPJOY_SERVICES_V1:'+p['deploymentId'])
 n={'__name__':'fixture','__file__':str(root/'releases'/'fixture'/'services-sync.py')};exec(r['source'],n);n['ROOT']=root;n['STATE']=state;n['policy']=lambda:p
 n['directory']=lambda path: n['require'](pathlib.Path(path).is_dir())
 def read(path,optional=False):
  try:return pathlib.Path(path).read_bytes()
  except FileNotFoundError:
   if optional:return None
   raise
 n['read']=read;n['peer_gate']=lambda p:None;n['vhost']=lambda p:root/'nginx.conf'
 n['switch']=lambda path,target:links.__setitem__(str(path),str(target))
 n['trusted_link']=lambda path,target:n['require'](links.get(str(path))==str(target))
 chains={('filter',p['peerGate']['forward']):[['-m','comment','--comment',p['peerGate']['comment'],'-j',p['peerGate']['chain']]],('filter','FORWARD'):[],('filter','INPUT'):[],('nat','PREROUTING'):[],('nat','POSTROUTING'):[]};commands=[];reloads=[]
 def ipt(table,args,optional=False):
  commands.append(['iptables',table,*args]);op,name=args[:2];key=(table,name)
  if op=='-S':return (1,'') if key not in chains else (0,'\n'.join('-A '+name+' '+__import__('shlex').join(row) for row in chains[key]))
  if op=='-C':return (0 if args[2:] in chains.get(key,[]) else 1,'')
  if op=='-N':assert key not in chains;chains[key]=[]
  elif op=='-A':chains[key].append(args[2:])
  elif op=='-I':chains[key].insert(int(args[2])-1,args[3:])
  elif op=='-D':chains[key].remove(args[2:])
  else:raise AssertionError(args)
  return 0,''
 n['ipt']=ipt
 n['ensure_access_guard'](p)
 def command(args,optional=False):
  commands.append(args)
  if args[0]=='/usr/sbin/nginx':return 0,'# configuration file /etc/nginx/nginx.conf:\nhttp {}'
  if args[0]=='/usr/sbin/iptables-save':return 0,''
  if args[0]=='/usr/bin/ss':
   if scenario=='conflict':return 0,'LISTEN users:(("other",pid=88,fd=1))'
   target=links.get(str(state/'current'));port=args[-1].split(':')[-1]
   listening=target and reloads and ('listen '+port+' ssl;') in (pathlib.Path(target)/'nginx.conf').read_text()
   return 0,'LISTEN users:(("nginx",pid=77,fd=1))' if listening else ''
  assert args==['/usr/bin/systemctl','reload','nginx.service'];reloads.append(1)
  if scenario=='interrupted' and len(reloads)==1:n['interrupted'](15,None)
  if scenario=='reload-failure' and len(reloads)==1:raise ValueError('reload failed')
  if scenario=='rollback-failure':raise ValueError('every reload failed')
  return 0,''
 n['command']=command;dto=copy.deepcopy(r['request']);before={str(x):x.read_bytes() for x in root.rglob('*') if x.is_file()}
 if scenario=='plan':dto['kind']='services.plan'
 if scenario=='pending':
  (state/'pending.json').write_text('{"status":"pending"}');status={k:dto[k] for k in ['schemaVersion','deploymentId','profileHash','requestId']};status['kind']='services.status';assert n['accept'](status)['status']=='unknown';continue
 if scenario=='conflict':
  try:n['accept'](dto)
  except Exception:pass
  else:raise AssertionError('foreign listener accepted')
  assert before=={str(x):x.read_bytes() for x in root.rglob('*') if x.is_file()};continue
 result=n['accept'](dto)
 if scenario=='plan':
  assert result['status']=='planned';assert before=={str(x):x.read_bytes() for x in root.rglob('*') if x.is_file()};assert not reloads;continue
 if scenario=='apply':
  assert result['status']=='applied',result;assert len(reloads)==1;assert n['accept'](dto)['status']=='applied';assert len(reloads)==1
  status={k:dto[k] for k in ['schemaVersion','deploymentId','profileHash','requestId']};status['kind']='services.status';check=n['accept'](status);assert check['services']==dto['services'] and check['task']['status']=='applied'
  locks=[];n['fcntl'].flock=lambda fd,mode:locks.append(mode)
  assert n['accept'](status)['serviceAccess']=='published-services';assert locks[-1]==n['fcntl'].LOCK_SH|n['fcntl'].LOCK_NB
  n['fcntl'].flock=lambda *args:(_ for _ in ()).throw(BlockingIOError('deployment is changing'))
  try:n['accept'](status)
  except BlockingIOError:pass
  else:raise AssertionError('status bypassed mutation lock')
  n['fcntl'].flock=lambda *args:None
  guarded=chains[('filter',n['access_chain'](p)['name'])];guarded.insert(0,['-j','ACCEPT'])
  replay=copy.deepcopy(dto);replay['requestId']='reused-new-id'
  for changed in [dto,replay,status]:
   try:n['accept'](changed)
   except Exception:pass
   else:raise AssertionError('drifted access guard reported successful')
  guarded.pop(0)
  # Reboot restore may recreate missing chains, preserving the peer gate first.
  n['restore']();assert chains[('filter',p['peerGate']['forward'])][0][-1]==p['peerGate']['chain']
  # A port change is a new immutable generation, with a matching revision.
  second=copy.deepcopy(dto);second['requestId']='request-0002';second['expectedRevision']=1;second['revision']=2;second['services'][-1]['domesticPort']=8444;second['generation']=n['digest'](second['services'])
  assert n['accept'](second)['status']=='applied';assert n['load_state'](p)[0]['revision']==2
 elif scenario=='rollback-failure':assert result['status']=='rollback-failed' and (state/'pending.json').exists()
 else:assert result['status']=='rolled-back',result;assert not (state/'current').exists() and not (root/'nginx.conf').exists() and not (state/'state.json').exists();assert not (state/'pending.json').exists()
print('scenarios: 7')
`;

const SERVICES_UPGRADE_FIXTURE=String.raw`
import sys,json,types,pathlib,os,copy,stat,hashlib
r=json.load(sys.stdin);base=pathlib.Path(r['directory']);sys.modules['fcntl']=types.SimpleNamespace(LOCK_EX=2,LOCK_NB=4,flock=lambda *a:None)
if not hasattr(os,'O_NOFOLLOW'):os.O_NOFOLLOW=0
if not hasattr(os,'fchmod'):os.fchmod=lambda *a:None
os.geteuid=lambda:0;links={};original_lstat=pathlib.Path.lstat;original_exists=pathlib.Path.exists;original_islink=pathlib.Path.is_symlink;original_readlink=os.readlink
pathlib.Path.lstat=lambda p:types.SimpleNamespace(st_mode=stat.S_IFLNK|0o777,st_uid=0) if str(p) in links else original_lstat(p)
pathlib.Path.exists=lambda p:str(p) in links or original_exists(p);pathlib.Path.is_symlink=lambda p:str(p) in links or original_islink(p)
os.readlink=lambda p:links[str(p)] if str(p) in links else original_readlink(p)
for scenario in ['plan','apply','initialize-failure','commit-failure','interrupted','tampered','pending','published','published-v2','published-prepare-failure','published-reload-failure','published-commit-failure']:
 root=base/scenario;root.mkdir();(root/'releases').mkdir();e=copy.deepcopy(r['settings']);e['root']=str(root);e['apply']=scenario!='plan';e['restoreCommand']='/usr/bin/python3 -I -B '+str(root)+'/current/services-sync.py --restore'
 e['publicCertificate']={'certificateFile':str(root)+'/current/server.crt','privateKeyFile':str(root)+'/current/server.key'}
 n={'EXPECTED':e,'__name__':'fixture'};exec(r['source'],n)
 n['directory']=lambda p,private=False:pathlib.Path(p);n['ancestors']=lambda p:None;n['read_owned']=lambda p,mode=None:pathlib.Path(p).read_bytes()
 n['trusted_link']=lambda p,target:n['require'](links.get(str(p))==str(target));n['switch_current']=lambda root,target:links.__setitem__(str(root/'current'),str(target))
 n['verify_links']=lambda *args:{'wg':123,'peer':456};n['unchanged_services']=lambda before:n['require'](before=={'wg':123,'peer':456})
 names=['wireguard.conf','nginx.conf','network-apply.sh','network-remove.sh','network-start.sh','network-stop.sh','network.service','server.crt','server.key','ca.crt','peer-sync.py','peer-policy.json','peer-base.conf','peer-watchdog.service']
 contents={name:('owned fixture '+name+'\n').encode() for name in names};contents['peer-sync.py']=b'def main(): pass\n';contents['network-start.sh']=("#!/bin/sh\nset -eu\n/bin/sh '"+str(root)+"/current/network-apply.sh'\n").encode();contents['network-stop.sh']=b'#!/bin/sh\nset -eu\n'
 contents['network-apply.sh']=("ipt -t filter -A QPL"+e['suffix']+"DFW -m comment --comment 'qpjoy:"+e['deploymentId']+":domestic:fixture' -j RETURN\n").encode()
 contents['peer-policy.json']=n['encoded']({'schemaVersion':1,'deploymentId':e['deploymentId'],'profileHash':e['profileHash'],'root':str(root),'interface':'qpl-'+e['suffix'][:8]+'-d','clientSubnet':e['clientSubnet'],'sshUser':e['sshUser'],'gateChain':'QPL'+e['suffix']+'DG','forwardChain':'QPL'+e['suffix']+'DFW','gateComment':'test-gate'})
 manifest={'schemaVersion':1,'deploymentId':e['deploymentId'],'interface':'qpl-'+e['suffix'][:8]+'-d','domesticAddress':e['domesticAddress'],'clientSubnet':e['clientSubnet'],'wireguardPort':e['wireguardPort'],'publicPort':e['publicPort'],'hostname':e['hostname'],'control':{'unit':'qpjoy-'+e['suffix']+'-peers.service','sshUser':e['sshUser']},'files':[{'name':name,'sha256':n['digest'](contents[name]),'mode':'0700' if name.endswith('.sh') else '0600'} for name in names]}
 published=scenario.startswith('published')
 if published:
  manifest,contents,_,_=n['materials'](manifest,contents)
  contents['services-sync.py']+=b'\n# prior controller release\n'
  previous_policy=json.loads(contents['services-policy.json']);previous_policy.pop('publicCertificate');contents['services-policy.json']=n['encoded'](previous_policy)
  for row in manifest['files']:row['sha256']=n['digest'](contents[row['name']])
 raw=n['encoded'](manifest);oldid=n['digest'](raw);old=root/'releases'/oldid;old.mkdir()
 for name,value in contents.items():(old/name).write_bytes(value)
 (old/'manifest.json').write_bytes(raw);(old/'SHA256SUMS').write_bytes((''.join(row['sha256']+'  '+row['name']+'\n' for row in manifest['files'])+oldid+'  manifest.json\n').encode())
 (root/'owner').write_bytes(('QPJOY_DEPLOYMENT_V1:'+e['deploymentId']+'\n').encode());(root/'deploy.lock').write_bytes(b'');links[str(root/'current')]=str(old)
 receipt={'schemaVersion':1,'deploymentId':e['deploymentId'],'releaseId':oldid,'stage':'network-installed','h2iVerified':False};receiptbytes=n['encoded'](receipt);(root/'receipt.json').write_bytes(receiptbytes)
 chains={('filter','QPL'+e['suffix']+'DFW'):[['-m','comment','--comment','test-gate','-j','QPL'+e['suffix']+'DG']],('filter','FORWARD'):[],('filter','INPUT'):[],('nat','PREROUTING'):[],('nat','POSTROUTING'):[]}
 def ipt(table,args,optional=False):
  op,name=args[:2];key=(table,name)
  if op=='-S':return (1,'') if key not in chains else (0,'\n'.join('-A '+name+' '+__import__('shlex').join(row) for row in chains[key]))
  if op=='-C':return (0 if args[2:] in chains.get(key,[]) else 1,'')
  if op=='-N':assert key not in chains;chains[key]=[]
  elif op=='-A':chains[key].append(args[2:])
  elif op=='-I':chains[key].insert(int(args[2])-1,args[3:])
  elif op=='-D':chains[key].remove(args[2:])
  else:raise AssertionError(args)
  return 0,''
 def prepare_module(source,module):
  __import__('builtins').exec(source,module)
  if source!=e['executor']:return
  module['directory']=lambda p:n['require'](pathlib.Path(p).is_dir())
  def read(path,optional=False):
   try:return pathlib.Path(path).read_bytes()
   except FileNotFoundError:
    if optional:return None
    raise
  module['read']=read;module['trusted_link']=lambda p,target:n['require'](links.get(str(p))==str(target))
  module['switch']=lambda p,target:links.__setitem__(str(p),str(target))
  module['peer_gate']=lambda p:None;module['ipt']=ipt
  if scenario=='published-prepare-failure':module['publish']=lambda *args:(_ for _ in ()).throw(ValueError('publish failed after access guard'))
 n['exec']=prepare_module
 if published:
  state=root/'services';state.mkdir();(state/'tasks').mkdir();(state/'releases').mkdir();(state/'owner').write_bytes(('QPJOY_SERVICES_V1:'+e['deploymentId']+'\n').encode())
  module={'__name__':'fixture','__file__':str(old/'services-sync.py')};prepare_module(e['executor'],module)
  dto=r['request'];saved={'schemaVersion':1,'deploymentId':e['deploymentId'],'requestId':dto['requestId'],'revision':dto['revision'],'generation':dto['generation'],'services':dto['services']}
  if scenario=='published-v2':saved['rendererVersion']=2
  prior=module['render_state'](previous_policy,saved);previous_target=module['state_target'](saved);previous_target.mkdir()
  (previous_target/'nginx.conf').write_bytes(prior['nginx'].encode());(previous_target/'firewall.json').write_bytes(module['compact'](prior['firewall']).encode());(previous_target/'spec.json').write_bytes(module['compact'](saved['services']).encode())
  (state/'state.json').write_bytes(module['compact'](saved).encode());service_bytes=(state/'state.json').read_bytes()
  module['create_chains'](prior);module['attach'](previous_policy,prior)
  links[str(state/'current')]=str(previous_target);links[str(module['vhost'](previous_policy))]=str(state/'current'/'nginx.conf')
 if scenario=='tampered':(old/'wireguard.conf').write_bytes(b'foreign')
 if scenario=='pending':(root/'services-controller-upgrade.json').write_text('{"status":"pending"}')
 initial={str(p):p.read_bytes() for p in root.rglob('*') if p.is_file()};commands=[];atomic=n['atomic_file'];receiptwrites=[];reloads=[]
 def write(path,value,mode=0o600):
  if pathlib.Path(path)==root/'receipt.json':
   receiptwrites.append(1)
   if scenario in ['commit-failure','published-commit-failure'] and len(receiptwrites)==1:raise ValueError('simulated receipt failure')
  return atomic(path,value,mode)
 n['atomic_file']=write
 def command(args):
  commands.append(args)
  if args==['/usr/sbin/nginx','-t']:return ''
  if args==['/usr/bin/systemctl','reload','nginx.service']:
   reloads.append(1)
   if scenario=='published-reload-failure' and len(reloads)==1:raise ValueError('reload failed')
   return ''
  assert args[:3]==['/usr/bin/python3','-I','-B'] and args[-1]=='--restore'
  if scenario=='initialize-failure':raise ValueError('initialize failed')
  if scenario=='interrupted':n['interrupted'](15,None)
  source=pathlib.Path(args[3]);module={'__name__':'fixture','__file__':str(source)};prepare_module(source.read_text(encoding='utf8'),module)
  module['directory']=lambda p:None
  def read(path,optional=False):
   try:return pathlib.Path(path).read_bytes()
   except FileNotFoundError:
    if optional:return None
    raise
  module['read']=read;module['vhost']=lambda p:root/'nginx-services.conf';module['restore']();return ''
 n['command']=command;outcome,previous,new,stage=n['install']()
 if scenario=='plan':assert outcome=='planned',(outcome,stage);assert initial=={str(p):p.read_bytes() for p in root.rglob('*') if p.is_file()};assert not commands
 elif scenario in ['published','published-v2']:
  assert outcome=='installed',(outcome,stage)
  upgraded=json.loads((state/'state.json').read_bytes());assert upgraded=={**saved,'rendererVersion':3}
  assert links[str(state/'current')]==str(state/'releases'/(saved['generation']+'-access-v3'))
  assert 'error_page 497 = @plain_http;' in pathlib.Path(links[str(state/'current')],'nginx.conf').read_text()
  assert (previous_target/'nginx.conf').read_text()==prior['nginx'];assert len(reloads)==1
  assert all(cmd[0]!='/usr/bin/python3' for cmd in commands)
  assert n['install']()[0]=='already-current';assert len(reloads)==1
 elif scenario=='apply':
  assert outcome=='installed',(outcome,stage);target=root/'releases'/new;assert links[str(root/'current')]==str(target);assert json.loads((root/'receipt.json').read_bytes())['releaseId']==new
  _,updated,data,_=n['validate_release'](root,new)
  for name,value in contents.items():assert (old/name).read_bytes()==value
  for name in names:
   if name not in ['peer-sync.py','network-start.sh','network-stop.sh']:assert data[name]==contents[name]
  assert data['peer-sync-base.py']==contents['peer-sync.py'];assert len(commands)==1
  assert n['install']()[0]=='already-current';assert len(commands)==1
 elif scenario in ['tampered','pending']:assert outcome=='preflight-blocked';assert not commands;assert links[str(root/'current')]==str(old)
 else:
  assert outcome=='rolled-back',(outcome,stage);assert links[str(root/'current')]==str(old) and (root/'receipt.json').read_bytes()==receiptbytes
  if published:
   assert links[str(state/'current')]==str(previous_target) and (state/'state.json').read_bytes()==service_bytes
   scenario='published-retry';e['apply']=False;assert n['install']()[0]=='planned'
print('upgrade scenarios: 12')
`;
