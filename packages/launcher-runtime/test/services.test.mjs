import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile,mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as httpServer } from 'node:http';
import { request } from 'node:https';
import { createServer,createConnection } from 'node:net';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ensurePki } from '../src/pki.mjs';
import { ServiceGateway,gatewayBindFailure } from '../src/service-gateway.mjs';
import { validateServiceRules,serviceGeneration } from '../src/service-rules.mjs';
import { createServiceManager } from '../src/service-manager.mjs';
import { isNativeConsoleRequest } from '../src/native-services-api.mjs';

const base=JSON.parse(await readFile(new URL('../../launcher-bootstrap/examples/windows-internal.example.json',import.meta.url),'utf8'));
const profile=()=>{const p=structuredClone(base);p.network.subnet='127.0.0.0/24';p.network.internalAddress='127.0.0.2';p.network.domesticAddress='127.0.0.3';p.access.dns.server='127.0.0.2';return p;};
const rule=(port=48081)=>({id:'sample',name:'本机应用',protocol:'http',upstream:{host:'127.0.0.1',port:48080,scheme:'http'},internalPort:port,domesticPort:port,access:'h2i',enabled:true});
async function listen(server,host='127.0.0.1'){await new Promise(resolve=>server.listen(0,host,resolve));return server.address().port;}
async function freePort(host='127.0.0.2'){const server=createServer(),port=await listen(server,host);await new Promise(resolve=>server.close(resolve));return port;}
async function freeUdpPort(){const socket=createSocket('udp4');socket.bind(0,'127.0.0.2');await once(socket,'listening');const port=socket.address().port;await new Promise(resolve=>socket.close(resolve));return port;}
async function businessProcess(t,host){
 const script=`const http=require('node:http');const server=http.createServer((req,res)=>{if(req.socket.remoteAddress!=='127.0.0.1'){res.writeHead(403).end();return;}res.end('fixture-business');});server.listen(0,process.argv[1],()=>process.stdout.write(String(server.address().port)+'\\n'));process.stdin.resume();process.stdin.once('end',()=>{server.close();server.closeAllConnections();});`;
 const child=spawn(process.execPath,['-e',script,host],{stdio:['pipe','pipe','pipe'],windowsHide:true});
 const closed=new Promise(resolve=>child.once('close',resolve));
 t.after(async()=>{child.stdin.end();const timer=setTimeout(()=>child.kill(),3000);try{await closed;}finally{clearTimeout(timer);}});
 const port=await new Promise((resolve,reject)=>{
  let output='';const timer=setTimeout(()=>reject(new Error('Business fixture did not start')),10000);
  const finish=(error,value)=>{clearTimeout(timer);child.stdout.removeListener('data',data);error?reject(error):resolve(value);};
  const data=chunk=>{output+=chunk;if(output.includes('\n')){const value=Number(output.trim());finish(Number.isInteger(value)&&value>0&&value<=65535?null:new Error('Invalid fixture port'),value);}};
  child.stdout.on('data',data);child.once('error',()=>finish(new Error('Business fixture could not start')));child.once('exit',()=>finish(new Error('Business fixture exited')));
 });
 return {port,child};
}

test('rules reserve control/database ports and reject raw commands, remote upstreams and collisions',()=>{
 const p=profile();assert.equal(validateServiceRules(p,[rule()])[0].domesticPort,48081);
 for(const bad of [{...rule(),command:'test'},{...rule(),upstream:{host:'8.8.8.8',port:80,scheme:'http'}},{...rule(),upstream:{host:'127.0.0.1',port:18090,scheme:'http'}},{...rule(),internalPort:53},{...rule(),domesticPort:443,access:'public'}])assert.throws(()=>validateServiceRules(p,[bad]));
 assert.throws(()=>validateServiceRules(p,[rule(),{...rule(),id:'second'}]));
 assert.equal(validateServiceRules(p,[rule(),{...rule(),id:'second',enabled:false}]).length,2);
});
test('HTTPS gateway streams, strips privileged headers, rejects unauthorised peers and preserves business on conflict',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'qp-gateway-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const material=await ensurePki(dir,'gateway-test',['127.0.0.2']);const tls=Object.fromEntries(await Promise.all([['ca',material.caFile],['cert',material.certFile],['key',material.keyFile]].map(async([k,v])=>[k,await readFile(v)])));
 const upstream=httpServer((req,res)=>{assert.equal(req.headers['x-mx-ops-token'],undefined);res.end('business unchanged');});const businessPort=await listen(upstream);t.after(()=>new Promise(resolve=>upstream.close(resolve)));
 const peers=new Set(['127.0.0.1']),gateway=new ServiceGateway(profile(),tls,{peers:()=>peers});t.after(()=>gateway.close());
 const mapping={...rule(await freePort()),upstream:{host:'127.0.0.1',port:businessPort,scheme:'http'}};await gateway.apply([mapping]);
 const get=()=>new Promise((resolve,reject)=>{const req=request({hostname:'127.0.0.2',localAddress:'127.0.0.1',port:mapping.internalPort,agent:false,ca:tls.ca,headers:{'x-mx-ops-token':'never-forward'}},res=>{let value='';res.on('data',c=>value+=c);res.on('end',()=>resolve(value));});req.on('error',reject);req.end();});
 assert.equal(await get(),'business unchanged');
 const occupied=createServer();const busy=await listen(occupied,'127.0.0.2');t.after(()=>new Promise(resolve=>occupied.close(resolve)));
 await assert.rejects(gateway.apply([{...mapping,internalPort:busy}]),error=>['SERVICE_BIND_EADDRINUSE','SERVICE_BIND_EACCES'].includes(error.code));assert.equal(await get(),'business unchanged');
 peers.clear();await assert.rejects(get());assert.equal(upstream.listening,true);
});
test('TCP and UDP gateway enforce live leases and disabling only removes gateway sockets',async t=>{
 const peers=new Set(['127.0.0.1']),gateway=new ServiceGateway(profile(),{}, {peers:()=>peers});t.after(()=>gateway.close());
 const upstream=createServer(s=>s.pipe(s));const port=await listen(upstream);t.after(()=>new Promise(resolve=>upstream.close(resolve)));
 const mapping={...rule(await freePort()),protocol:'tcp',upstream:{host:'127.0.0.1',port}};await gateway.apply([mapping]);
 const client=createConnection({host:'127.0.0.2',localAddress:'127.0.0.1',port:mapping.internalPort});client.on('error',()=>{});await once(client,'connect');client.write('echo');assert.equal(String((await once(client,'data'))[0]),'echo');
 const closed=once(client,'close');peers.clear();gateway.expire();await closed;assert.equal(upstream.listening,true);
 const udp=createSocket('udp4');udp.on('message',(data,r)=>udp.send(data,r.port,r.address));udp.bind(0,'127.0.0.1');await once(udp,'listening');t.after(()=>udp.close());
 const udpRule={...mapping,internalPort:await freeUdpPort(),protocol:'udp',upstream:{host:'127.0.0.1',port:udp.address().port}};peers.add('127.0.0.1');await gateway.apply([udpRule]);
 const packet=createSocket('udp4');packet.bind(0,'127.0.0.1');await once(packet,'listening');t.after(()=>packet.close());packet.send('datagram',udpRule.internalPort,'127.0.0.2');assert.equal(String((await once(packet,'message'))[0]),'datagram');
 await gateway.apply([{...udpRule,enabled:false}]);assert.equal(gateway.status().listeners.length,0);assert.ok(udp.address().port);
});

test('public HTTP preserves POST body and scheme from Domestic while H2I peers cannot spoof it',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'qp-http-scheme-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const material=await ensurePki(dir,'http-scheme',['127.0.0.2']);const tls=Object.fromEntries(await Promise.all([['ca',material.caFile],['cert',material.certFile],['key',material.keyFile]].map(async([key,file])=>[key,await readFile(file)])));
 const business=httpServer(async(req,res)=>{let body='';for await(const data of req)body+=data;res.end(JSON.stringify({method:req.method,url:req.url,body,scheme:req.headers['x-forwarded-proto'],host:req.headers['x-forwarded-host']}));});
 const businessPort=await listen(business);t.after(()=>new Promise(resolve=>business.close(resolve)));
 const gateway=new ServiceGateway(profile(),tls,{peers:()=>new Set(['127.0.0.1'])});t.after(()=>gateway.close());
 const mapping={...rule(await freePort()),access:'public',upstream:{host:'127.0.0.1',port:businessPort,scheme:'http'}};await gateway.apply([mapping]);
 const post=source=>new Promise((resolve,reject)=>{const req=request({hostname:'127.0.0.2',localAddress:source,port:mapping.internalPort,path:'/post?q=1',method:'POST',ca:tls.ca,agent:false,headers:{'x-forwarded-proto':'http','x-forwarded-host':'attacker.example'}},res=>{let body='';res.on('data',data=>body+=data);res.on('end',()=>resolve(JSON.parse(body)));});req.on('error',reject);req.end('preserve request body');});
 assert.deepEqual(await post('127.0.0.3'),{method:'POST',url:'/post?q=1',body:'preserve request body',scheme:'http',host:`203.0.113.10:${mapping.domesticPort}`});
 assert.equal((await post('127.0.0.1')).scheme,'https');
});

test('bind errors distinguish occupied ports, system restrictions and absent tunnel addresses without raw error text',()=>{
 const mapping={...rule(3001),upstream:{host:'127.0.0.1',port:3001,scheme:'http'}};
 for(const code of ['EADDRINUSE','EACCES','EADDRNOTAVAIL']) {
  const error=gatewayBindFailure(code,mapping);assert.equal(error.code,'SERVICE_BIND_'+code);
  if(code==='EADDRNOTAVAIL'){assert.match(error.message,/隧道地址尚未就绪/);assert.doesNotMatch(error.message,/已被占用/);}
  else {assert.match(error.message,/只更换 Internal 转发端口/);assert.match(error.message,/目标业务端口和 Domestic 端口可保持不变/);assert.match(error.message,/0\.0\.0\.0/);}
 }
 assert.match(gatewayBindFailure('EACCES',mapping).message,/系统保留端口或权限限制/);
 const unknown=gatewayBindFailure('private-error-with-command-or-secret',mapping);
 assert.equal(unknown.code,'GATEWAY_LISTENER_FAILED');assert.doesNotMatch(unknown.message,/private|command|secret|已被占用/);
});

for(const businessHost of ['0.0.0.0','127.0.0.1'])test(`HTTP business bound to ${businessHost} preserves its listener and supports an appropriate Internal port`,async t=>{
 const directory=await mkdtemp(join(tmpdir(),'qp-gateway-binding-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const material=await ensurePki(directory,'gateway-binding-test',['127.0.0.2']);
 const tls=Object.fromEntries(await Promise.all([['ca',material.caFile],['cert',material.certFile],['key',material.keyFile]].map(async([key,file])=>[key,await readFile(file)])));
 const {port:businessPort,child:upstream}=await businessProcess(t,businessHost);
 const gateway=new ServiceGateway(profile(),tls);t.after(()=>gateway.close());
 const mapping={...rule(businessPort),access:'public',upstream:{host:'127.0.0.1',port:businessPort,scheme:'http'}};
 const get=port=>new Promise((resolve,reject)=>{const req=request({hostname:'127.0.0.2',localAddress:'127.0.0.3',port,agent:false,ca:tls.ca},res=>{let text='';res.on('data',chunk=>text+=chunk);res.on('end',()=>resolve(text));});req.once('error',reject);req.end();});
 let applied=mapping;
 if(businessHost==='0.0.0.0') {
  let bindFailure;
  try{await gateway.apply([mapping]);}catch(error){bindFailure=error;}
  // Windows can allow a specific loopback listener beside a wildcard listener;
  // that does not establish that the real tunnel adapter permits the same bind.
  if(bindFailure){
   assert.ok(['SERVICE_BIND_EADDRINUSE','SERVICE_BIND_EACCES'].includes(bindFailure.code));assert.match(bindFailure.message,/只更换 Internal 转发端口/);
   assert.deepEqual(gateway.status().listeners,[]);
  }else{assert.equal(await get(businessPort),'fixture-business');}
  assert.equal(upstream.exitCode,null);
  assert.equal(await(await fetch(`http://127.0.0.1:${businessPort}`,{headers:{Connection:'close'}})).text(),'fixture-business');
  applied={...mapping,internalPort:await freePort()};assert.notEqual(applied.internalPort,businessPort);
 }
 await gateway.apply([applied]);
 assert.equal(gateway.rules[0].domesticPort,businessPort);assert.equal(gateway.rules[0].upstream.port,businessPort);
 assert.equal(await get(applied.internalPort),'fixture-business');assert.equal(upstream.exitCode,null);
 assert.equal(gateway.status().listeners[0].port,applied.internalPort);
});

async function managerFixture(t,mode='normal',dependencies={}){
 const p=profile(),runtime={profile:p};const files=new Map();let remoteRevision=0,remoteGeneration=null,applies=0,gatewayFailure=null;
 const io={directory:async()=>'/fixture',read:async path=>structuredClone(files.get(path)||null),write:async(path,value)=>{
  files.set(path,structuredClone(value));if(path.endsWith('gateway-desired.json'))files.set(join('/fixture','gateway-status.json'),{deploymentId:p.deploymentId,requestId:value.requestId,generation:value.generation,phase:gatewayFailure?'failed':'ready',...(gatewayFailure?{error:gatewayFailure}:{}),checkedAt:new Date().toISOString()});
 },delay:async()=>{},remote:async(_runtime,request)=>{
  if(request.kind==='services.status')return {status:'status',capability:'services-v1',revision:remoteRevision,generation:remoteGeneration};
  if(request.kind==='services.plan')return {status:'planned'};applies++;
  if(mode==='reject')return {status:'rolled-back'};
  remoteRevision=request.revision;remoteGeneration=request.generation;return {status:mode==='lost-response'?'unknown':'applied'};
 },...dependencies};const manager=await createServiceManager(runtime,io);t.after(()=>manager.close());return {manager,files,runtime,io,applies:()=>applies,failGateway(error){gatewayFailure=error;}};
}
async function finished(manager,id){for(let i=0;i<100;i++){const task=manager.task(id);if(['completed','failed'].includes(task.status))return task;await delay(5);}throw new Error('Task did not settle');}
test('HTTP availability waits for a matching remote renderer receipt and shares pending read-only probes',async t=>{
 let complete,calls=0;
 const {manager}=await managerFixture(t,'normal',{remote:async(_runtime,request)=>{assert.equal(request.kind,'services.status');calls++;return new Promise(resolve=>{complete=resolve;});}});
 assert.equal((await manager.get()).capabilities.publicHttp,false);
 assert.equal((await manager.get()).capabilities.publicHttp,false);assert.equal(calls,1);
 complete({status:'status',capability:'services-v1',revision:0,publicHttp:true});await delay(0);
 assert.equal((await manager.get()).capabilities.publicHttp,true);assert.equal(calls,1);
 const legacy=await managerFixture(t);assert.equal((await legacy.manager.get()).capabilities.publicHttp,false);await delay(0);
 assert.equal((await legacy.manager.get()).capabilities.publicHttp,false);
});
test('service manager is idempotent, checks revision, and reconciles a lost Domestic success reply',async t=>{
 const {manager,applies}=await managerFixture(t,'lost-response'),input={expectedRevision:0,requestId:'request-first',services:[rule()]};
 await manager.put(input);assert.equal((await finished(manager,input.requestId)).status,'completed');
 assert.equal((await manager.get()).appliedRevision,1);assert.deepEqual(await manager.put(input),{taskId:input.requestId,revision:1});assert.equal(applies(),1);
 await assert.rejects(manager.put({...input,requestId:'request-stale'}),{code:'SERVICE_REVISION_CONFLICT'});
 await assert.rejects(manager.put({...input,services:[]}),{code:'SERVICE_REQUEST_CONFLICT'});
});
test('the current unconfirmed request can be retried once its remote status is available',async t=>{
 let unavailable=true,remoteRevision=0,remoteGeneration=null,applies=0;
 const {manager}=await managerFixture(t,'normal',{remote:async(_runtime,request)=>{
  if(request.kind==='services.status')return unavailable?{status:'unknown'}:{status:'status',capability:'services-v1',revision:remoteRevision,generation:remoteGeneration};
  if(request.kind==='services.plan')return {status:'planned'};
  applies++;remoteRevision=request.revision;remoteGeneration=request.generation;return {status:'applied'};
 }});
 const input={expectedRevision:0,requestId:'request-current-unconfirmed',services:[rule()]};
 const accepted=await manager.put(input),failed=await finished(manager,input.requestId);
 assert.equal(failed.error.code,'SERVICE_REMOTE_UNCONFIRMED');assert.equal(applies,0);
 unavailable=false;
 assert.deepEqual(await manager.put(input),accepted);
 assert.equal((await finished(manager,input.requestId)).status,'completed');assert.equal(applies,1);
 const status=await manager.get();assert.equal(status.revision,1);assert.deepEqual(status.appliedServices,[rule()]);
});

test('an unconfirmed request cannot replay an old full list after a later writer advances the revision',async t=>{
 let unavailable=true,remoteRevision=0,remoteGeneration=null,applies=0;
 const {manager,files}=await managerFixture(t,'normal',{remote:async(_runtime,request)=>{
  if(request.kind==='services.status')return unavailable?{status:'unknown'}:{status:'status',capability:'services-v1',revision:remoteRevision,generation:remoteGeneration};
  if(request.kind==='services.plan')return {status:'planned'};
  applies++;remoteRevision=request.revision;remoteGeneration=request.generation;return {status:'applied'};
 }});
 const stale={expectedRevision:0,requestId:'request-old-unconfirmed',services:[rule()]};
 await manager.put(stale);assert.equal((await finished(manager,stale.requestId)).error.code,'SERVICE_REMOTE_UNCONFIRMED');
 // 协调器已读取旧任务，但另一个写入者在其重放 PUT 之前更新了业务配置。
 const observed=await manager.get();assert.equal(observed.task.id,stale.requestId);
 unavailable=false;
 const business={...rule(48082),id:'another-business',name:'另一项业务'},fresh={expectedRevision:observed.revision,requestId:'request-new-business',services:[rule(),business]};
 const accepted=await manager.put(fresh);assert.equal((await finished(manager,fresh.requestId)).status,'completed');
 const before=structuredClone(files.get(join('/fixture','services.json'))),gateway=structuredClone(files.get(join('/fixture','gateway-desired.json')));
 await assert.rejects(manager.put(stale),{code:'SERVICE_REVISION_CONFLICT'});
 assert.deepEqual(files.get(join('/fixture','services.json')),before);assert.deepEqual(files.get(join('/fixture','gateway-desired.json')),gateway);assert.equal(applies,1);
 assert.equal(manager.task(stale.requestId).status,'failed');
 assert.deepEqual(await manager.put(fresh),accepted);assert.equal(applies,1);
 const status=await manager.get();assert.equal(status.revision,2);assert.deepEqual(status.services,fresh.services.slice().sort((a,b)=>a.id.localeCompare(b.id)));assert.deepEqual(status.appliedServices,status.services);
});

test('failed remote apply restores last confirmed local listeners, preserving desired editable config',async t=>{
 const {manager,files}=await managerFixture(t,'reject'),input={expectedRevision:0,requestId:'request-failed',services:[rule()]};await manager.put(input);
 assert.equal((await finished(manager,input.requestId)).status,'failed');const status=await manager.get();assert.equal(status.services.length,1);assert.deepEqual(status.appliedServices,[]);
 assert.deepEqual(files.get(join('/fixture','gateway-desired.json')).services,[]);
});

test('local bind failure stops before Domestic apply and preserves previously applied services and revision',async t=>{
 const fixture=await managerFixture(t),{manager}=fixture,previous={...rule(),access:'public'};
 await manager.put({expectedRevision:0,requestId:'request-original',services:[previous]});
 assert.equal((await finished(manager,'request-original')).status,'completed');assert.equal(fixture.applies(),1);
 const changed={...previous,internalPort:3001,upstream:{...previous.upstream,port:3001}};
 const error=gatewayBindFailure('EACCES',changed);fixture.failGateway({code:error.code,message:error.message});
 await manager.put({expectedRevision:1,requestId:'request-bind-failed',services:[changed]});
 const failed=await finished(manager,'request-bind-failed'),status=await manager.get();
 assert.equal(failed.status,'failed');assert.equal(failed.error.code,'SERVICE_BIND_EACCES');assert.match(failed.error.message,/只更换 Internal 转发端口/);
 assert.equal(fixture.applies(),1);assert.deepEqual(status.appliedServices,[previous]);assert.equal(status.appliedRevision,1);
 assert.deepEqual(status.services,[changed]);assert.equal(status.revision,2);
 assert.equal(failed.events.some(event=>event.stage==='domestic'),false);
});
test('local maintenance token cannot bypass public BFF authorization by a forwarded request',()=>{
 const runtime={profile:base,secrets:{opsToken:'a'.repeat(40)}},req={socket:{remoteAddress:'127.0.0.1'},headers:{host:'203.0.113.10','x-qp-native-console-key':'a'.repeat(40)}};
 assert.equal(isNativeConsoleRequest(req,runtime),true);
 for(const changed of [{...req,socket:{remoteAddress:'10.203.0.1'}},{...req,headers:{...req.headers,origin:'https://203.0.113.10'}},{...req,headers:{...req.headers,cookie:'browser-session'}}])assert.equal(isNativeConsoleRequest(changed,runtime),false);
});

test('auto requests allocate once before persistence, replay their resolved task, and reads never reallocate',async t=>{
 let allocations=0;
 const fixture=await managerFixture(t,'normal',{allocate:async(p,requested,options)=>{
  allocations++;assert.equal(requested[0].internalPort,null);assert.equal(requested[0].domesticPort,3001);assert.deepEqual(options.appliedServices,[]);
  return validateServiceRules(p,requested.map(item=>({...item,internalPort:41001})));
 }});
 const services=[{...rule(),internalPort:null,domesticPort:null,access:'public',upstream:{host:'localhost',port:3001,scheme:'http'}}];
 const input={expectedRevision:0,requestId:'request-auto-first',services};
 const accepted=await fixture.manager.put(input);assert.equal((await finished(fixture.manager,input.requestId)).status,'completed');
 const replay={services:[{...services[0],domesticPort:undefined,upstream:{...services[0].upstream,host:'127.0.0.1'}}],requestId:input.requestId,expectedRevision:0};
 assert.deepEqual(await fixture.manager.put(replay),accepted);assert.equal(allocations,1);assert.equal(fixture.applies(),1);
 for(let n=0;n<2;n++){
  const snapshot=await fixture.manager.get();assert.equal(snapshot.capabilities.autoInternalPort,true);
  assert.equal(snapshot.services[0].internalPort,41001);assert.equal(snapshot.appliedServices[0].internalPort,41001);assert.equal(snapshot.services[0].domesticPort,3001);
 }
 for(const record of fixture.files.values())if(record.services)assert.ok(record.services.every(item=>Number.isInteger(item.internalPort)));
 assert.equal(allocations,1);
 await assert.rejects(fixture.manager.put({...input,services:[{...services[0],internalPort:41001}]}),{code:'SERVICE_REQUEST_CONFLICT'});
 assert.equal(allocations,1);
 await fixture.manager.close();const reopened=await createServiceManager(fixture.runtime,fixture.io);t.after(()=>reopened.close());
 assert.deepEqual(await reopened.put(replay),accepted);assert.equal((await reopened.get()).services[0].internalPort,41001);
 assert.equal(allocations,1);assert.equal(fixture.applies(),1);
});

test('allocation failure accepts no task, writes no desired rules and performs no Domestic mutation',async t=>{
 const fixture=await managerFixture(t,'normal',{allocate:async()=>{throw Object.assign(new Error('Internal 隧道地址尚未就绪。'),{code:'SERVICE_BIND_EADDRNOTAVAIL',status:422});}});
 await assert.rejects(fixture.manager.put({expectedRevision:0,requestId:'request-auto-unavailable',services:[{...rule(),internalPort:null}]}),{code:'SERVICE_BIND_EADDRNOTAVAIL'});
 const snapshot=await fixture.manager.get();assert.equal(snapshot.revision,0);assert.deepEqual(snapshot.services,[]);assert.equal(snapshot.task,null);assert.equal(fixture.applies(),0);
 assert.deepEqual(fixture.files.get(join('/fixture','gateway-desired.json')).services,[]);
});

test('a probe-to-apply bind race fails visibly without reallocating or publishing',async t=>{
 let allocations=0;
 const fixture=await managerFixture(t,'normal',{allocate:async(p,requested)=>{allocations++;return validateServiceRules(p,requested.map(item=>({...item,internalPort:41001})));}});
 const error=gatewayBindFailure('EADDRINUSE',rule(41001));fixture.failGateway({code:error.code,message:error.message});
 const input={expectedRevision:0,requestId:'request-auto-race',services:[{...rule(),internalPort:null,access:'public'}]};
 const accepted=await fixture.manager.put(input),failed=await finished(fixture.manager,input.requestId);
 assert.equal(failed.status,'failed');assert.equal(failed.error.code,'SERVICE_BIND_EADDRINUSE');assert.equal(failed.services[0].internalPort,41001);
 const status=await fixture.manager.get();assert.deepEqual(status.appliedServices,[]);assert.equal(status.appliedRevision,0);assert.equal(fixture.applies(),0);
 assert.deepEqual(await fixture.manager.put(input),accepted);assert.equal(allocations,1);
});

test('an existing numeric task from a pre-auto release remains replayable without allocation',async t=>{
 let allocations=0;
 const fixture=await managerFixture(t,'normal',{allocate:async(p,requested)=>{allocations++;return validateServiceRules(p,requested);}});
 const oldInput={services:[{...rule(),domesticPort:undefined}],requestId:'request-before-auto',expectedRevision:0};
 const accepted=await fixture.manager.put({...oldInput,services:[{...rule()}]});await finished(fixture.manager,oldInput.requestId);await fixture.manager.close();
 const stored=fixture.files.get(join('/fixture','services.json'));
 stored.tasks[0].requestHash=createHash('sha256').update(JSON.stringify({...oldInput,services:validateServiceRules(fixture.runtime.profile,[rule()])})).digest('hex');
 const reopened=await createServiceManager(fixture.runtime,fixture.io);t.after(()=>reopened.close());
 assert.deepEqual(await reopened.put(oldInput),accepted);assert.equal(allocations,1);assert.equal(fixture.applies(),1);
 assert.equal((await reopened.get()).services[0].domesticPort,rule().internalPort);
});

test('legacy numeric replay precedes new Domestic defaults even when the business port is reserved on Domestic',async t=>{
 const fixture=await managerFixture(t),oldRule={...rule(20000),access:'public',upstream:{host:'127.0.0.1',port:base.domestic.ssh.port,scheme:'http'}};
 const oldInput={services:[{...oldRule,domesticPort:undefined}],requestId:'request-legacy-default',expectedRevision:0};
 const accepted=await fixture.manager.put({...oldInput,services:[oldRule]});assert.equal((await finished(fixture.manager,oldInput.requestId)).status,'completed');await fixture.manager.close();
 const stored=fixture.files.get(join('/fixture','services.json'));
 stored.tasks[0].requestHash=createHash('sha256').update(JSON.stringify({...oldInput,services:validateServiceRules(fixture.runtime.profile,[oldRule])})).digest('hex');
 const reopened=await createServiceManager(fixture.runtime,fixture.io);t.after(()=>reopened.close());
 assert.deepEqual(await reopened.put(oldInput),accepted);assert.equal(fixture.applies(),1);
 assert.equal((await reopened.get()).services[0].domesticPort,20000);
 await assert.rejects(reopened.put({...oldInput,requestId:'request-new-reserved',expectedRevision:1}),{code:'SERVICE_RULE_INVALID'});
});
