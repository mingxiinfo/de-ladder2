import test from 'node:test';import assert from 'node:assert/strict';import {createServer} from 'node:https';import {X509Certificate} from 'node:crypto';
import {importClientProfile,fingerprint} from '../src/profile.mjs';import {createPinnedFetch,verifiedServerFingerprint,installElectronProfileTrust,applicationTrustOrigin} from '../src/transport.mjs';import {fixture,setOrigin} from './helpers.mjs';
async function serve(t,material){const server=createServer({cert:material.cert,key:material.key},(req,res)=>{if(req.url==='/redirect'){res.writeHead(302,{location:'https://not-profile.invalid'});res.end();}else{res.writeHead(200,{'content-type':'application/json'});res.end('{"ok":true}');}});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);}));return `https://127.0.0.1:${server.address().port}`;}
test('real HTTPS validates pinned CA plus host, bounds origin and does not follow redirects',async t=>{const f=await fixture(t);const imported=importClientProfile(setOrigin(f.profile,await serve(t,f)));const fetch=createPinnedFetch(imported);t.after(()=>fetch.close());assert.deepEqual(await(await fetch('/')).json(),{ok:true});assert.equal((await fetch('/redirect')).status,302);assert.equal(await verifiedServerFingerprint(imported),fingerprint(new X509Certificate(f.cert).fingerprint256));await assert.rejects(fetch('https://not-profile.invalid'),/restricted/);await assert.rejects(fetch('/',{headers:{Host:'other.invalid'}}),/headers/);});
test('trusted CA alone does not waive hostname checks; a different CA fails',async t=>{const f=await fixture(t,{hostnames:['other.invalid']}),origin=await serve(t,f);const imported=importClientProfile(setOrigin(f.profile,origin));const fetch=createPinnedFetch(imported);t.after(()=>fetch.close());await assert.rejects(fetch('/'),/IP|Hostname|altname|certificate/i);const other=await fixture(t);const wrong=importClientProfile(setOrigin(other.profile,origin));const wrongFetch=createPinnedFetch(wrong);t.after(()=>wrongFetch.close());await assert.rejects(wrongFetch('/'),/certificate|issuer|verify|signature/i);});
test('Electron callback accepts only exact leaf from a verified pinned TLS handshake',async t=>{const f=await fixture(t),imported=importClientProfile(f.profile);let proc;const session={setCertificateVerifyProc(value){proc=value;}};assert.throws(()=>installElectronProfileTrust(session,imported),/dedicated/);const uninstall=installElectronProfileTrust(session,imported,{dedicatedSession:true,verify:async()=>fingerprint(new X509Certificate(f.cert).fingerprint256)});const call=request=>new Promise(resolve=>proc(request,resolve));assert.equal(await call({hostname:'unrelated.invalid'}),-3);assert.equal(await call({hostname:'127.0.0.1',certificate:{data:f.cert}}),0);assert.equal(await call({hostname:'127.0.0.1',certificate:{data:f.ca}}),-2);uninstall();assert.equal(proc,null);});

test('authorized application uses its exact HTTPS port with real CA verification; unrelated origins stay excluded',async t=>{
  const f=await fixture(t),origin=await serve(t,f),imported=importClientProfile(f.profile);
  assert.equal(applicationTrustOrigin(imported,`${origin}/wiki`),origin);
  assert.equal(applicationTrustOrigin(imported,'https://launcher.lab.internal:19001/app'),'https://launcher.lab.internal:19001');
  for(const url of ['http://launcher.lab.internal:19001','https://other.lab.internal','https://unrelated.invalid','https://user:password@127.0.0.1'])assert.equal(applicationTrustOrigin(imported,url),null);
  assert.equal(await verifiedServerFingerprint(imported,{approvedApplicationOrigin:origin}),fingerprint(new X509Certificate(f.cert).fingerprint256));
  const other=await fixture(t);await assert.rejects(verifiedServerFingerprint(importClientProfile(other.profile),{approvedApplicationOrigin:origin}),/certificate|issuer|verify|signature/i);
  assert.throws(()=>verifiedServerFingerprint(imported,{approvedApplicationOrigin:'https://unrelated.invalid'}),/restricted/);
  assert.throws(()=>verifiedServerFingerprint(imported,{approvedApplicationOrigin:`${origin}/admin`}),/restricted/);
});

test('application session scopes CA to approved host and port, including websocket, and still matches the exact verified leaf',async t=>{
  const f=await fixture(t),imported=importClientProfile(f.profile),origin='https://launcher.lab.internal:19001';let proc,guard,verifiedOptions;
  const session={setCertificateVerifyProc(value){proc=value;},webRequest:{onBeforeRequest(filter,listener){guard=listener??null;}}};
  assert.throws(()=>installElectronProfileTrust({setCertificateVerifyProc(){}},imported,{dedicatedSession:true,approvedApplicationOrigin:origin}),/network guard/);
  const uninstall=installElectronProfileTrust(session,imported,{dedicatedSession:true,approvedApplicationOrigin:origin,verify:async(_profile,options)=>{verifiedOptions=options;return fingerprint(new X509Certificate(f.cert).fingerprint256);}});
  const call=value=>new Promise(resolve=>proc(value,resolve)),request=url=>new Promise(resolve=>guard({url},resolve));
  assert.equal(await call({hostname:'launcher.lab.internal',certificate:{data:f.cert}}),0);assert.deepEqual(verifiedOptions,{approvedApplicationOrigin:origin});
  assert.equal(await call({hostname:'127.0.0.1',certificate:{data:f.cert}}),-3);assert.equal(await call({hostname:'launcher.lab.internal',certificate:{data:f.ca}}),-2);
  assert.deepEqual(await request(`${origin}/app`),{cancel:false});assert.deepEqual(await request('wss://launcher.lab.internal:19001/live'),{cancel:false});
  for(const url of ['https://launcher.lab.internal:19002/app','https://launcher.lab.internal/','http://launcher.lab.internal:19001','wss://launcher.lab.internal:19002/live'])assert.deepEqual(await request(url),{cancel:true});
  assert.deepEqual(await request('https://cdn.example.invalid/image.png'),{cancel:false});uninstall();assert.equal(proc,null);assert.equal(guard,null);
});
