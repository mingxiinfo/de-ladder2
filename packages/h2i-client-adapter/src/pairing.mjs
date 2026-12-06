import { request as httpsRequest } from 'node:https';
import { importClientProfile, fingerprint } from './profile.mjs';

/** Pairing starts with normal HTTPS trust, never an unverified CA download. */
async function exchangeProfile(input, { request = httpsRequest, timeoutMs = 15000, imported, deviceSession = false } = {}) {
  let origin;
  try { origin = new URL(input?.origin); } catch { throw new Error('请输入完整的 HTTPS 公网入口，例如 https://tunnel.example.com。'); }
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('连接码入口必须是 HTTPS 地址，不能包含路径、账号或查询参数。');
  }
  const deviceCode = String(input?.deviceCode ?? '').replaceAll(' ', ''), password = input?.password;
  if (!/^[1-9]\d{8}$/.test(deviceCode) || typeof password !== 'string' || !(deviceSession ? /^\d{12}$/ : /^\d{8}$/).test(password)) throw new Error(deviceSession ? '请输入 9 位设备码和 12 位设备密码。' : '请输入 9 位设备码和 8 位一次性数字密码。');
  const trusted=imported?importClientProfile(imported.profile,imported.caPem):null;
  if(trusted&&trusted.profile.config.bootstrapApiBaseUrl!==origin.origin)throw new Error('已导入的可信资料不属于输入的公网入口。');
  const payload = JSON.stringify({ ...(deviceSession?{schemaVersion:2,kind:'native-device'}:{}), deviceCode, password });
  const value = await new Promise((resolve, reject) => {
    let settled = false, outgoing, incoming;
    const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); outgoing?.destroy(); incoming?.destroy(); error ? reject(error) : resolve(value); };
    const timer = setTimeout(() => finish(new Error('连接码服务未及时响应，请检查公网入口。')), timeoutMs);
    try {
      outgoing = request(new URL('/native-pairing/exchange', origin), { method: 'POST', agent: false, rejectUnauthorized: true, minVersion: 'TLSv1.2',
        ...(trusted&&trusted.profile.trust.publicTls!=='system'?{ca:trusted.caPem}:{}),
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'Content-Length': Buffer.byteLength(payload) } }, response => {
        incoming = response; const chunks = []; let size = 0;
        response.on('data', chunk => { size += chunk.length; if (size > 131072) finish(new Error('连接资料过大。')); else chunks.push(chunk); });
        response.once('error', () => finish(new Error('连接资料传输中断，请在目标电脑重新生成数字密码。')));
        response.once('aborted', () => finish(new Error('连接资料传输中断，请在目标电脑重新生成数字密码。')));
        response.once('end', () => {
          if (response.statusCode !== 200) { finish(new Error(response.statusCode === 429 ? '尝试次数过多，请稍后重试。' : response.statusCode === 403 ? deviceSession?'设备码或设备密码无效，或访问授权已被撤销。':'设备码或数字密码无效、已过期或已使用，请在目标电脑重新生成。' : '连接码服务不可用，请检查入口和服务版本。')); return; }
          try { finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { finish(new Error('服务返回了无效的连接资料。')); }
        });
      });
      outgoing.once('error', () => finish(new Error('无法建立可信 HTTPS 连接。请先配置域名和受信证书；自签名或 IP 入口请使用连接资料导入。')));
      outgoing.end(payload);
    } catch { finish(new Error('无法连接此 HTTPS 入口。')); }
  });
  if(deviceSession&&(value?.schemaVersion!==2||value.kind!=='native-device-session'||value.accessScope!=='published-services'||!value.token))throw new Error('此服务端尚未提供受限设备密码访问，请升级服务端或使用原账号登录。');
  const profile=deviceSession?value.profile:value;
  if (profile?.config?.bootstrapApiBaseUrl !== origin.origin) throw new Error('连接资料不属于输入的公网入口。');
  if(trusted&&(profile.deploymentId!==trusted.profile.deploymentId||fingerprint(profile.trust?.caFingerprint)!==trusted.profile.trust.caFingerprint))throw new Error('连接资料的部署或证书信任已变化，请重新核对并导入。');
  // This exact origin has just passed ordinary HTTPS validation. Retain the
  // supplied private CA only for the deployment's internal application host.
  const candidate=importClientProfile({ ...profile,...(deviceSession?{deviceAccess:{deviceCode,accessScope:'published-services'}}:{}), trust: { ...profile.trust, publicTls: trusted?.profile.trust.publicTls??(trusted?'deployment-ca':'system') } });
  return deviceSession?{imported:candidate,token:value.token}:candidate;
}

export function pairClientProfile(input, options) {return exchangeProfile(input, options);}
/** The session token stays in the main process; the bridge returns only client state. */
export function pairDeviceSession(input, options) {return exchangeProfile(input, {timeoutMs:45000,...options,deviceSession:true});}
