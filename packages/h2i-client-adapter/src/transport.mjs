import { Agent,request } from 'node:https';
import { connect,checkServerIdentity } from 'node:tls';
import { isIP } from 'node:net';
import { X509Certificate } from 'node:crypto';
import { fingerprint } from './profile.mjs';

function destination(imported,input) {
  const origin=new URL(imported.profile.config.bootstrapApiBaseUrl),url=new URL(input,origin);
  if(url.origin!==origin.origin||url.protocol!=='https:'||url.username||url.password||url.hash)throw new Error('Requests are restricted to the imported HTTPS origin');
  return url;
}
function tlsOptions(imported,origin=new URL(imported.profile.config.bootstrapApiBaseUrl)) {
  const hostname=origin.hostname.replace(/^\[|\]$/g,'');
  return {ca:imported.caPem,rejectUnauthorized:true,minVersion:'TLSv1.2',servername:isIP(hostname)?'':hostname,
    checkServerIdentity:(_name,certificate)=>checkServerIdentity(hostname,certificate)};
}

/** Call only with an application just returned by the authenticated access list. */
export function applicationTrustOrigin(imported,value){
  const url=new URL(value),publicHost=new URL(imported.profile.config.bootstrapApiBaseUrl).hostname;
  if(url.protocol!=='https:'||url.username||url.password)return null;
  return [publicHost,`launcher.${imported.profile.dns.matchDomains[0]}`].includes(url.hostname)?url.origin:null;
}
function approvedOrigin(imported,value){
  const url=new URL(value);
  if(value!==url.origin||applicationTrustOrigin(imported,value)!==value)throw new Error('Application CA trust is restricted to an approved deployment HTTPS origin');
  return url;
}

/** FetchLike accepted by launcher-core. It never follows redirects or uses proxy ENV. */
export function createPinnedFetch(imported,{timeoutMs=15000,maxResponseBytes=1024*1024}={}) {
  const agent=new Agent({...tlsOptions(imported),keepAlive:true,maxSockets:4});
  const fetch=async(input,options={})=>{
    const url=destination(imported,input),method=options.method??'GET';
    if(!['GET','POST','PATCH','DELETE'].includes(method))throw new Error('Unsupported native request method');
    const headers={...options.headers};
    if(Object.keys(headers).some(key=>['host','connection','proxy-authorization'].includes(key.toLowerCase())))throw new Error('Connection headers cannot override the imported origin');
    const body=options.body??null;
    if(body!==null&&(typeof body!=='string'||Buffer.byteLength(body)>65536))throw new Error('Native API request body is invalid or too large');
    return new Promise((resolve,reject)=>{
      let settled=false;
      const finish=(error,value)=>{if(settled)return;settled=true;options.signal?.removeEventListener('abort',abort);error?reject(error):resolve(value);};
      const req=request(url,{method,headers,agent,...tlsOptions(imported)},res=>{
        const chunks=[];let size=0;
        res.on('data',chunk=>{size+=chunk.length;if(size>maxResponseBytes){req.destroy(new Error('Native API response is too large'));return;}chunks.push(chunk);});
        res.on('error',error=>finish(error));
        res.on('end',()=>{const text=Buffer.concat(chunks).toString('utf8'),status=res.statusCode??0;
          finish(null,{status,ok:status>=200&&status<300,headers:res.headers,text:async()=>text,json:async()=>JSON.parse(text)});});
      });
      const abort=()=>req.destroy(Object.assign(new Error('Native request was aborted'),{name:'AbortError'}));
      req.on('error',error=>finish(error));req.setTimeout(timeoutMs,()=>req.destroy(new Error('Native API request timed out')));
      if(options.signal?.aborted){abort();return;}options.signal?.addEventListener('abort',abort,{once:true});
      req.end(body);
    });
  };
  fetch.close=()=>agent.destroy();
  return fetch;
}

export function verifiedServerFingerprint(imported,{timeoutMs=5000,approvedApplicationOrigin}={}) {
  const url=approvedApplicationOrigin?approvedOrigin(imported,approvedApplicationOrigin):destination(imported,imported.profile.config.bootstrapApiBaseUrl),hostname=url.hostname.replace(/^\[|\]$/g,'');
  return new Promise((resolve,reject)=>{
    const socket=connect({host:hostname,port:Number(url.port||443),...tlsOptions(imported,url)});
    const timer=setTimeout(()=>socket.destroy(new Error('Profile TLS verification timed out')),timeoutMs);
    socket.once('error',error=>{clearTimeout(timer);reject(error);});
    socket.once('secureConnect',()=>{clearTimeout(timer);
      try{if(!socket.authorized)throw new Error('Profile certificate chain is not authorized');const result=fingerprint(new X509Certificate(socket.getPeerCertificate().raw).fingerprint256);socket.end();resolve(result);}
      catch(error){socket.destroy();reject(error);}
    });
  });
}

/** Use only on a dedicated Electron session. Other hosts retain Chromium's normal policy. */
export function installElectronProfileTrust(session,imported,{dedicatedSession=false,approvedApplicationOrigin,verify=verifiedServerFingerprint}={}) {
  if(!dedicatedSession||typeof session?.setCertificateVerifyProc!=='function')throw new Error('Profile CA trust requires a dedicated Electron session');
  const origin=approvedApplicationOrigin?approvedOrigin(imported,approvedApplicationOrigin):new URL(imported.profile.config.bootstrapApiBaseUrl);
  const hostname=origin.hostname.replace(/^\[|\]$/g,'').toLowerCase();
  if(approvedApplicationOrigin){
    if(typeof session.webRequest?.onBeforeRequest!=='function')throw new Error('Application CA trust requires an origin-bound network guard');
    // Electron's certificate hook exposes hostname, not port. A dedicated
    // origin session plus this guard prevents its exception reaching other ports.
    session.webRequest.onBeforeRequest({urls:['<all_urls>']},(details,callback)=>{
      try{const target=new URL(details.url);if(target.protocol==='wss:')target.protocol='https:';
        callback({cancel:target.hostname.toLowerCase()===hostname&&target.origin!==origin.origin});}catch{callback({cancel:true});}
    });
  }
  session.setCertificateVerifyProc((request,callback)=>{
    if(String(request.hostname??'').toLowerCase()!==hostname){callback(-3);return;}
    void (async()=>{
      try {
        const supplied=fingerprint(new X509Certificate(request.certificate.data).fingerprint256);
        const verified=await verify(imported,approvedApplicationOrigin?{approvedApplicationOrigin}:{});
        // The Node TLS handshake validates the chain and hostname against only
        // the pinned CA; Chromium must present the exact same verified leaf.
        callback(supplied===verified?0:-2);
      } catch {callback(-2);}
    })();
  });
  return ()=>{session.setCertificateVerifyProc(null);if(approvedApplicationOrigin)session.webRequest.onBeforeRequest(null);};
}
