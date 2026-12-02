import test from 'node:test';
import assert from 'node:assert/strict';
import {createSocket} from 'node:dgram';
import {createServer} from 'node:net';
import {randomInt} from 'node:crypto';
import {dnsHealth,validateDnsAnswer} from '../src/dns-health.mjs';

function answer(query){const header=Buffer.from(query.subarray(0,12));header.writeUInt16BE(0x8500,2);header.writeUInt16BE(1,6);return Buffer.concat([header,query.subarray(12),Buffer.from([0xc0,12,0,1,0,1,0,0,0,30,0,4,127,0,0,1])]);}
async function server(t,{udpReply=true,tcpReply=true,mutate=packet=>packet}={}){
  const maxAttempts=20;
  for(let attempt=0;attempt<maxAttempts;attempt++){
    const udp=createSocket('udp4'),calls={udp:0,tcp:0},sockets=new Set();let observed;
    const queried=new Promise(resolve=>{observed=resolve;}),observe=()=>{if(calls.udp&&calls.tcp)observed();};
    udp.on('message',(query,remote)=>{calls.udp++;observe();if(udpReply)udp.send(mutate(answer(query)),remote.port,remote.address);});
    const tcp=createServer(socket=>{sockets.add(socket);socket.on('error',()=>{});socket.once('close',()=>sockets.delete(socket));let query=Buffer.alloc(0);socket.on('data',data=>{query=Buffer.concat([query,data]);if(query.length<2||query.length<query.readUInt16BE(0)+2)return;calls.tcp++;observe();if(!tcpReply)return;const packet=mutate(answer(query.subarray(2))),length=Buffer.alloc(2);length.writeUInt16BE(packet.length);socket.write(length.subarray(0,1));setImmediate(()=>{if(!socket.destroyed)socket.end(Buffer.concat([length.subarray(1),packet]));});});});
    const close=async()=>{for(const socket of sockets)socket.destroy();await Promise.all([new Promise(resolve=>{try{udp.close(resolve);}catch{resolve();}}),new Promise(resolve=>tcp.close(resolve))]);};
    try{
      // UDP's allocator can choose ports in Windows TCP exclusion ranges.
      // Reserve TCP first, then check UDP. After a conflict use independent
      // random candidates: repeated port=0 allocations can remain inside the
      // other protocol's contiguous exclusion range for every retry.
      const candidate=attempt===0?0:randomInt(20000,65536);
      await new Promise((resolve,reject)=>{tcp.once('error',reject);tcp.listen(candidate,'127.0.0.1',()=>{tcp.removeListener('error',reject);resolve();});});
      const port=tcp.address().port;
      await new Promise((resolve,reject)=>{udp.once('error',reject);udp.bind(port,'127.0.0.1',()=>{udp.removeListener('error',reject);resolve();});});
      t.after(close);
      return {profile:{network:{internalAddress:'127.0.0.1'},internal:{ports:{dns:port}},access:{dns:{zone:'test.internal'}}},calls,sockets,queried};
    }catch(error){await close();if(!['EADDRINUSE','EACCES'].includes(error.code)||attempt===maxAttempts-1)throw error;}
  }
}
test('DNS health actually queries both UDP and fragmented TCP on the configured address and port',{timeout:5000},async t=>{
  const setup=await server(t);assert.equal(await dnsHealth(setup.profile),true);assert.deepEqual(setup.calls,{udp:1,tcp:1});
});
test('DNS health abort closes an unanswered TCP probe even when UDP already succeeded',{timeout:5000},async t=>{
  const setup=await server(t,{tcpReply:false}),controller=new AbortController();
  const pending=dnsHealth(setup.profile,controller.signal);await setup.queried;controller.abort();
  await assert.rejects(pending,/cancelled/);
  assert.equal(setup.calls.udp,1);assert.equal(setup.calls.tcp,1);
  await new Promise(resolve=>setImmediate(resolve));
});
test('a matching DNS id and IP cannot hide a foreign question, foreign owner, pointer cycle or truncated trailing record',()=>{
  const query=Buffer.from([0,42,1,0,0,1,0,0,0,0,0,0,1,120,0,0,1,0,1]),packet=answer(query);
  assert.equal(validateDnsAnswer(packet,42,'127.0.0.1','x'),true);
  assert.throws(()=>validateDnsAnswer(packet,42,'127.0.0.1','other'));
  const owner=Buffer.from(packet);owner[20]=14;assert.throws(()=>validateDnsAnswer(owner,42,'127.0.0.1','x'));
  const cycle=Buffer.from(packet);cycle[20]=19;assert.throws(()=>validateDnsAnswer(cycle,42,'127.0.0.1','x'),/cycle/);
  const trailing=Buffer.from(packet);trailing.writeUInt16BE(2,6);assert.throws(()=>validateDnsAnswer(trailing,42,'127.0.0.1','x'));
  for(const flags of [0x8d00,0x8700,0x8580]){const changed=Buffer.from(packet);changed.writeUInt16BE(flags,2);assert.throws(()=>validateDnsAnswer(changed,42,'127.0.0.1','x'));}
});
