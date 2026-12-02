import { timingSafeEqual } from 'node:crypto';
import { createServiceManager } from './service-manager.mjs';
import { serviceError } from './service-state.mjs';

const prefix='/admin-api/native/services';
const same=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.length>=32&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
export function isNativeConsoleRequest(req,runtime) {
  const source=String(req.socket?.remoteAddress||'').replace(/^::ffff:/,'');
  return ['127.0.0.1','::1'].includes(source)&&!req.headers.origin&&!req.headers['sec-fetch-site']&&!req.headers.cookie
    &&req.headers.host===new URL(runtime.profile.access.publicBaseUrl).host&&same(req.headers['x-qp-native-console-key'],runtime.secrets.opsToken);
}
async function body(req) {
  if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))throw serviceError('SERVICE_REQUEST_TYPE','请提交 JSON 配置。',415);
  const chunks=[];let length=0;
  for await(const chunk of req) { length+=chunk.length;if(length>65536)throw serviceError('SERVICE_REQUEST_SIZE','服务配置过大。',413);chunks.push(chunk); }
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw serviceError('SERVICE_REQUEST_JSON','服务配置格式错误。',400);}
}
const send=(res,status,value)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(value));};
export async function createNativeServicesHandler(runtime,{authorize,manager:createManager=createServiceManager}={}) {
  const manager=await createManager(runtime);
  const handler=async(req,res)=>{
    const path=req.url?.split('?')[0];if(path!==prefix&&!path?.startsWith(prefix+'/'))return false;
    try {
      if(!isNativeConsoleRequest(req,runtime)) {
        if(req.headers['x-qp-native-console-key'])throw serviceError('SERVICE_LOCAL_AUTH_REJECTED','本机维护授权无效。',403);
        await authorize(req,runtime);
      }
      if(path===prefix&&req.method==='GET')send(res,200,await manager.get());
      else if(path===prefix&&req.method==='PUT')send(res,202,await manager.put(await body(req)));
      else if(req.method==='GET'&&new RegExp(`^${prefix}/tasks/[A-Za-z0-9-]{8,80}$`).test(path))send(res,200,manager.task(path.slice((prefix+'/tasks/').length)));
      else send(res,404,{code:'SERVICE_NOT_FOUND',message:'服务接口不存在。'});
    } catch(error) {
      const safe=Number.isInteger(error.status)&&typeof error.code==='string';
      send(res,safe?error.status:500,{code:safe?error.code:'SERVICE_INTERNAL_ERROR',message:safe?error.message:'服务操作失败，请查看运行日志。'});
    }
    return true;
  };
  handler.close=()=>manager.close();return handler;
}
