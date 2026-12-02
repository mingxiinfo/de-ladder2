import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { assertSitePortsAvailable } from '../src/site-preflight.mjs';

const profile=JSON.parse(await readFile(new URL('../../launcher-bootstrap/examples/windows-internal.example.json',import.meta.url),'utf8'));
const snapshot=stdout=>({exitCode:0,stdout,stderr:'',timedOut:false,outputLimited:false});
test('site guard identifies an occupied listener without stopping its process',async()=>{
  await assert.rejects(assertSitePortsAvailable(profile,{platform:'win32',run:async invocation=>{
    assert.match(invocation.command,/System32[\\/]netstat.exe$/);assert.deepEqual(invocation.args,['-ano']);
    return snapshot('UDP    0.0.0.0:53      *:*       987654\n');
  }}),error=>error.code==='SITE_NETWORK_PUBLIC'&&error.message.includes('UDP 53')&&error.message.includes('PID 987654')&&error.message.includes('15353'));
});
test('isolated DNS port coexists with SharedAccess while exact or wildcard conflicts still block',async()=>{
  const p=structuredClone(profile);p.internal.ports.dns=15353;
  const run=async()=>snapshot('UDP 0.0.0.0:53 *:* 3264\nTCP 192.168.1.5:18090 0.0.0.0:0 LISTENING 77\n');
  assert.equal((await assertSitePortsAvailable(p,{platform:'win32',run})).status,'passed');
  for(const address of ['0.0.0.0','[::]',p.network.internalAddress])await assert.rejects(assertSitePortsAvailable(p,{platform:'win32',run:async()=>snapshot(`UDP ${address}:15353 *:* 42\n`)}),/PID 42/);
});
test('unknown or incomplete listener output cannot authorize a site install',async()=>{
  for(const value of [snapshot(''),{...snapshot('UDP 0.0.0.0:9999 *:* 1'),outputLimited:true}]){
    await assert.rejects(assertSitePortsAvailable(profile,{platform:'win32',run:async()=>value}),/无法完整读取/);
  }
});
test('unrelated listeners and outbound connections do not block the required ports',async()=>{
  const value=await assertSitePortsAvailable(profile,{platform:'win32',run:async()=>snapshot('UDP 0.0.0.0:9999 *:* 1\nTCP 127.0.0.1:18090 127.0.0.1:9999 ESTABLISHED 2\n')});
  assert.equal(value.status,'passed');
});
