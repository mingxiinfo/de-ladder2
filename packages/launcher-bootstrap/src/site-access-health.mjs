import { request } from 'node:https';
import { isIP } from 'node:net';
import { lstat, realpath, open } from 'node:fs/promises';
import { join, resolve, isAbsolute } from 'node:path';
import { X509Certificate } from 'node:crypto';

const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const advice = '访问链路未通过检查，请检查隧道 UDP 端口、HTTPS 入口端口和两端路由。';
const messages = {
  SITE_ACCESS_HTTP_STATUS: '站点入口已响应，但回源检查未通过。请检查 Domestic Nginx 和本机身份服务。',
  SITE_ACCESS_TLS: '站点入口证书校验失败，请检查部署证书和回源名称。',
  SITE_ACCESS_CA_UNAVAILABLE: '无法读取或确认本部署的 CA 证书，请检查运行目录权限和证书状态。',
  SITE_ACCESS_RESPONSE: '站点入口的健康响应不符合预期，请检查 Nginx 回源配置。',
  SITE_ACCESS_CONFIG: '访问链路的运行配置不完整或不匹配，请检查已安装的部署配置。',
};
const unknown = () => ({ status: 'unknown', checkedAt: null, code: 'SITE_ACCESS_PENDING', message: '正在检查站点访问链路。' });
const failure = code => ({ status: 'failed', checkedAt: new Date().toISOString(), code, message: messages[code] || advice });
const success = () => ({ status: 'healthy', checkedAt: new Date().toISOString(), code: 'SITE_ACCESS_OK', message: '站点隧道与入口回环检查通过。' });

// The caller has verified runtime ownership. Derive one fixed probe from that
// saved deployment; no request URL, path or executable comes from the browser.
function target(config) {
  const profile = config.profile, origin = new URL(profile.access.publicBaseUrl);
  const systemTrust = profile.access.tls?.mode === 'letsencrypt';
  const servername = systemTrust ? origin.hostname : `launcher.${profile.access.dns.zone}`;
  const caFile = join(profile.internal.dataDir, 'secrets', 'pki', 'ca.crt');
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.search || origin.hash
      || !['', '/'].includes(origin.pathname) || isIP(profile.network.domesticAddress) !== 4
      || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(servername)
      || !isAbsolute(profile.internal.dataDir) || !samePath(resolve(profile.internal.dataDir), profile.internal.dataDir)
      || typeof config.pki?.caFile !== 'string' || !samePath(resolve(config.pki.caFile), caFile)) throw new Error('Invalid target');
  return { hostname: profile.network.domesticAddress, port: Number(origin.port || 443), servername, host: origin.host, caFile,
    fingerprint: config.pki.fingerprint, systemTrust };
}

async function deploymentCa(selected, signal) {
  signal.throwIfAborted();
  const info = await lstat(selected.caFile);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 65536
      || !samePath(await realpath(selected.caFile), selected.caFile)) throw new Error('Invalid certificate file');
  const file = await open(selected.caFile, 'r');
  try {
    const opened = await file.stat();
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.nlink !== 1 || opened.size > 65536) throw new Error('Changed certificate file');
    const buffer = Buffer.alloc(65537), { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    signal.throwIfAborted();
    if (bytesRead > 65536) throw new Error('Certificate too large');
    const ca = buffer.subarray(0, bytesRead), certificate = new X509Certificate(ca);
    if (!certificate.ca || (selected.fingerprint && selected.fingerprint !== certificate.fingerprint256)) throw new Error('Changed deployment CA');
    return ca;
  } finally { await file.close(); }
}

/** Read-only round trip: Internal -> Domestic Nginx -> Internal Identity. */
export async function probeSiteAccess(config, { signal, timeoutMs = 5000 } = {}) {
  let selected;
  try { selected = target(config); } catch { return failure('SITE_ACCESS_CONFIG'); }
  if (signal?.aborted) return failure('SITE_ACCESS_ABORTED');
  const controller = new AbortController();
  let timedOut = false, finished = false, req, response, resolveResult;
  const result = new Promise(resolveHealth => { resolveResult = resolveHealth; });
  const finish = value => {
    if (finished) return;
    finished = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
    controller.abort(); response?.destroy(); req?.destroy(); resolveResult(value);
  };
  const abort = () => finish(failure('SITE_ACCESS_ABORTED'));
  const timer = setTimeout(() => { timedOut = true; finish(failure('SITE_ACCESS_TIMEOUT')); }, timeoutMs);
  signal?.addEventListener('abort', abort, { once: true });
  void (async () => {
    let ca;
    try { if (!selected.systemTrust) ca = await deploymentCa(selected, controller.signal); }
    catch { if (!finished) finish(failure('SITE_ACCESS_CA_UNAVAILABLE')); return; }
    if (finished) return;
    try {
      req = request({ hostname: selected.hostname, port: selected.port, path: '/bootstrap-healthz', method: 'GET',
        servername: selected.servername, headers: { Host: selected.host, Accept: 'text/plain', 'Accept-Encoding': 'identity' },
        ca, rejectUnauthorized: true, agent: false, maxHeaderSize: 8192, signal: controller.signal }, res => {
        response = res;
        // Node's raw HTTPS client never follows redirects. Do not read error bodies.
        if (res.statusCode !== 200) { finish(failure('SITE_ACCESS_HTTP_STATUS')); return; }
        if (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity') { finish(failure('SITE_ACCESS_RESPONSE')); return; }
        const parts = []; let bytes = 0;
        res.on('data', chunk => {
          bytes += chunk.length;
          if (bytes > 64) { finish(failure('SITE_ACCESS_RESPONSE')); return; }
          parts.push(chunk);
        });
        res.once('end', () => finish(Buffer.concat(parts).equals(Buffer.from('ok')) ? success() : failure('SITE_ACCESS_RESPONSE')));
        res.once('aborted', () => finish(failure('SITE_ACCESS_CONNECTION')));
        res.once('error', () => finish(failure('SITE_ACCESS_CONNECTION')));
      });
      req.once('error', error => {
        const tlsError = /CERT|TLS|SSL|SELF_SIGNED|VERIFY_LEAF/.test(error.code || '');
        finish(failure(timedOut ? 'SITE_ACCESS_TIMEOUT' : tlsError ? 'SITE_ACCESS_TLS' : 'SITE_ACCESS_CONNECTION'));
      });
      req.end();
    } catch { finish(failure('SITE_ACCESS_CONNECTION')); }
  })();
  return result;
}

/** One deployment, one in-flight probe. Polling never waits for the network. */
export class SiteAccessHealth {
  #entry;
  #closed = false;
  constructor({ probe = probeSiteAccess, now = Date.now, ttlMs = 5000 } = {}) {
    this.probe = probe; this.now = now; this.ttlMs = ttlMs;
  }
  snapshot(config) {
    if (this.#closed) return unknown();
    let key;
    try { key = JSON.stringify([config.profile.deploymentId, target(config)]); }
    catch { return failure('SITE_ACCESS_CONFIG'); }
    if (this.#entry?.key !== key) { this.#entry?.controller.abort(); this.#entry = null; }
    let entry = this.#entry;
    const age = entry?.completedAt === undefined ? Infinity : this.now() - entry.completedAt;
    if (entry?.pending) return unknown();
    if (entry && age >= 0 && age < this.ttlMs) return { ...entry.value };
    entry = { key, controller: new AbortController(), pending: true };
    this.#entry = entry;
    void Promise.resolve().then(() => this.probe(config, { signal: entry.controller.signal })).then(value => {
      // The probe owns all public text. Never propagate arbitrary error text.
      entry.value = value?.status === 'healthy' && value.code === 'SITE_ACCESS_OK' ? success()
        : failure(['SITE_ACCESS_CONFIG', 'SITE_ACCESS_ABORTED', 'SITE_ACCESS_TIMEOUT', 'SITE_ACCESS_CA_UNAVAILABLE',
          'SITE_ACCESS_HTTP_STATUS', 'SITE_ACCESS_RESPONSE', 'SITE_ACCESS_CONNECTION', 'SITE_ACCESS_TLS'].includes(value?.code) ? value.code : 'SITE_ACCESS_CONNECTION');
    }, () => { entry.value = failure('SITE_ACCESS_CONNECTION'); }).finally(() => {
      entry.completedAt = this.now(); entry.pending = false;
    });
    return unknown();
  }
  close() { this.#closed = true; this.#entry?.controller.abort(); }
}
