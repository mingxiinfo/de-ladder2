import { createServer, request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { createServer as tcpServer, createConnection } from 'node:net';
import { createSocket } from 'node:dgram';
import { rootCertificates } from 'node:tls';
import { validateServiceRules, serviceGeneration } from './service-rules.mjs';

const address = value => String(value ?? '').replace(/^::ffff:/, '');
const hop = ['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade'];
function headers(input, { websocket = false } = {}) {
  const omit = new Set([...hop, ...String(input.connection || '').split(',').map(value => value.trim().toLowerCase()),
    'forwarded','x-forwarded-for','x-forwarded-host','x-forwarded-proto','x-real-ip','x-mx-ops-token','x-mx-identity-gateway','x-mx-client-ip','x-qp-native-console-key']);
  const result = Object.fromEntries(Object.entries(input).filter(([key]) => !omit.has(key.toLowerCase())));
  if (websocket) { result.connection = 'Upgrade'; result.upgrade = 'websocket'; }
  return result;
}
const publicFailure = (code, message) => Object.assign(new Error(message), { code, status: 422 });

/** Only fixed OS error codes enter public state; never relay the underlying error text. */
export function gatewayBindFailure(code, rule) {
  const port = rule.internalPort;
  const remedy = rule.upstream.port === port
    ? '目标业务若监听 0.0.0.0 或 ::，会占用隧道地址上的同一端口。请只更换 Internal 转发端口；目标业务端口和 Domestic 端口可保持不变。'
    : '请选择空闲的 Internal 转发端口；目标业务端口和 Domestic 端口可保持不变。';
  if (code === 'EADDRINUSE') return publicFailure('SERVICE_BIND_EADDRINUSE', `Internal 转发端口 ${port} 已被占用。${remedy}`);
  if (code === 'EACCES') return publicFailure('SERVICE_BIND_EACCES', `Internal 转发端口 ${port} 无法绑定，可能被其他监听、系统保留端口或权限限制阻止。${remedy}`);
  if (code === 'EADDRNOTAVAIL') return publicFailure('SERVICE_BIND_EADDRNOTAVAIL', `Internal 隧道地址尚未就绪，无法监听转发端口 ${port}。请先核对站点隧道和本机地址后重试。`);
  return publicFailure('GATEWAY_LISTENER_FAILED', `Internal 转发端口 ${port} 监听失败，原因尚未确认，请检查本机运行状态后重试。`);
}

/** One packaged gateway, bound only to the deployment's tunnel address. */
export class ServiceGateway {
  constructor(profile, tls, { peers = () => new Set(), now = Date.now, maxConnections = 256, udpIdleMs = 30000, onEvent = () => {} } = {}) {
    this.profile = profile; this.tls = tls; this.peers = peers; this.now = now; this.maxConnections = maxConnections; this.udpIdleMs = udpIdleMs; this.onEvent = onEvent;
    this.entries = new Map(); this.rules = []; this.serial = Promise.resolve(); this.closed = false;
    this.timer = setInterval(() => this.expire(), 1000); this.timer.unref();
  }
  allowed(rule, source) { source = address(source); return (rule.access === 'public' && source === this.profile.network.domesticAddress) || this.peers().has(source); }
  event(entry, code) { entry.failures++; entry.lastError = code; this.onEvent({ serviceId: entry.rule.id, level: 'error', code, at: new Date(this.now()).toISOString() }); }
  track(entry, socket, source) {
    if (entry.sockets.size >= this.maxConnections) { socket.destroy(); this.event(entry, 'GATEWAY_CONNECTION_LIMIT'); return false; }
    entry.sockets.set(socket, address(source)); socket.once('close', () => entry.sockets.delete(socket)); socket.on('error', () => {}); return true;
  }
  expire() {
    for (const entry of this.entries.values()) {
      for (const [socket, source] of entry.sockets) if (!this.allowed(entry.rule, source)) socket.destroy();
      for (const [key, item] of entry.udp) if (!this.allowed(entry.rule, item.source) || this.now() - item.last > this.udpIdleMs) { item.socket.close(); entry.udp.delete(key); }
    }
  }
  async open(rule) {
    const entry = { rule, sockets: new Map(), udp: new Map(), failures: 0, lastError: null, server: null };
    if (rule.protocol === 'http') {
      entry.server = createServer({ ...this.tls, minVersion: 'TLSv1.2', maxHeaderSize: 16384, handshakeTimeout: 5000 }, (req, res) => this.http(entry, req, res));
      entry.server.on('upgrade', (req, socket, head) => this.http(entry, req, socket, head));
      entry.server.on('connection', socket => { if (!this.allowed(rule, socket.remoteAddress)) socket.destroy(); else this.track(entry, socket, socket.remoteAddress); });
      entry.server.on('secureConnection', socket => { if (!this.allowed(rule, socket.remoteAddress)) socket.destroy(); });
      entry.server.on('tlsClientError', () => {}); entry.server.on('clientError', (_error,socket) => socket.destroy());
      entry.server.on('connect', (_req,socket) => socket.destroy());
      entry.server.headersTimeout = 15000; entry.server.requestTimeout = 120000;
    } else if (rule.protocol === 'tcp') {
      entry.server = tcpServer(socket => {
        if (!this.allowed(rule, socket.remoteAddress) || !this.track(entry, socket, socket.remoteAddress)) { socket.destroy(); return; }
        const upstream = createConnection({ host: rule.upstream.host, port: rule.upstream.port });
        const timer = setTimeout(() => upstream.destroy(Object.assign(new Error(), { code: 'ETIMEDOUT' })), 5000);
        upstream.once('connect', () => clearTimeout(timer));
        upstream.on('error', () => { clearTimeout(timer); this.event(entry, 'UPSTREAM_UNAVAILABLE'); socket.destroy(); });
        socket.once('close', () => { clearTimeout(timer); upstream.destroy(); }); upstream.once('close', () => socket.destroy());
        socket.pipe(upstream); upstream.pipe(socket);
      });
    } else {
      entry.server = createSocket('udp4'); entry.server.on('message', (data, info) => this.udp(entry, data, info));
    }
    try {
      await new Promise((resolve, reject) => {
        const error = failure => { entry.server.removeListener('listening', ready); reject(gatewayBindFailure(failure?.code, rule)); };
        const ready = () => { entry.server.removeListener('error', error); entry.server.on('error', () => this.event(entry, 'GATEWAY_LISTENER_ERROR')); resolve(); };
        entry.server.once('error', error); entry.server.once('listening', ready);
        if (rule.protocol === 'udp') entry.server.bind(rule.internalPort, this.profile.network.internalAddress);
        else entry.server.listen({ port: rule.internalPort, host: this.profile.network.internalAddress, exclusive: true });
      });
      return entry;
    } catch (error) { try { entry.server.close(); } catch {} throw error; }
  }
  http(entry, req, output, head) {
    const upgrade = head !== undefined, rule = entry.rule, source = address(req.socket.remoteAddress);
    if (!this.allowed(rule, source) || !req.url?.startsWith('/') || req.url.length > 8192 || (upgrade && String(req.headers.upgrade).toLowerCase() !== 'websocket')) {
      if (upgrade) output.destroy(); else output.writeHead(403).end('Access denied'); return;
    }
    const forwarded = headers(req.headers, { websocket: upgrade });
    forwarded['x-forwarded-for'] = source; forwarded['x-forwarded-proto'] = 'https'; forwarded['x-forwarded-host'] = req.headers.host || '';
    if (rule.access === 'public' && source === this.profile.network.domesticAddress) {
      // Only the owned Domestic hop can describe the public HTTP/TLS connection.
      if (['http','https'].includes(req.headers['x-forwarded-proto'])) forwarded['x-forwarded-proto'] = req.headers['x-forwarded-proto'];
      forwarded['x-forwarded-host'] = `${new URL(this.profile.access.publicBaseUrl).hostname}:${rule.domesticPort}`;
    }
    const request = rule.upstream.scheme === 'https' ? httpsRequest : httpRequest;
    const proxy = request({ hostname: rule.upstream.host, port: rule.upstream.port, path: req.url, method: req.method,
      headers: forwarded, agent: false, maxHeaderSize: 16384, ...(rule.upstream.scheme === 'https' ? { rejectUnauthorized: true, ca: [...rootCertificates, this.tls.ca] } : {}) }, response => {
      if (upgrade) { response.destroy(); output.destroy(); return; }
      output.writeHead(response.statusCode || 502, headers(response.headers)); response.pipe(output);
      response.on('error', () => output.destroy()); output.once('close', () => response.destroy());
    });
    proxy.setTimeout(60000, () => proxy.destroy());
    proxy.on('error', () => { this.event(entry, 'UPSTREAM_UNAVAILABLE'); if (upgrade) output.destroy(); else if (!output.headersSent) output.writeHead(502).end('Service unavailable'); else output.destroy(); });
    req.once('aborted', () => proxy.destroy()); output.once('close', () => proxy.destroy());
    if (upgrade) {
      proxy.once('upgrade', (response, upstream, upstreamHead) => {
        if (!this.allowed(rule, source) || response.statusCode !== 101) { upstream.destroy(); output.destroy(); return; }
        const values = headers(response.headers, { websocket: true });
        output.write('HTTP/1.1 101 Switching Protocols\r\n' + Object.entries(values).map(([key,value]) => `${key}: ${value}`).join('\r\n') + '\r\n\r\n');
        if (head.length) upstream.write(head); if (upstreamHead.length) output.write(upstreamHead);
        upstream.on('error', () => output.destroy()); output.once('close', () => upstream.destroy()); upstream.once('close', () => output.destroy());
        output.pipe(upstream); upstream.pipe(output);
      });
      proxy.end();
    } else req.pipe(proxy);
  }
  udp(entry, data, info) {
    const source = address(info.address); if (!this.allowed(entry.rule, source) || data.length > 65507) return;
    const key = `${source}:${info.port}`; let item = entry.udp.get(key);
    if (!item) {
      if (entry.udp.size >= this.maxConnections) { this.event(entry, 'GATEWAY_CONNECTION_LIMIT'); return; }
      const socket = createSocket(entry.rule.upstream.host === '::1' ? 'udp6' : 'udp4');
      item = { socket, source, port: info.port, last: this.now(), ready: false, queue: [] }; entry.udp.set(key, item);
      socket.on('error', () => { this.event(entry, 'UPSTREAM_UNAVAILABLE'); entry.udp.delete(key); try { socket.close(); } catch {} });
      socket.on('message', reply => { if (this.allowed(entry.rule, source)) entry.server.send(reply, info.port, source, () => {}); });
      socket.connect(entry.rule.upstream.port, entry.rule.upstream.host, () => { item.ready = true; for (const packet of item.queue) socket.send(packet, () => {}); item.queue = []; });
    }
    item.last = this.now(); if (item.ready) item.socket.send(data, () => {}); else if (item.queue.length < 4) item.queue.push(Buffer.from(data));
  }
  apply(input) {
    const next = validateServiceRules(this.profile, input);
    const execution = this.serial.then(async () => {
      if (this.closed) throw publicFailure('GATEWAY_CLOSED', '网关已停止。');
      const previous = this.rules, unchanged = new Set(), removed = [], added = [];
      for (const rule of next.filter(rule => rule.enabled)) {
        const old = this.entries.get(rule.id); if (old && serviceGeneration([old.rule]) === serviceGeneration([rule])) unchanged.add(rule.id);
      }
      try {
        for (const [id, entry] of [...this.entries]) if (!unchanged.has(id)) { removed.push(entry.rule); await this.closeEntry(entry); this.entries.delete(id); }
        for (const rule of next.filter(rule => rule.enabled && !unchanged.has(rule.id))) { this.entries.set(rule.id, await this.open(rule)); added.push(rule.id); }
        this.rules = next; return this.status();
      } catch (error) {
        for (const id of added) { await this.closeEntry(this.entries.get(id)); this.entries.delete(id); }
        try { for (const rule of removed) this.entries.set(rule.id, await this.open(rule)); this.rules = previous; }
        catch { throw publicFailure('GATEWAY_ROLLBACK_FAILED', '网关端口变更失败，旧监听未完全恢复，请检查占用后重试。'); }
        throw error;
      }
    });
    this.serial = execution.catch(() => {}); return execution;
  }
  status() { return { generation: serviceGeneration(this.rules), listeners: [...this.entries.values()].map(entry => ({ id: entry.rule.id, port: entry.rule.internalPort, listening: true,
    connections: entry.sockets.size + entry.udp.size, failures: entry.failures, lastError: entry.lastError })) }; }
  async closeEntry(entry) {
    for (const socket of entry.sockets.keys()) socket.destroy();
    for (const item of entry.udp.values()) { try { item.socket.close(); } catch {} } entry.udp.clear();
    await new Promise(resolve => { try { entry.server.close(resolve); entry.server.closeAllConnections?.(); } catch { resolve(); } });
  }
  async close() { this.closed = true; clearInterval(this.timer); await this.serial; await Promise.all([...this.entries.values()].map(entry => this.closeEntry(entry))); this.entries.clear(); }
}
