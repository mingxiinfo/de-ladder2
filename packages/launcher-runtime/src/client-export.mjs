import { readFile } from 'node:fs/promises';
import { X509Certificate } from 'node:crypto';
import { nativeH2iClientProfile } from './h2i-profile.mjs';

export async function exportClientConnection(config) {
  const caPem=await readFile(config.pki.caFile,'utf8');
  const ca=new X509Certificate(caPem);
  if(!ca.ca||ca.fingerprint256!==config.pki.fingerprint)throw new Error('部署 CA 与已准备的信任指纹不符。');
  const profile=nativeH2iClientProfile(config);
  return {...profile,trust:{...profile.trust,caPem:ca.toString()},status:{networkConfigured:Boolean(config.siteNetwork),endToEndVerified:false}};
}
