import { mkdtemp,readFile,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ensurePki } from '../../launcher-runtime/src/pki.mjs';
export async function fixture(t,{hostnames=['127.0.0.1','localhost']}={}){
  const dir=await mkdtemp(join(tmpdir(),'h2i-client-test-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const pki=await ensurePki(join(dir,'pki'),'client-test',hostnames);
  const ca=await readFile(pki.caFile,'utf8'),cert=await readFile(pki.certFile,'utf8'),key=await readFile(pki.keyFile,'utf8');
  return {dir,ca,cert,key,profile:profile(pki.fingerprint,ca)};
}
export function profile(pin,ca){return {schemaVersion:1,kind:'launcher-native-h2i-client-profile',deploymentId:'client-test',
  config:{productId:'mx-h2i',bootstrapApiBaseUrl:'https://127.0.0.1',internalApiBaseUrl:'https://127.0.0.1',sdkGatewayBaseUrl:'https://127.0.0.1',domesticRelayHost:'127.0.0.1',domesticRelayPort:51820,splitDnsDomains:'lab.internal'},
  identity:{issuer:'https://127.0.0.1/identity'},network:{subnet:'10.203.0.0/24',clientSubnet:'10.204.0.0/24',internalAddress:'10.203.0.2',domesticAddress:'10.203.0.1',lanCidrs:[]},
  dns:{server:'10.203.0.2',matchDomains:['lab.internal']},trust:{caFingerprint:pin,caPem:ca}};}
export function setOrigin(value,origin){value.config.bootstrapApiBaseUrl=origin;value.config.internalApiBaseUrl=origin;value.config.sdkGatewayBaseUrl=origin;value.identity.issuer=`${origin}/identity`;return value;}
export function networkSession(){return {wireGuard:{privateKey:'secret-private',publicKey:'A'.repeat(43)+'='},
  lease:{leaseId:'lease-1',userId:'user-1',installId:'install-1',deviceId:'device-1',productId:'mx-h2i',publicKey:'A'.repeat(43)+'=',status:'active',expiresAt:new Date(Date.now()+180*86400000).toISOString(),leaseIp:'10.204.0.1',capability:'lease-capability'},
  snapshot:{appId:'mx-h2i',userId:'user-1',mode:'user',overlayPolicy:{productId:'mx-h2i',identityKind:'user',leaseIp:'10.204.0.1'},dns:{matchDomains:['lab.internal']}},
  routePlan:{internalBaseUrl:'https://127.0.0.1',internalControlIp:'10.203.0.2',domesticGatewayIp:'10.203.0.1',dnsServer:'10.203.0.2',domesticRelayEndpoint:'127.0.0.1:51820',domesticRelayPublicKey:'B'.repeat(43)+'=',h2iDirectEnabled:false,routeCidrs:['10.203.0.0/24','10.204.0.0/24'],allowedIps:['10.204.0.1/32']}};}
