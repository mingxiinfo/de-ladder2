import { readFile } from 'node:fs/promises';
import { NativeAdminError } from './admin-request.mjs';

const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>QP Tunnel · 管理</title><link rel="stylesheet" href="/admin/qp-admin.css"><script defer src="/admin/qp-admin.js"></script></head>
<body><header><a class="brand" href="/admin/"><span aria-hidden="true">QP</span>QP Tunnel</a><span class="product">Internal</span></header>
<main><section class="card" aria-labelledby="heading"><div class="eyebrow">管理这台电脑的访问服务</div><h1 id="heading">登录 QP Tunnel</h1>
<p id="status" role="status">使用安装时设置的管理员账号和密码。</p><div id="error" role="alert" hidden></div>
<a class="primary" id="login" href="/auth/admin/login">登录</a><a class="primary" id="services" href="/admin/services/" hidden>进入服务管理</a>
<button id="retry" type="button" hidden>重新检查</button><button id="logout" type="button" hidden>退出当前账号</button>
<p class="help">忘记密码？请在这台电脑的 QP Tunnel 控制台中重置。</p><noscript><p>点击登录后可继续验证账号。管理页面需要浏览器启用 JavaScript。</p></noscript>
</section></main></body></html>`;

const css = `:root{color-scheme:light;--accent:#6655ff;--text:#24324b;--muted:#778099;--line:#e1e4f2}*{box-sizing:border-box}[hidden]{display:none!important}body{margin:0;min-height:100vh;background:#f6f7fc;color:var(--text);font:15px/1.55 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}header{height:88px;display:flex;align-items:center;gap:16px;padding:0 40px}.brand{display:flex;align-items:center;gap:12px;font-weight:700;font-size:23px;text-decoration:none;color:var(--text)}.brand span{display:grid;place-items:center;width:40px;height:40px;border-radius:12px;background:var(--accent);color:white;font-size:15px}.product{color:var(--muted);font-size:13px}main{display:grid;place-items:start center;padding:9vh 24px 48px}.card{width:min(100%,460px);padding:38px;background:white;border:1px solid var(--line);border-radius:22px;box-shadow:0 18px 60px #24324b06}.eyebrow{font-size:13px;color:var(--muted)}h1{font-size:29px;margin:12px 0 16px;letter-spacing:-.5px}#status{min-height:48px;margin:0 0 24px;color:var(--muted)}a.primary,button{display:block;width:100%;min-height:46px;padding:11px 18px;border-radius:10px;font:inherit;text-align:center;text-decoration:none;cursor:pointer}a.primary{background:var(--accent);color:white;font-weight:600}button{margin-top:12px;border:1px solid var(--line);background:white;color:var(--text)}button:disabled{opacity:.6;cursor:wait}a:focus-visible,button:focus-visible{outline:3px solid #aba2ff;outline-offset:4px}#error{margin-bottom:20px;padding:12px;border:1px solid #f3cdd4;border-radius:10px;background:#fff6f7;color:#ad354d}.help{margin:26px 0 0;padding-top:22px;border-top:1px solid var(--line);font-size:13px;color:var(--muted)}@media(max-width:520px){header{padding:0 24px}main{padding-top:5vh}.card{padding:28px}}`;

const js = `(() => {
const el = id => document.getElementById(id); let current;
async function request(path, body) {
  const response = await fetch(path, { credentials:'same-origin', cache:'no-store', redirect:'error', signal:AbortSignal.timeout(5000),
    ...(body ? {method:'POST',headers:{'Content-Type':'application/json','X-MX-Admin-CSRF':current?.csrf || ''},body:JSON.stringify(body)} : {}) });
  if (!response.ok) throw new Error('unavailable'); return response.json();
}
async function refresh() {
  el('retry').disabled=true; el('error').hidden=true;
  try {
    current=await request('/auth/admin/session');
    if (current?.enabled!==true || current.unavailable) throw new Error('unavailable');
    const personal=current.authenticated===true && current.authMethod!=='ops-token' && !current.bindingRequired;
    el('logout').hidden=!current.authenticated; el('services').hidden=true; el('login').hidden=false;
    if (personal && current.canManage===true) { el('status').textContent='已登录，正在打开服务管理。'; el('services').hidden=false; el('login').hidden=true; location.replace('/admin/services/'); return; }
    el('status').textContent=personal?'此账号没有管理权限，请切换管理员账号。':'使用安装时设置的管理员账号和密码。';
    el('login').href=current.authenticated?'/auth/admin/login?switch=1':'/auth/admin/login';
    el('login').textContent=current.authenticated?'切换账号':'登录'; el('retry').hidden=true;
    if (new URLSearchParams(location.search).get('sso_error')==='login_failed') {el('error').textContent='登录未完成，请重新登录。';el('error').hidden=false;}
  } catch { el('status').textContent='暂时无法确认登录状态。';el('error').textContent='请检查连接后重试，也可以直接点击登录。';el('error').hidden=false;el('retry').hidden=false; }
  finally {el('retry').disabled=false;}
}
el('retry').addEventListener('click',refresh);
el('logout').addEventListener('click',async()=>{el('logout').disabled=true;try{await request('/auth/admin/logout',{});location.replace('/admin/');}catch{el('error').textContent='退出未完成，请重试。';el('error').hidden=false;}finally{el('logout').disabled=false;}});
void refresh();
})();`;

const securityHeaders = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
const assets = new Map([
  ['/admin/', { type: 'text/html; charset=utf-8', text: html }], ['/admin/index.html', { type: 'text/html; charset=utf-8', text: html }],
  ['/admin/qp-admin.css', { type: 'text/css; charset=utf-8', text: css }], ['/admin/qp-admin.js', { type: 'text/javascript; charset=utf-8', text: js }],
  ['/admin/services/', { type: 'text/html; charset=utf-8', file: '../ui/services/index.html' }],
  ['/admin/services/services.css', { type: 'text/css; charset=utf-8', file: '../ui/services/services.css' }],
  ['/admin/services/services.js', { type: 'text/javascript; charset=utf-8', file: '../ui/services/services.js' }],
]);

export function createNativeAdminHandler(runtime, { read = readFile } = {}) {
  const host = new URL(runtime.profile.access.publicBaseUrl).host;
  return async (req, res) => {
    const path = (req.url || '').split('?')[0];
    if (path !== '/' && path !== '/admin' && !path.startsWith('/admin/') && path !== '/auth/admin/ops-login') return false;
    if (req.headers.host !== host) { res.writeHead(421).end(); return true; }
    if (path === '/auth/admin/ops-login') { res.writeHead(404, { ...securityHeaders, 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ code: 'ADMIN_ACCOUNT_LOGIN_REQUIRED', message: '请使用管理账号登录。' })); return true; }
    if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405, securityHeaders).end(); return true; }
    if (['/', '/admin', '/admin/services'].includes(path)) { res.writeHead(302, { ...securityHeaders, Location: path === '/admin/services' ? '/admin/services/' : '/admin/' }).end(); return true; }
    const asset = assets.get(path);
    if (!asset) { res.writeHead(404, securityHeaders).end(); return true; }
    let body;
    try { body = asset.file ? await read(new URL(asset.file, import.meta.url)) : asset.text; }
    catch { throw new NativeAdminError(503, 'ADMIN_ASSET_UNAVAILABLE', '管理页面尚未就绪，请稍后重试。'); }
    res.writeHead(200, { ...securityHeaders, 'Content-Type': asset.type }); res.end(req.method === 'HEAD' ? undefined : body); return true;
  };
}

// Preserve the reviewed OIDC forms, actions, CSRF, cookies and protocol IDs.
// Change only visible HTML text; never rewrite URLs, input values or scripts.
export function brandIdentityHtml(value) {
  return value.split(/(<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)>)/gi).map(part => /^<(?:script|style)\b/i.test(part) ? part
    : part.replace(/(<span class="mark"[^>]*>)MX(<\/span>)/g, '$1QP$2')
      .replace(/>([^<>]+)</g, (_match, text) => '>' + text.replace(/\bMX Launcher\b/g, 'QP Tunnel').replace(/\bMX\b/g, 'QP Tunnel').replace(/\bLauncher\b/g, 'QP Tunnel') + '<')).join('');
}

export function brandIdentityResponse(res) {
  const original = { writeHead: res.writeHead, write: res.write, end: res.end };
  let htmlResponse = false, bytes = 0, oversized = false; const chunks = [];
  const isHtml = () => htmlResponse || /text\/html/i.test(String(res.getHeader('Content-Type') || ''));
  const append = (chunk, encoding) => {
    if (chunk === undefined || chunk === null) return;
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === 'string' ? encoding : undefined);
    bytes += buffer.length; if (bytes > 1024 * 1024) { oversized = true; return; } chunks.push(buffer);
  };
  res.writeHead = function (status, message, headers) {
    const supplied = typeof message === 'object' ? message : headers;
    if (supplied && !Array.isArray(supplied)) {
      htmlResponse = /text\/html/i.test(String(Object.entries(supplied).find(([name]) => name.toLowerCase() === 'content-type')?.[1] || ''));
      if (isHtml()) {
        const filtered = Object.fromEntries(Object.entries(supplied).filter(([name]) => !['content-length', 'etag'].includes(name.toLowerCase())));
        if (typeof message === 'object') message = filtered; else headers = filtered;
      }
    }
    if (isHtml() && !res.headersSent) { res.removeHeader('Content-Length'); res.removeHeader('ETag'); }
    return original.writeHead.call(this, status, message, headers);
  };
  res.write = function (chunk, encoding, callback) {
    if (!isHtml()) return original.write.call(this, chunk, encoding, callback);
    append(chunk, encoding); const done = typeof encoding === 'function' ? encoding : callback; if (done) queueMicrotask(done); return true;
  };
  res.end = function (chunk, encoding, callback) {
    if (!isHtml()) return original.end.call(this, chunk, encoding, callback);
    append(typeof chunk === 'function' ? undefined : chunk, encoding);
    res.writeHead = original.writeHead; res.write = original.write; res.end = original.end;
    if (!res.headersSent) { res.removeHeader('Content-Length'); res.removeHeader('ETag'); }
    const output = oversized ? '<!doctype html><title>QP Tunnel</title><p>登录页面暂不可用，请稍后重试。</p>' : brandIdentityHtml(Buffer.concat(chunks).toString('utf8'));
    return original.end.call(this, output, 'utf8', typeof chunk === 'function' ? chunk : typeof encoding === 'function' ? encoding : callback);
  };
}
