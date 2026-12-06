import { X509Certificate,createHash } from 'node:crypto';
import { readFile,lstat,realpath } from 'node:fs/promises';
import { isAbsolute,resolve } from 'node:path';
import { isIP } from 'node:net';

export const fingerprint=value=>String(value??'').replaceAll(':','').toLowerCase();
const host=value=>typeof value==='string'&&(isIP(value)===4||/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(value));
export const ipv4Number=value=>typeof value==='string'&&isIP(value)===4?value.split('.').reduce((result,item)=>result*256+Number(item),0):null;
export function cidrRange(value) {
  if(typeof value!=='string')return null;
  const [ip,prefix,...extra]=value.split('/'),address=ipv4Number(ip),bits=Number(prefix);
  if(address===null||extra.length||!/^\d{1,2}$/.test(prefix??'')||bits<1||bits>32)return null;
  const size=2**(32-bits),start=Math.floor(address/size)*size;
  return address===start?{start,end:start+size-1}:null;
}
export function containsCidr(parent,child) {const outer=cidrRange(parent),inner=cidrRange(child);return !!outer&&!!inner&&inner.start>=outer.start&&inner.end<=outer.end;}
const freeze=value=>{if(value&&typeof value==='object'){for(const item of Object.values(value))freeze(item);Object.freeze(value);}return value;};

export function importClientProfile(input,caPem=input?.trust?.caPem,{now=Date.now()}={}) {
  if(!input||input.schemaVersion!==1||input.kind!=='launcher-native-h2i-client-profile'
    ||typeof input.deploymentId!=='string'||!/^[a-z][a-z0-9-]{0,62}$/.test(input.deploymentId))throw new Error('Unsupported native H2I client profile');
  const config=input.config??{},network=input.network??{},dns=input.dns??{};
  if((dns.port??53)!==53)throw new Error('Native split DNS currently requires server port 53');
  if(config.productId!=='mx-h2i')throw new Error('Native client profile must select mx-h2i');
  let origin;
  try{origin=new URL(config.bootstrapApiBaseUrl);}catch{throw new Error('A valid HTTPS profile origin is required');}
  if(origin.protocol!=='https:'||origin.username||origin.password||origin.pathname!=='/'||origin.search||origin.hash)throw new Error('A plain HTTPS profile origin is required');
  if(input.identity?.issuer!==`${origin.origin}/identity`||config.internalApiBaseUrl!==origin.origin||config.sdkGatewayBaseUrl!==origin.origin)throw new Error('Native SDK and identity origins must match the imported profile');
  const apiAddresses=config.apiAddresses;
  if(apiAddresses!==undefined&&(!Array.isArray(apiAddresses)||apiAddresses.length<1||apiAddresses.length>8||new Set(apiAddresses).size!==apiAddresses.length
    ||apiAddresses.some(value=>typeof value!=='string'||isIP(value)!==4||Number(value.split('.')[0])===0||Number(value.split('.')[0])>=224)))throw new Error('API fallback addresses must be 1–8 distinct unicast IPv4 addresses');
  if(!host(config.domesticRelayHost)||!Number.isInteger(config.domesticRelayPort)||config.domesticRelayPort<1||config.domesticRelayPort>65535)throw new Error('Native relay endpoint is invalid or unsupported');
  if(!cidrRange(network.subnet)||!cidrRange(network.clientSubnet)||!Array.isArray(network.lanCidrs)||network.lanCidrs.some(value=>!cidrRange(value)))throw new Error('Native route scope is required');
  if(ipv4Number(network.internalAddress)===null||ipv4Number(network.domesticAddress)===null
    ||!containsCidr(network.subnet,`${network.internalAddress}/32`)||!containsCidr(network.subnet,`${network.domesticAddress}/32`)
    ||network.internalAddress===network.domesticAddress||dns.server!==network.internalAddress)throw new Error('Native internal addresses do not match the route scope');
  if(!Array.isArray(dns.matchDomains)||dns.matchDomains.length!==1||typeof dns.matchDomains[0]!=='string'
    ||!/^[a-z][a-z0-9.-]+\.[a-z0-9-]+$/.test(dns.matchDomains[0])||config.splitDnsDomains!==dns.matchDomains[0])throw new Error('Native split DNS scope is invalid');
  if(typeof caPem!=='string'||caPem.length>65536||caPem.includes('PRIVATE KEY')
    ||(caPem.match(/-----BEGIN CERTIFICATE-----/g)??[]).length!==1)throw new Error('Import exactly one public CA certificate');
  let ca;try{ca=new X509Certificate(caPem);}catch{throw new Error('The imported CA certificate is invalid');}
  if(!ca.ca||!ca.verify(ca.publicKey)||Date.parse(ca.validFrom)>now||Date.parse(ca.validTo)<=now)throw new Error('The profile CA must be a valid self-signed trust anchor');
  const pin=fingerprint(input.trust?.caFingerprint);
  if(!/^[a-f0-9]{64}$/.test(pin)||pin!==fingerprint(ca.fingerprint256))throw new Error('The CA does not match the profile fingerprint');
  if(input.trust?.publicTls!==undefined&&!['system','deployment-ca'].includes(input.trust.publicTls))throw new Error('Unsupported public TLS trust mode');
  const deviceAccess=input.deviceAccess;
  if(deviceAccess!==undefined&&(!deviceAccess||typeof deviceAccess!=='object'||Array.isArray(deviceAccess)||typeof deviceAccess.deviceCode!=='string'||!/^[1-9]\d{8}$/.test(deviceAccess.deviceCode)||deviceAccess.accessScope!=='published-services'))throw new Error('Invalid public device access identifier');
  const profile=freeze({schemaVersion:1,kind:input.kind,deploymentId:input.deploymentId,
    ...(deviceAccess?{deviceAccess:{deviceCode:deviceAccess.deviceCode,accessScope:'published-services'}}:{}),
    config:{productId:'mx-h2i',bootstrapApiBaseUrl:origin.origin,internalApiBaseUrl:origin.origin,sdkGatewayBaseUrl:origin.origin,
      domesticRelayHost:config.domesticRelayHost,domesticRelayPort:config.domesticRelayPort,splitDnsDomains:dns.matchDomains[0],routePathPreference:'relay',...(apiAddresses?{apiAddresses:[...apiAddresses]}:{})},
    identity:{issuer:input.identity.issuer},network:{subnet:network.subnet,clientSubnet:network.clientSubnet,internalAddress:network.internalAddress,
      domesticAddress:network.domesticAddress,lanCidrs:[...network.lanCidrs]},dns:{server:dns.server,port:53,matchDomains:[...dns.matchDomains]},trust:{caFingerprint:pin,...(input.trust?.publicTls?{publicTls:input.trust.publicTls}:{})}});
  return Object.freeze({profile,caPem:ca.toString(),profileId:createHash('sha256').update(JSON.stringify(profile)).digest('hex')});
}

export async function importClientProfileFiles(profileFile,caFile) {
  async function file(path,max) {
    if(typeof path!=='string'||!isAbsolute(path))throw new Error('Profile imports require explicitly selected absolute files');
    const expected=resolve(path),actual=await realpath(expected),details=await lstat(expected);
    if(!details.isFile()||details.isSymbolicLink()||details.size>max||(process.platform==='win32'?actual.toLowerCase()!==expected.toLowerCase():actual!==expected))throw new Error('Profile import file is redirected, too large or not a regular file');
    return readFile(actual,'utf8');
  }
  const text=await file(profileFile,131072);
  return importClientProfile(JSON.parse(text),caFile?await file(caFile,65536):undefined);
}
