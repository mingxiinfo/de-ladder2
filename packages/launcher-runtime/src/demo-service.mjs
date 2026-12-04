import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';

const host = '127.0.0.1';
const failure = (code, message) => Object.assign(new Error(message), { code, status: 422 });
const checkedPort = value => {
  if (!Number.isInteger(value) || value < 0 || value > 65535) throw failure('DEMO_PORT_INVALID', 'Demo 端口需为 0–65535 的整数，0 表示自动选择。');
  return value;
};
const escape = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

/** A temporary, dependency-free upstream for the ordinary service-mapping flow. */
export function createDemoService({ port = 0 } = {}) {
  let requestedPort = checkedPort(port), server = null, instanceId = null, startedAt = null, requests = 0;
  let serial = Promise.resolve();
  const status = () => {
    const address = server?.address(), running = Boolean(address && typeof address === 'object');
    const activePort = running ? address.port : null;
    return { running, host, port: activePort, url: running ? `http://${host}:${activePort}/` : null,
      healthUrl: running ? `http://${host}:${activePort}/healthz` : null, instanceId, startedAt, requests };
  };
  const enqueue = action => { const next = serial.then(action); serial = next.catch(() => {}); return next; };
  const handle = (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    response.setHeader('Referrer-Policy', 'no-referrer');
    if (!['GET', 'HEAD'].includes(request.method)) {
      response.writeHead(405, { Allow: 'GET, HEAD', Connection: 'close' }).end('Method not allowed'); return;
    }
    // Never reflect arbitrary headers, credentials, query strings, request bodies or paths.
    const path = String(request.url || '').split('?')[0];
    if (!['/', '/healthz'].includes(path)) { response.writeHead(404).end('Not found'); return; }
    requests++;
    const current = status();
    const receipt = { method: request.method, path, localAddress: request.socket.localAddress,
      localPort: request.socket.localPort, remoteAddress: request.socket.remoteAddress };
    const result = { ok: true, service: 'qp-tunnel-demo', instanceId: current.instanceId, startedAt: current.startedAt,
      listening: { host, port: current.port }, requests, request: receipt };
    let body;
    if (path === '/healthz') {
      response.setHeader('Content-Type', 'application/json; charset=utf-8'); body = JSON.stringify(result);
    } else {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      body = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>QP Tunnel 连通性 Demo</title>
<style>body{font:16px/1.6 system-ui,sans-serif;background:#f6f6ff;color:#17213b;margin:0;padding:48px 24px}main{max-width:760px;margin:auto;background:white;border:1px solid #e2e3ef;border-radius:20px;padding:32px}h1{margin:0 0 16px;color:#5546dc}dl{display:grid;grid-template-columns:150px 1fr;gap:12px}dt{color:#647084}dd{margin:0;overflow-wrap:anywhere}a{color:#5546dc}small{color:#647084}</style>
<main><h1>连接成功 · QP Tunnel Demo</h1><p>此页面由内网电脑上的内置测试服务返回。通过公网映射地址打开此页，表示这次请求已到达本机 Demo。</p><dl>
<dt>实例标识</dt><dd>${escape(current.instanceId)}</dd><dt>本机监听</dt><dd>${host}:${current.port}</dd><dt>本次请求</dt><dd>${escape(receipt.method)} /</dd>
<dt>直接连接来源</dt><dd>${escape(receipt.remoteAddress)}</dd><dt>启动时间</dt><dd>${escape(current.startedAt)}</dd></dl>
<p><a href="healthz">查看健康检查 JSON</a></p><small>连接来源通常是本机网关，不代表外部访客 IP。此页不会显示 Cookie、密码、令牌或请求查询参数。停止 Demo 或退出控制台后，此测试服务关闭。</small></main></html>`;
    }
    response.setHeader('Content-Length', Buffer.byteLength(body));
    response.writeHead(200).end(request.method === 'HEAD' ? undefined : body);
  };
  const closeListener = listener => new Promise(resolve => { listener.close(resolve); listener.closeAllConnections(); });
  async function replaceListener(nextPort) {
    const listener = createServer({ maxHeaderSize: 8192 }, handle);
    listener.maxConnections = 32; listener.headersTimeout = 5000; listener.requestTimeout = 5000; listener.keepAliveTimeout = 1000;
    listener.on('clientError', (_error, socket) => socket.destroy());
    listener.on('connect', (_request, socket) => socket.destroy());
    listener.on('upgrade', (_request, socket) => socket.destroy());
    try {
      await new Promise((resolve, reject) => {
        listener.once('error', reject);
        listener.listen({ host, port: nextPort, exclusive: true }, () => { listener.removeListener('error', reject); resolve(); });
      });
    } catch (error) {
      listener.close();
      throw failure(error.code === 'EADDRINUSE' ? 'DEMO_PORT_IN_USE' : 'DEMO_START_FAILED', error.code === 'EADDRINUSE' ? 'Demo 端口已被占用，请选择其他端口。' : 'Demo 无法启动，请检查端口与本机权限。');
    }
    // Keep the old Demo intact until the new listener has successfully bound.
    const previous = server;
    server = listener; requestedPort = nextPort; instanceId = randomUUID(); startedAt = new Date().toISOString(); requests = 0;
    if (previous) await closeListener(previous);
    return status();
  }
  return {
    status,
    start(options = {}) {
      const nextPort = checkedPort(options.port === undefined ? requestedPort : options.port);
      return enqueue(async () => {
        if (server) {
          if (nextPort !== 0 && nextPort !== status().port) throw failure('DEMO_ALREADY_RUNNING', 'Demo 已运行，请先停止再更换端口。');
          return status();
        }
        return replaceListener(nextPort);
      });
    },
    restart(options = {}) {
      const nextPort = checkedPort(options.port === undefined ? requestedPort : options.port);
      return enqueue(async () => {
        if (server && nextPort === status().port) return status();
        return replaceListener(nextPort);
      });
    },
    stop() {
      return enqueue(async () => {
        if (server) {
          const listener = server;
          await closeListener(listener);
          server = null;
        }
        instanceId = null; startedAt = null; requests = 0;
        return status();
      });
    }
  };
}
