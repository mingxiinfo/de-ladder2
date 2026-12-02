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
import { setTimeout as delay } from 'node:timers/promises';
import { ensurePki } from '../src/pki.mjs';
import { ServiceGateway } from '../src/service-gateway.mjs';
import { validateServiceRules,serviceGeneration } from '../src/service-rules.mjs';
import { createServiceManager } from '../src/service-manager.mjs';
import { isNativeConsoleRequest } from '../src/native-services-api.mjs';

const base=JSON.parse(await readFile(new URL('../../launcher-bootstrap/examples/windows-internal.example.json',import.meta.url),'utf8'));
const profile=()=>{const p=structuredClone(base);p.network.subnet='127.0.0.0/24';p.network.internalAddress='127.0.0.2';p.network.domesticAddress='127.0.0.3';p.access.dns.server='127.0.0.2';return p;};
const rule=(port=48081)=>({id:'sample',name:'本机应用',protocol:'http',upstream:{host:'127.0.0.1',port:48080,scheme:'http'},internalPort:port,domesticPort:port,access:'h2i',enabled:true});
async function listen(server,host='127.0.0.1'){await new Promise(resolve=>server.listen(0,host,resolve));return server.address().port;}
async function freePort(host='127.0.0.2'){const server=createServer(),port=await listen(server,host);await new Promise(resolve=>server.close(resolve));return port;}
async function freeUdpPort(){const socket=createSocket('udp4');socket.bind(0,'127.0.0.2');await once(socket,'listening');const port=socket.address().port;await new Promise(resolve=>socket.close(resolve));return port;}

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
 await assert.rejects(gateway.apply([{...mapping,internalPort:busy}]),/端口/);assert.equal(await get(),'business unchanged');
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

async function managerFixture(t,mode='normal'){
 const p=profile(),runtime={profile:p};const files=new Map();let remoteRevision=0,remoteGeneration=null,applies=0;
 const manager=await createServiceManager(runtime,{directory:async()=>'/fixture',read:async path=>structuredClone(files.get(path)||null),write:async(path,value)=>{
  files.set(path,structuredClone(value));if(path.endsWith('gateway-desired.json'))files.set(join('/fixture','gateway-status.json'),{deploymentId:p.deploymentId,requestId:value.requestId,generation:value.generation,phase:'ready',checkedAt:new Date().toISOString()});
 },delay:async()=>{},remote:async(_runtime,request)=>{
  if(request.kind==='services.status')return {status:'status',capability:'services-v1',revision:remoteRevision,generation:remoteGeneration};
  if(request.kind==='services.plan')return {status:'planned'};applies++;
  if(mode==='reject')return {status:'rolled-back'};
  remoteRevision=request.revision;remoteGeneration=request.generation;return {status:mode==='lost-response'?'unknown':'applied'};
 }});t.after(()=>manager.close());return {manager,files,applies:()=>applies};
}
async function finished(manager,id){for(let i=0;i<100;i++){const task=manager.task(id);if(['completed','failed'].includes(task.status))return task;await delay(5);}throw new Error('Task did not settle');}
test('service manager is idempotent, checks revision, and reconciles a lost Domestic success reply',async t=>{
 const {manager,applies}=await managerFixture(t,'lost-response'),input={expectedRevision:0,requestId:'request-first',services:[rule()]};
 await manager.put(input);assert.equal((await finished(manager,input.requestId)).status,'completed');
 assert.equal((await manager.get()).appliedRevision,1);assert.deepEqual(await manager.put(input),{taskId:input.requestId,revision:1});assert.equal(applies(),1);
 await assert.rejects(manager.put({...input,requestId:'request-stale'}),{code:'SERVICE_REVISION_CONFLICT'});
 await assert.rejects(manager.put({...input,services:[]}),{code:'SERVICE_REQUEST_CONFLICT'});
});
test('failed remote apply restores last confirmed local listeners, preserving desired editable config',async t=>{
 const {manager,files}=await managerFixture(t,'reject'),input={expectedRevision:0,requestId:'request-failed',services:[rule()]};await manager.put(input);
 assert.equal((await finished(manager,input.requestId)).status,'failed');const status=await manager.get();assert.equal(status.services.length,1);assert.deepEqual(status.appliedServices,[]);
 assert.deepEqual(files.get(join('/fixture','gateway-desired.json')).services,[]);
});
test('local maintenance token cannot bypass public BFF authorization by a forwarded request',()=>{
 const runtime={profile:base,secrets:{opsToken:'a'.repeat(40)}},req={socket:{remoteAddress:'127.0.0.1'},headers:{host:'203.0.113.10','x-qp-native-console-key':'a'.repeat(40)}};
 assert.equal(isNativeConsoleRequest(req,runtime),true);
 for(const changed of [{...req,socket:{remoteAddress:'10.203.0.1'}},{...req,headers:{...req.headers,origin:'https://203.0.113.10'}},{...req,headers:{...req.headers,cookie:'browser-session'}}])assert.equal(isNativeConsoleRequest(changed,runtime),false);
});
