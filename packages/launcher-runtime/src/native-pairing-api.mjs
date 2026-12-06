import { createPairingManager } from './pairing.mjs';
import { isNativeConsoleRequest } from './native-services-api.mjs';
import { serviceError } from './service-state.mjs';

const management = '/admin-api/native/pairing', exchange = '/native-pairing/exchange';
const send = (res, status, value) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(value));
};
async function body(req,{allowEmpty=false}={}) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) throw serviceError('PAIRING_REQUEST', '连接请求需使用 JSON。', 415);
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > 2048) throw serviceError('PAIRING_REQUEST', '连接请求过大。', 413); chunks.push(chunk); }
  if(!size&&allowEmpty)return {};
  try { const value = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(); return value; }
  catch { throw serviceError('PAIRING_REQUEST', '连接请求格式无效。', 400); }
}
export async function createNativePairingHandler(runtime, { authorize, manager: createManager = createPairingManager } = {}) {
  const manager = await createManager(runtime);
  return async (req, res) => {
    const path = req.url?.split('?')[0];
    if (path !== management && path !== exchange) return false;
    try {
      if (path === exchange) {
        if (req.method !== 'POST') { send(res, 405, { code: 'PAIRING_METHOD', message: '请使用 QP Tunnel 客户端连接。' }); return true; }
        if (req.headers.origin || req.headers.cookie || req.headers['sec-fetch-site']) throw serviceError('PAIRING_REJECTED', '请使用 QP Tunnel 客户端连接。', 403);
        const input=await body(req);
        send(res, 200, await (input.schemaVersion===2?manager.exchangeDevice(input):manager.exchange(input)));
      } else {
        if (!isNativeConsoleRequest(req, runtime)) {
          if (req.headers['x-qp-native-console-key']) throw serviceError('PAIRING_LOCAL_AUTH', '本机维护授权无效。', 403);
          await authorize(req, runtime);
        }
        if (req.method === 'GET') send(res, 200, await manager.get());
        else if (req.method === 'POST') {
          const input=await body(req);
          if(input.schemaVersion===2&&input.kind==='native-device'&&Object.keys(input).length===2)send(res,201,await manager.rotateDevice());
          else {if (Object.keys(input).length) throw serviceError('PAIRING_REQUEST', '生成连接码不接受额外参数。', 400);send(res, 201, await manager.create());}
        } else if (req.method === 'DELETE') {
          if(req.headers['content-type']){const input=await body(req,{allowEmpty:true});if(!Object.keys(input).length)send(res,200,await manager.revoke());else {if(input.schemaVersion!==2||input.kind!=='native-device'||Object.keys(input).length!==2)throw serviceError('PAIRING_REQUEST','撤销请求格式无效。',400);send(res,200,await manager.revokeDevice());}}
          else send(res, 200, await manager.revoke());
        }
        else send(res, 405, { code: 'PAIRING_METHOD', message: '连接码操作不支持此方法。' });
      }
    } catch (error) {
      const safe = Number.isInteger(error.status) && typeof error.code === 'string';
      send(res, safe ? error.status : 503, { code: safe ? error.code : 'PAIRING_UNAVAILABLE', message: safe ? error.message : '连接码服务暂不可用。' });
    }
    return true;
  };
}
