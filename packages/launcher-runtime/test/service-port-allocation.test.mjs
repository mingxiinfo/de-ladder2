import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { allocateInternalPorts, probeInternalPort } from '../src/service-port-allocation.mjs';
import { normalizeServiceRequests, validateServiceRules } from '../src/service-rules.mjs';

const profile = JSON.parse(await readFile(new URL('../../launcher-bootstrap/examples/windows-internal.example.json', import.meta.url), 'utf8'));
const rule = (id='web', port=3001, fields={}) => ({ id, name:'业务', protocol:'http', upstream:{host:'127.0.0.1',port,scheme:'http'}, internalPort:null, access:'h2i', enabled:true, ...fields });
const candidates = values => () => { assert.ok(values.length, 'Unexpected extra allocation'); return values.shift(); };
const osError = code => Object.assign(new Error('private OS command or secret'), {code});

test('automatic requests normalize separately from durable numeric rules; Domestic defaults to the business port', () => {
 const normalized=normalizeServiceRequests(profile,[rule('web',3001,{domesticPort:null})]);
 assert.equal(normalized[0].internalPort,null);assert.equal(normalized[0].domesticPort,3001);
 assert.deepEqual(normalized,normalizeServiceRequests(profile,[rule()]));
 assert.throws(()=>validateServiceRules(profile,normalized),{code:'SERVICE_RULE_INVALID'});
 assert.throws(()=>normalizeServiceRequests(profile,[{...rule(),internalPort:undefined}]),{code:'SERVICE_RULE_INVALID'});
 const old=rule('web',3001,{internalPort:13001,domesticPort:3001});
 assert.equal(validateServiceRules(profile,[old])[0].internalPort,13001);
 assert.equal(normalizeServiceRequests(profile,[{...old,domesticPort:undefined}])[0].domesticPort,3001);
 const auto=[rule('b',3002),rule('a',3001)];assert.deepEqual(normalizeServiceRequests(profile,auto).map(item=>item.id),['a','b']);
 assert.throws(()=>normalizeServiceRequests(profile,[rule('a',3001,{access:'public'}),rule('b',3001,{access:'public'})]),{code:'SERVICE_RULE_INVALID'});
});

test('automatic allocation excludes reserved ports, all business and explicit ports, and batch peers per transport',async()=>{
 const rules=[rule('a',3001),rule('b',3002,{protocol:'tcp',upstream:{host:'127.0.0.1',port:3002}}),
  rule('c',3003,{protocol:'udp',upstream:{host:'127.0.0.1',port:3003}}),rule('z',40002,{internalPort:40001,enabled:false})];
 const calls=[];
 const resolved=await allocateInternalPorts(profile,rules,{candidate:candidates([profile.internal.ports.api,18089,3001,3002,40001,40002,41001,41001,41002,41001]),
  probe:async input=>calls.push(input)});
 assert.deepEqual(resolved.map(item=>item.internalPort),[41001,41002,41001,40001]);
 assert.deepEqual(calls.map(item=>[item.host,item.port,item.transport]),[[profile.network.internalAddress,41001,'tcp'],[profile.network.internalAddress,41002,'tcp'],[profile.network.internalAddress,41001,'udp']]);
 assert.deepEqual(resolved.map(item=>item.upstream.port),[3001,3002,3003,40002]);
 assert.deepEqual(resolved.map(item=>item.domesticPort),[3001,3002,3003,40002]);
 assert.deepEqual(validateServiceRules(profile,resolved),resolved);
});

test('allocation retries occupied or restricted candidates but stops on absent addresses and redacts unexpected errors',async()=>{
 let calls=0;
 const resolved=await allocateInternalPorts(profile,[rule()],{candidate:candidates([41001,41002,41003]),probe:async()=>{
  if(calls++===0)throw osError('EADDRINUSE');if(calls===2)throw osError('EACCES');
 }});
 assert.equal(resolved[0].internalPort,41003);assert.equal(calls,3);
 for(const [code,expected] of [['EADDRNOTAVAIL','SERVICE_BIND_EADDRNOTAVAIL'],['unknown-private-code','SERVICE_ALLOCATION_FAILED']]){
  let attempts=0;
  await assert.rejects(allocateInternalPorts(profile,[rule()],{candidate:()=>41001,probe:async()=>{attempts++;throw osError(code);}}),error=>error.code===expected&&!/private|secret|command/.test(error.message));
  assert.equal(attempts,1);
 }
});

test('candidate selection is bounded and cancellation performs no probe',async()=>{
 let attempts=0;
 await assert.rejects(allocateInternalPorts(profile,[rule()],{maxAttempts:3,candidate:()=>41001,probe:async()=>{attempts++;throw osError('EACCES');}}),{code:'SERVICE_PORT_ALLOCATION_EXHAUSTED'});
 assert.equal(attempts,3);
 const controller=new AbortController();controller.abort('private abort reason');
 await assert.rejects(allocateInternalPorts(profile,[rule()],{signal:controller.signal,probe:async()=>{throw new Error('Must not run');}}),error=>error.code==='SERVICE_ALLOCATION_ABORTED'&&!error.message.includes('private'));
});

test('same-id owned ports are reserved before new allocation without probing our listener; transport changes and business targets prevent reuse',async()=>{
 const applied=[rule('owned',3001,{internalPort:41001,domesticPort:3001})],calls=[];
 const resolved=await allocateInternalPorts(profile,[rule('new',3002),rule('owned',3001)],{appliedServices:applied,
  candidate:candidates([41001,41002]),probe:async input=>calls.push(input)});
 assert.deepEqual(resolved.map(item=>[item.id,item.internalPort]),[['new',41002],['owned',41001]]);assert.equal(calls.length,1);
 for(const changed of [rule('owned',3001,{protocol:'udp',upstream:{host:'127.0.0.1',port:3001}}),rule('owned',41001)]){
  let probes=0;
  const [next]=await allocateInternalPorts(profile,[changed],{appliedServices:applied,candidate:()=>41002,probe:async()=>{probes++;}});
  assert.equal(next.internalPort,41002);assert.equal(probes,1);
 }
 const numeric=await allocateInternalPorts(profile,applied,{probe:async()=>{throw new Error('Existing numeric rules must not be allocated');}});
 assert.deepEqual(numeric,validateServiceRules(profile,applied));
});

test('real TCP and UDP probes detect exact-address occupancy and release the socket before resolving',async()=>{
 const host='127.0.0.2';
 const tcp=createServer();await new Promise((resolve,reject)=>{tcp.once('error',reject);tcp.listen(0,host,resolve);});
 const tcpPort=tcp.address().port;
 try{await assert.rejects(probeInternalPort({host,port:tcpPort,transport:'tcp'}),error=>['EADDRINUSE','EACCES'].includes(error.code));}
 finally{await new Promise(resolve=>tcp.close(resolve));}
 await probeInternalPort({host,port:tcpPort,transport:'tcp'});
 const rebound=createServer();try{await new Promise((resolve,reject)=>{rebound.once('error',reject);rebound.listen(tcpPort,host,resolve);});}finally{await new Promise(resolve=>rebound.close(resolve));}
 const udp=createSocket('udp4');udp.bind(0,host);await once(udp,'listening');const udpPort=udp.address().port;
 try{await assert.rejects(probeInternalPort({host,port:udpPort,transport:'udp'}),error=>['EADDRINUSE','EACCES'].includes(error.code));}
 finally{await new Promise(resolve=>udp.close(resolve));}
 await probeInternalPort({host,port:udpPort,transport:'udp'});
 const reboundUdp=createSocket('udp4');try{reboundUdp.bind(udpPort,host);await once(reboundUdp,'listening');}finally{await new Promise(resolve=>reboundUdp.close(resolve));}
});
