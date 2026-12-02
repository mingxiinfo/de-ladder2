import { request } from 'node:http';

export class NativeAdminError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

/** Fixed loopback transport. Only native adapter code supplies the path. */
export function nativeAdminRequest(runtime, path, { method = 'GET', headers = {}, body, signal, timeoutMs = 5000 } = {}) {
  const port = runtime?.profile?.internal?.ports?.api;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !path.startsWith('/') || /[\r\n]/.test(path)) {
    return Promise.reject(new NativeAdminError(503, 'ADMIN_UNAVAILABLE', '管理服务配置不可用。'));
  }
  return new Promise((resolve, reject) => {
    let req, response, settled = false;
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const finish = (error, value) => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      payload?.fill(0); response?.destroy(); req?.destroy();
      if (error) reject(error); else resolve(value);
    };
    const unavailable = () => new NativeAdminError(503, 'ADMIN_UNAVAILABLE', '管理服务暂不可用，请稍后重试。');
    const abort = () => finish(new NativeAdminError(409, 'ADMIN_REQUEST_ABORTED', '操作已中断，请核对当前状态。'));
    const timer = setTimeout(() => finish(new NativeAdminError(504, 'ADMIN_REQUEST_TIMEOUT', '管理服务未及时响应，请核对当前状态。')), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) { abort(); return; }
    try {
      req = request({ hostname: '127.0.0.1', port, path, method, agent: false, maxHeaderSize: 8192,
        headers: { ...headers, Accept: 'application/json', ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}) } }, res => {
        response = res;
        const parts = []; let bytes = 0;
        res.on('data', chunk => { bytes += chunk.length; if (bytes > 65536) finish(unavailable()); else parts.push(chunk); });
        res.once('end', () => {
          try { finish(null, { status: res.statusCode, value: JSON.parse(Buffer.concat(parts).toString('utf8')) }); }
          catch { finish(unavailable()); }
        });
        res.once('error', () => finish(unavailable())); res.once('aborted', () => finish(unavailable()));
      });
      req.once('error', () => finish(unavailable())); req.end(payload);
    } catch { finish(unavailable()); }
  });
}
