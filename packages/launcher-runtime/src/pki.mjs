import 'reflect-metadata';
import { webcrypto, randomBytes, X509Certificate, createPrivateKey } from 'node:crypto';
import { isIP } from 'node:net';
import { readFile, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import * as x509 from '@peculiar/x509';
import { privateDirectory } from './io.mjs';

const algorithm = { name:'ECDSA', namedCurve:'P-256', hash:'SHA-256' };
const serial = () => `01${randomBytes(15).toString('hex')}`;
const keys = () => webcrypto.subtle.generateKey(algorithm,true,['sign','verify']);
const materialNames=['ca.key','ca.crt','server.key','server.crt'];
async function pem(key) {
  const data = await webcrypto.subtle.exportKey('pkcs8',key);
  return createPrivateKey({key:Buffer.from(data),format:'der',type:'pkcs8'}).export({format:'pem',type:'pkcs8'});
}
/** A deployment-specific CA; never inserts a root into the user's OS trust store. */
export async function ensurePki(directory, deploymentId, hostnames) {
  await privateDirectory(directory);
  const caFile=join(directory,'ca.crt'), certFile=join(directory,'server.crt'), keyFile=join(directory,'server.key');
  const pendingFile=join(directory,'pki-pending.json');
  async function publish(pending) {
    if(pending.deploymentId!==deploymentId||JSON.stringify([...new Set(hostnames)].sort())!==JSON.stringify(pending.hostnames)
      ||!pending.files||Object.keys(pending.files).sort().join('|')!==[...materialNames].sort().join('|'))throw new Error('证书准备记录与本次部署不一致。');
    for(const name of materialNames){
      const value=pending.files[name];if(typeof value!=='string'||!value.startsWith('-----BEGIN '))throw new Error('证书准备记录损坏。');
      try{await writeFile(join(directory,name),value,{flag:'wx',mode:0o600});}
      catch(error){if(error.code!=='EEXIST')throw error;if(await readFile(join(directory,name),'utf8')!==value)throw new Error('证书准备文件与记录不同，不能覆盖。');}
    }
  }
  let pending;
  try {pending=JSON.parse(await readFile(pendingFile,'utf8'));await publish(pending);}catch(error){if(error.code!=='ENOENT')throw error;}
  try {
    const cert=new X509Certificate(await readFile(certFile));
    const ca=new X509Certificate(await readFile(caFile));
    const now=Date.now();
    const usages=new x509.X509Certificate(ca.raw).getExtension(x509.KeyUsagesExtension)?.usages??0;
    if (!ca.ca || !(usages&x509.KeyUsageFlags.keyCertSign) || !ca.verify(ca.publicKey) || !cert.checkIssued(ca) || !cert.verify(ca.publicKey)
      || !cert.keyUsage?.includes(x509.ExtendedKeyUsage.serverAuth)
      || [ca,cert].some(item=>Date.parse(item.validTo)<=now||Date.parse(item.validFrom)>now)) throw new Error('现有证书无效或不在有效期内，需显式续期。');
    for (const host of hostnames) if (!(isIP(host) ? cert.checkIP(host) : cert.checkHost(host))) throw new Error('入口地址已变化，需要签发新证书后再应用。');
    if (!cert.checkPrivateKey(createPrivateKey(await readFile(keyFile)))) throw new Error('证书与密钥不匹配。');
    if(pending)await unlink(pendingFile);
    return {caFile,certFile,keyFile,fingerprint:ca.fingerprint256};
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // An incomplete certificate set is never silently replaced.
    for (const name of ['ca.crt','ca.key','server.crt','server.key']) {
      try { await readFile(join(directory,name)); throw new Error('证书目录存在未完成材料，请保留并核对。'); }
      catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
  }
  const now = new Date(Date.now()-60_000);
  const caKeys = await keys();
  const ca = await x509.X509CertificateGenerator.createSelfSigned({
    name:`CN=Launcher ${deploymentId} CA`,serialNumber:serial(),notBefore:now,notAfter:new Date(Date.now()+5*365*86400_000),
    signingAlgorithm:algorithm,keys:caKeys,
    extensions:[new x509.BasicConstraintsExtension(true,0,true),new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign|x509.KeyUsageFlags.cRLSign,true),await x509.SubjectKeyIdentifierExtension.create(caKeys.publicKey,false,webcrypto)]
  },webcrypto);
  const serverKeys=await keys();
  const cert=await x509.X509CertificateGenerator.create({
    subject:`CN=Launcher ${deploymentId}`,issuer:ca.subject,serialNumber:serial(),notBefore:now,notAfter:new Date(Date.now()+90*86400_000),
    publicKey:serverKeys.publicKey,signingKey:caKeys.privateKey,signingAlgorithm:algorithm,
    extensions:[new x509.BasicConstraintsExtension(false,undefined,true),new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature,true),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
      new x509.SubjectAlternativeNameExtension([...new Set(hostnames)].map(value=>({type:isIP(value)?'ip':'dns',value}))),
      await x509.AuthorityKeyIdentifierExtension.create(ca,false,webcrypto)]
  },webcrypto);
  const prepared={deploymentId,hostnames:[...new Set(hostnames)].sort(),files:{'ca.key':await pem(caKeys.privateKey),'ca.crt':ca.toString('pem'),'server.key':await pem(serverKeys.privateKey),'server.crt':cert.toString('pem')}};
  await writeFile(pendingFile,JSON.stringify(prepared),{flag:'wx',mode:0o600});
  await publish(prepared);
  // Validate the committed certificate set using the same path as a restart.
  return ensurePki(directory,deploymentId,hostnames);
}
