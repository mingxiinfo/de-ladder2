import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,readFile,writeFile,unlink,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { webcrypto,createPrivateKey } from 'node:crypto';
import * as x509 from '@peculiar/x509';
import { ensurePki } from '../src/pki.mjs';

test('a partially published certificate set resumes the original protected journal without key rotation',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'launcher-pki-resume-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const first=await ensurePki(directory,'recovery',['127.0.0.1']);
  const files=Object.fromEntries(await Promise.all(['ca.key','ca.crt','server.key','server.crt'].map(async name=>[name,await readFile(join(directory,name),'utf8')])));
  await writeFile(join(directory,'pki-pending.json'),JSON.stringify({deploymentId:'recovery',hostnames:['127.0.0.1'],files}));
  await unlink(first.certFile);
  const second=await ensurePki(directory,'recovery',['127.0.0.1']);
  assert.equal(second.fingerprint,first.fingerprint);assert.equal(await readFile(second.certFile,'utf8'),files['server.crt']);
  await assert.rejects(readFile(join(directory,'pki-pending.json')),{code:'ENOENT'});
});

test('expired and not-yet-valid signed leaf certificates are refused without replacement',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'launcher-pki-validity-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const material=await ensurePki(directory,'validity',['127.0.0.1']);
  const ca=new x509.X509Certificate(await readFile(material.caFile,'utf8'));
  const original=new x509.X509Certificate(await readFile(material.certFile,'utf8'));
  const algorithm={name:'ECDSA',namedCurve:'P-256',hash:'SHA-256'};
  const caPrivate=await webcrypto.subtle.importKey('pkcs8',createPrivateKey(await readFile(join(directory,'ca.key'))).export({format:'der',type:'pkcs8'}),algorithm,true,['sign']);
  for(const [from,to] of [[-172800000,-86400000],[86400000,172800000]]){
    const leaf=await x509.X509CertificateGenerator.create({subject:original.subject,issuer:ca.subject,serialNumber:'12',notBefore:new Date(Date.now()+from),notAfter:new Date(Date.now()+to),publicKey:original.publicKey,signingKey:caPrivate,signingAlgorithm:algorithm,extensions:original.extensions},webcrypto);
    const pem=leaf.toString('pem');await writeFile(material.certFile,pem);
    await assert.rejects(ensurePki(directory,'validity',['127.0.0.1']),/有效期/);
    assert.equal(await readFile(material.certFile,'utf8'),pem);
  }
});
