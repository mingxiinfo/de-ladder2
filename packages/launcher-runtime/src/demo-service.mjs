import { createServer } from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import { demoHorseMarkup, demoHorseStyles } from './demo-horse.mjs';

const host = '127.0.0.1';
const failure = (code, message) => Object.assign(new Error(message), { code, status: 422 });
const checkedPort = value => {
  if (!Number.isInteger(value) || value < 0 || value > 65535) throw failure('DEMO_PORT_INVALID', 'Demo 端口需为 0–65535 的整数，0 表示自动选择。');
  return value;
};
// Use the browser's actual origin: reverse proxies may rewrite the upstream Host.
// This fixed, CSP-hashed script only writes hostname/port as text; no request metadata is reflected.
const addressScript = `(() => {
  if (!['http:', 'https:'].includes(location.protocol)) return;
  const address = document.getElementById('demo-address');
  address.textContent = location.hostname + ':' + (location.port || (location.protocol === 'https:' ? '443' : '80'));
  address.setAttribute('aria-label', '当前访问地址');
})();`;
const addressScriptHash = createHash('sha256').update(addressScript).digest('base64');

function renderPage(current) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark"><title>连接成功 · QP Tunnel Demo</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#07151e;color:#edf7f8;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
body::before{content:"";position:fixed;inset:0;pointer-events:none;background:radial-gradient(ellipse at 50% 48%,#123e424d,transparent 62%)}
main{position:relative;min-height:100vh;min-height:100svh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:76px 24px 64px}
.brand{position:absolute;top:30px;left:clamp(24px,5vw,64px);font-size:18px;font-weight:700;letter-spacing:-.5px}.brand span{color:#69e0d0}
h1{font-size:clamp(30px,4vw,42px);font-weight:650;line-height:1.3;letter-spacing:-1px;margin:0;text-align:center}
.illustration{position:relative;width:min(720px,100%);margin:0 auto}.scene{display:block;width:100%;height:auto;overflow:visible}
.address{display:block;max-width:100%;margin:0;padding:12px 22px;border:1px solid #28474d;border-radius:99px;background:#10262d;color:#bceee5;font:clamp(15px,2.5vw,21px)/1.5 ui-monospace,SFMono-Regular,Consolas,monospace;text-align:center;overflow-wrap:anywhere}
.motion-toggle{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.motion-label{position:absolute;right:4%;bottom:14%;z-index:1;display:grid;place-items:center;width:36px;height:36px;border:1px solid #28434b;border-radius:50%;color:#8daeb4;background:#0b2028;cursor:pointer}
.motion-label:hover{color:#bceee5;border-color:#589487}.motion-label svg{width:14px;height:14px;fill:currentColor}.resume{display:none}
.motion-toggle:focus-visible+.motion-label{outline:2px solid #80f2dd;outline-offset:4px}.motion-toggle:checked+.motion-label .pause{display:none}.motion-toggle:checked+.motion-label .resume{display:block}
${demoHorseStyles}
.motion-toggle:checked~.scene *{animation-play-state:paused}
@media(max-width:600px){main{padding:88px 20px 60px}.brand{top:24px;font-size:16px}.illustration{margin:24px auto 14px}.motion-label{right:0;bottom:6%;width:32px;height:32px}.address{padding:10px 18px}}
@media(prefers-reduced-motion:reduce){.scene *{animation:none!important}.motion-toggle,.motion-label{display:none}}
</style></head><body><main>
<div class="brand"><span>QP</span> Tunnel</div>
<h1>连接成功</h1>
<div class="illustration"><input class="motion-toggle" type="checkbox" id="pause-motion" aria-label="暂停或继续青鬃动画"><label class="motion-label" for="pause-motion" title="暂停 / 继续动画"><svg class="pause" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2h3v12H4zm5 0h3v12H9z"/></svg><svg class="resume" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 2 10 6-10 6z"/></svg></label>
${demoHorseMarkup}</div>
<code id="demo-address" class="address" aria-label="本机测试地址">${host}:${current.port}</code>
</main><script>${addressScript}</script></body></html>`;
}

/** A temporary, dependency-free upstream for the ordinary service-mapping flow. */
export function createDemoService({ port = 0 } = {}) {
  let requestedPort = checkedPort(port), current = null, staged = null;
  let serial = Promise.resolve();
  const snapshot = record => {
    const address = record?.listener.address(), running = Boolean(address && typeof address === 'object');
    const activePort = running ? address.port : null;
    return { running, host, port: activePort, url: running ? `http://${host}:${activePort}/` : null,
      healthUrl: running ? `http://${host}:${activePort}/healthz` : null, instanceId: record?.instanceId ?? null,
      startedAt: record?.startedAt ?? null, requests: record?.requests ?? 0 };
  };
  const status = () => snapshot(current);
  const enqueue = action => { const next = serial.then(action); serial = next.catch(() => {}); return next; };
  const handle = record => (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'sha256-${addressScriptHash}'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
    response.setHeader('Referrer-Policy', 'no-referrer');
    if (!['GET', 'HEAD'].includes(request.method)) {
      response.writeHead(405, { Allow: 'GET, HEAD', Connection: 'close' }).end('Method not allowed'); return;
    }
    // Never reflect arbitrary headers, credentials, query strings, request bodies or paths.
    const path = String(request.url || '').split('?')[0];
    if (!['/', '/healthz'].includes(path)) { response.writeHead(404).end('Not found'); return; }
    record.requests++;
    const state = snapshot(record);
    const receipt = { method: request.method, path, localAddress: request.socket.localAddress,
      localPort: request.socket.localPort, remoteAddress: request.socket.remoteAddress };
    const result = { ok: true, service: 'qp-tunnel-demo', instanceId: state.instanceId, startedAt: state.startedAt,
      listening: { host, port: state.port }, requests: record.requests, request: receipt };
    let body;
    if (path === '/healthz') {
      response.setHeader('Content-Type', 'application/json; charset=utf-8'); body = JSON.stringify(result);
    } else {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      body = renderPage(state);
    }
    response.setHeader('Content-Length', Buffer.byteLength(body));
    response.writeHead(200).end(request.method === 'HEAD' ? undefined : body);
  };
  const closeListener = listener => new Promise(resolve => { listener.close(resolve); listener.closeAllConnections(); });
  async function bind(nextPort) {
    const record = { instanceId: randomUUID(), startedAt: new Date().toISOString(), requests: 0, listener: null };
    const listener = record.listener = createServer({ maxHeaderSize: 8192 }, handle(record));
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
    return record;
  }
  function assertNoStage() {
    if (staged) throw failure('DEMO_CHANGE_PENDING', 'Demo 端口变更尚未确认，请等待公网映射处理结束。');
  }
  async function activate(next, nextPort) {
    const previous = current; current = next; requestedPort = nextPort;
    if (previous && previous !== next) await closeListener(previous.listener);
    return status();
  }
  return {
    status,
    start(options = {}) {
      const nextPort = checkedPort(options.port === undefined ? requestedPort : options.port);
      return enqueue(async () => {
        assertNoStage();
        if (current) {
          if (nextPort !== 0 && nextPort !== status().port) throw failure('DEMO_ALREADY_RUNNING', 'Demo 已运行，请先停止再更换端口。');
          return status();
        }
        return activate(await bind(nextPort), nextPort);
      });
    },
    restart(options = {}) {
      const nextPort = checkedPort(options.port === undefined ? requestedPort : options.port);
      return enqueue(async () => {
        assertNoStage();
        if (current && nextPort === status().port) return status();
        return activate(await bind(nextPort), nextPort);
      });
    },
    stage(options = {}) {
      const nextPort = checkedPort(options.port === undefined ? requestedPort : options.port);
      return enqueue(async () => {
        assertNoStage();
        const next = current && nextPort === status().port ? current : await bind(nextPort);
        const change = { next, phase: 'pending' }; staged = change;
        return {
          status: () => snapshot(next),
          commit: () => enqueue(async () => {
            if (change.phase === 'committed') return snapshot(next);
            if (staged !== change || change.phase !== 'pending') throw failure('DEMO_STAGE_INVALID', '此 Demo 端口变更已取消，请重新操作。');
            const result = await activate(next, nextPort); change.phase = 'committed'; staged = null; return result;
          }),
          rollback: () => enqueue(async () => {
            if (change.phase === 'rolled-back') return status();
            if (staged !== change || change.phase !== 'pending') throw failure('DEMO_STAGE_INVALID', '此 Demo 端口变更已结束，不能再次回退。');
            if (next !== current) await closeListener(next.listener);
            change.phase = 'rolled-back'; staged = null; return status();
          })
        };
      });
    },
    stop() {
      return enqueue(async () => {
        if (staged) {
          if (staged.next !== current) await closeListener(staged.next.listener);
          staged.phase = 'rolled-back'; staged = null;
        }
        if (current) { await closeListener(current.listener); current = null; }
        return status();
      });
    }
  };
}
