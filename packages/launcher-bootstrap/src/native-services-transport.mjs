import { request as httpsRequest } from 'node:https';
import { readFile } from 'node:fs/promises';

const error = (status, code, message) => Object.assign(new Error(message), { status, code });
const taskPattern = /^[A-Za-z0-9-]{8,80}$/;
export const validServiceTaskId = value => typeof value === 'string' && taskPattern.test(value);

/** Fixed local Identity destination. No URL, host, TLS option or token comes from HTTP. */
export async function nativeServicesRequest(runtime, options = {}, { request = httpsRequest, read = readFile } = {}) {
  if (!options || Object.keys(options).some(key => !['method', 'taskId', 'body', 'resource'].includes(key))) throw error(400, 'LOCAL_SERVICES_REQUEST', '服务请求参数无效。');
  const { method = 'GET', taskId, body, resource = 'services' } = options;
  const pairing = resource === 'pairing';
  const deviceBody=pairing&&body&&typeof body==='object'&&!Array.isArray(body)&&Object.keys(body).length===2&&body.schemaVersion===2&&body.kind==='native-device';
  if (!['services', 'pairing'].includes(resource) || !(pairing ? ['GET', 'POST', 'DELETE'] : ['GET', 'PUT']).includes(method)
      || taskId !== undefined && (pairing || !validServiceTaskId(taskId) || method !== 'GET')
      || method === 'GET' && body !== undefined || method === 'DELETE' && body !== undefined && !deviceBody
      || ['PUT', 'POST'].includes(method) && (!body || typeof body !== 'object' || Array.isArray(body))
      || pairing && body && Object.keys(body).length && !deviceBody) throw error(400, 'LOCAL_SERVICES_REQUEST', '服务请求参数无效。');
  const port = runtime?.profile?.internal?.ports?.identity, zone = runtime?.profile?.access?.dns?.zone, key = runtime?.secrets?.opsToken;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof zone !== 'string' || !/^[a-z0-9.-]+$/i.test(zone)
      || typeof key !== 'string' || !key || /[\r\n]/.test(key)) throw error(409, 'LOCAL_SERVICES_CONFIGURATION', '本机管理连接配置无效。');
  let ca, host;
  try { ca = await read(runtime.pki.caFile); host = new URL(runtime.profile.access.publicBaseUrl).host; }
  catch { throw error(503, 'LOCAL_SERVICES_TRUST', '无法读取本部署的管理证书，请核对服务目录权限。'); }
  if (!ca.length || ca.length > 128 * 1024) throw error(503, 'LOCAL_SERVICES_TRUST', '本部署的管理证书无效。');
  const payload = body === undefined ? null : JSON.stringify(body);
  if (payload && Buffer.byteLength(payload) > 128 * 1024) throw error(413, 'LOCAL_SERVICES_REQUEST', '服务配置请求过大。');
  return new Promise((resolve, reject) => {
    let settled = false, response;
    const finish = (failure, result) => { if (settled) return; settled = true; clearTimeout(deadline); failure ? reject(failure) : resolve(result); };
    const unavailable = () => finish(error(503, 'LOCAL_SERVICES_UNAVAILABLE', '本机管理服务未响应，请确认后台服务已启动。提交后的结果请刷新核对。'));
    const deadline = setTimeout(() => { unavailable(); response?.destroy(); outgoing?.destroy(); }, pairing?45000:10000);
    let outgoing;
    try {
      outgoing = request({ hostname: '127.0.0.1', port, method, path: '/admin-api/native/' + resource + (taskId ? '/tasks/' + taskId : ''),
        servername: `launcher.${zone}`, ca, rejectUnauthorized: true, agent: false,
        headers: { Host: host, 'x-qp-native-console-key': key, Accept: 'application/json', ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}) } }, incoming => {
        response = incoming; const chunks = []; let size = 0;
        incoming.on('data', chunk => { size += chunk.length; if (size > 2 * 1024 * 1024) { unavailable(); incoming.destroy(); outgoing.destroy(); } else chunks.push(chunk); });
        incoming.once('error', unavailable); incoming.once('aborted', unavailable);
        incoming.once('end', () => {
          if (settled) return;
          let value;
          try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { unavailable(); return; }
          if (incoming.statusCode < 200 || incoming.statusCode >= 300) {
            const status = Number.isInteger(incoming.statusCode) && incoming.statusCode >= 400 && incoming.statusCode <= 599 ? incoming.statusCode : 503;
            // Only the fixed native API's safe service error contract is forwarded.
            const safe = typeof value?.code === 'string' && /^(?:SERVICE_|LOCAL_SERVICES_|PAIRING_|DEVICE_ACCESS_)[A-Z0-9_]+$/.test(value.code);
            finish(error(status, safe ? value.code : 'LOCAL_SERVICES_UNAVAILABLE', safe && typeof value.message === 'string' ? value.message : '服务请求未完成，请核对当前状态后重试。')); return;
          }
          finish(null, value);
        });
      });
      outgoing.once('error', unavailable); outgoing.end(payload ?? undefined);
    } catch { unavailable(); outgoing?.destroy(); }
  });
}
