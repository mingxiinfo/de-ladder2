import 'reflect-metadata';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { createServer } from 'node:https';
import { json } from './io.mjs';
import { authorizeNativeAdmin } from './admin-access.mjs';
import { createNativeAdminHandler, brandIdentityResponse } from './admin-pages.mjs';
import { NativeAdminError } from './admin-request.mjs';
import { createNativeServicesHandler } from './native-services-api.mjs';
import { createNativePairingHandler } from './native-pairing-api.mjs';

const config=await json(process.env.MX_NATIVE_RUNTIME_CONFIG);
const {profile,secrets,pki}=config;
const load=file=>import(pathToFileURL(join(config.coreDir,'dist','src',file)).href);
const {IdentityRepository}=await load('identity/repository.js');
const {createIdentityServer}=await load('identity/server.js');
const environment=`native-${profile.deploymentId}`;
const repository=new IdentityRepository(process.env.DATABASE_URL,environment,createHash('sha256').update(`${environment}:${profile.access.issuer}`).digest('hex'),secrets.cookieKeys[0]);
await repository.initialize();
const settings={issuer:profile.access.issuer,origin:profile.access.publicBaseUrl,
  transportOrigin:`https://127.0.0.1:${profile.internal.ports.identity}`,
  clientId:'mx-launcher-native-admin',clientSecret:secrets.clientSecret,cookieKeys:secrets.cookieKeys,jwks:secrets.jwks};
const tls={cert:await readFile(pki.certFile),key:await readFile(pki.keyFile)};
const server=createIdentityServer({settings,repository,...tls,upstream:new URL(`http://127.0.0.1:${profile.internal.ports.api}`)});
const originalIdentityHandler=server.listeners('request')[0];
if(typeof originalIdentityHandler!=='function'||server.listenerCount('request')!==1)throw new Error('Native Identity request hook is unavailable');
const nativeAdmin=createNativeAdminHandler(config);
const nativeServices=await createNativeServicesHandler(config,{authorize:authorizeNativeAdmin});
const nativePairing=await createNativePairingHandler(config,{authorize:authorizeNativeAdmin});
server.removeAllListeners('request');
server.on('request',(req,res)=>{
  void (async()=>{
    if(await nativeAdmin(req,res)||await nativeServices(req,res)||await nativePairing(req,res))return;
    const path=(req.url||'').split('?')[0];
    // Existing v1 BFF APIs remain available to current personal administrators;
    // token-based emergency sessions are not a native product login method.
    if(path.startsWith('/admin-api/internal/'))await authorizeNativeAdmin(req,config);
    if(path.startsWith('/identity/'))brandIdentityResponse(res);
    await originalIdentityHandler.call(server,req,res);
  })().catch(error=>{
    if(res.writableEnded)return;
    if(!res.headersSent)res.writeHead(error instanceof NativeAdminError?error.status:503,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
    res.end(JSON.stringify(error instanceof NativeAdminError?{code:error.code,message:error.message}:{code:'ADMIN_UNAVAILABLE',message:'管理服务暂不可用，请稍后重试。'}));
  });
});
// Until the site tunnel is installed, only the local machine can reach this listener.
const addresses=config.identityBindAddresses??['127.0.0.1'];
if(!Array.isArray(addresses)||!addresses.length||addresses.some(address=>!['127.0.0.1',profile.network.internalAddress].includes(address))||new Set(addresses).size!==addresses.length)throw new Error('Invalid Identity bind addresses');
const servers=[server,...addresses.slice(1).map(()=>createServer(tls,(req,res)=>server.emit('request',req,res)))];
await Promise.all(servers.map((listener,index)=>new Promise((resolve,reject)=>{listener.once('error',reject);listener.listen(profile.internal.ports.identity,addresses[index],resolve);})));
const cleanup=setInterval(()=>repository.cleanup().catch(()=>{}),60_000).unref();
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>{clearInterval(cleanup);void Promise.all(servers.map(listener=>new Promise(resolve=>{listener.close(resolve);listener.closeIdleConnections();}))).then(async()=>{await nativeServices.close();await repository.close();});});
console.log(JSON.stringify({event:'native.identity.ready',issuer:settings.issuer}));
