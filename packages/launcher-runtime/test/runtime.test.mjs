import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,readFile,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer,request } from 'node:https';
import { X509Certificate } from 'node:crypto';
import { ensurePki } from '../src/pki.mjs';
import { claimDirectory } from '../src/io.mjs';
import { runtimeEnvironment } from '../src/config.mjs';

test('deployment CA authenticates matching HTTPS endpoint and is reused without replacing identity',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'launcher-pki-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const material=await ensurePki(directory,'pki-test',['127.0.0.1','lab.example']);
  const ca=await readFile(material.caFile);const cert=await readFile(material.certFile);const key=await readFile(material.keyFile);
  const certificate=new X509Certificate(cert);
  assert.equal(certificate.checkIP('127.0.0.1'),'127.0.0.1');assert.equal(certificate.checkHost('lab.example'),'lab.example');
  assert.ok(certificate.verify(new X509Certificate(ca).publicKey));
  const server=createServer({cert,key},(req,res)=>res.end('trusted'));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const get=(ca)=>new Promise((resolve,reject)=>{const req=request({hostname:'127.0.0.1',port:server.address().port,ca},res=>{res.resume();resolve(res.statusCode);});req.on('error',reject);req.end();});
  assert.equal(await get(ca),200);await assert.rejects(get(undefined));
  assert.equal((await ensurePki(directory,'pki-test',['127.0.0.1'])).fingerprint,material.fingerprint);
  await assert.rejects(ensurePki(directory,'pki-test',['other.example']),/入口地址/);
  assert.deepEqual(await readFile(material.keyFile),key);
});

test('existing unowned data and other deployments cannot be adopted',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'launcher-owner-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  await writeFile(join(directory,'keep.txt'),'existing data');
  await assert.rejects(claimDirectory(directory,'one'),/已有内容/);
  assert.equal(await readFile(join(directory,'keep.txt'),'utf8'),'existing data');
  const owned=join(directory,'owned');await claimDirectory(owned,'one');await claimDirectory(owned,'one');
  await assert.rejects(claimDirectory(owned,'two'),/其他部署/);
});

test('native runtime disables legacy side effects and isolates environment and credentials',()=>{
  const profile={deploymentId:'lab',internal:{id:'internal-1',dataDir:'/owned',ports:{api:18090,identity:18443},database:{port:15432}},access:{publicBaseUrl:'https://example.test',issuer:'https://example.test/identity'}};
  const secrets={databasePassword:'random:/?#',opsToken:'ops',clientSecret:'client'};
  const env=runtimeEnvironment({profile,secrets,coreDir:'/core',pki:{caFile:'/owned/ca.crt'}},'/owned/runtime.json');
  assert.equal(env.HOST,'127.0.0.1');assert.equal(env.SITE_SLOT_RUNNER_REMOTE_EXECUTION_ENABLED,'false');
  assert.equal(env.GATEWAY_K8S_APPLY_ENABLED,'false');assert.equal(env.MX_LAUNCHER_NETWORK_RUNTIME_SNAPSHOT_INTERVAL_MS,'0');
  assert.match(env.DATABASE_URL,/random%3A%2F%3F%23/);assert.equal(env.MX_ENVIRONMENT,'native-lab');
  assert.equal(env.MX_SERVER_ENV_FILE,join('/owned','runtime.env'));
});
