// Wizard state is a non-secret editing checkpoint, never evidence that installation succeeded.
const text = value => typeof value === 'string' && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value);
const number = value => value === null || Number.isSafeInteger(value) && Math.abs(value) <= 999999;
const choice = values => value => values.includes(value);
const draftShape = {
  schemaVersion: choice([1]), deploymentId: text,
  internal: { id: text, os: choice(['windows', 'linux', 'macos']), runtime: choice(['native', 'docker']), dataDir: text,
    ports: { api: number, identity: number, dns: number }, database: { mode: choice(['managed']), port: number } },
  domestic: { id: text, os: choice(['linux']), runtime: choice(['native', 'docker']),
    ssh: { host: text, port: number, user: text, identityFile: text, knownHostsFile: text } },
  network: { driver: choice(['wireguard']), endpoint: { host: text, port: number }, subnet: text, domesticAddress: text,
    internalAddress: text, clientSubnet: text, lanCidrs: value => Array.isArray(value) && value.length <= 256 && value.every(text),
    site: { driver: choice(['openvpn']), port: number, transport: choice(['udp', 'tcp']) } },
  access: { publicBaseUrl: text, issuer: text, tls: { mode: choice(['private-ca', 'provided', 'letsencrypt']), email: text, agreeToTerms: value => typeof value === 'boolean' }, dns: { zone: text, server: text } }
};

function invalid(message = '向导状态格式无效；不会保存密码或未知字段。') { return Object.assign(new Error(message), { status: 422 }); }
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value)); }
function shape(value, expected, path = '') {
  if (typeof expected === 'function') { if (!expected(value)) throw invalid(); return; }
  if (!object(value) || Object.keys(value).some(key => !Object.hasOwn(expected, key))) throw invalid();
  for (const [key, child] of Object.entries(expected)) {
    if (path === 'network' && key === 'site' && !Object.hasOwn(value, key)) continue;
    if (path === 'access.tls' && ['email', 'agreeToTerms'].includes(key) && !Object.hasOwn(value, key)) continue;
    if (!Object.hasOwn(value, key)) throw invalid();
    shape(value[key], child, path ? `${path}.${key}` : key);
  }
}
function version(value) { return Number.isSafeInteger(value) && value >= 0; }
function validateValues(value) {
  if (value.rememberSshPassword !== undefined && typeof value.rememberSshPassword !== 'boolean') throw invalid();
  if (![0, 1, 2].includes(value.step) || !['setup', 'overview', 'advanced'].includes(value.view)
    || !['password', 'key', 'agent'].includes(value.auth) || typeof value.adminAccount !== 'string'
    || value.adminAccount.length > 64 || /[\x00-\x1f\x7f]/.test(value.adminAccount)) throw invalid();
  if (value.draft !== null) shape(value.draft, draftShape);
}

export function validateSetupRequest(value, restart = false) {
  const keys = ['expectedRevision', 'expectedProfileRevision', ...(restart ? [] : ['step', 'view', 'auth', 'adminAccount', 'draft'])];
  if (!object(value) || Object.keys(value).some(key => !keys.includes(key) && (restart || key !== 'rememberSshPassword')) || keys.some(key => !Object.hasOwn(value, key))
    || !version(value.expectedRevision) || !version(value.expectedProfileRevision)) throw invalid();
  if (!restart) validateValues(value);
}

export function setupSnapshot(record, saved) {
  if (!record) return { revision: 0, profileRevision: saved.revision, step: 0, view: 'setup',
    auth: saved.profile?.domestic.ssh.identityFile ? 'key' : 'password', adminAccount: 'admin', rememberSshPassword: true, draft: null };
  const keys = ['revision', 'profileRevision', 'step', 'view', 'auth', 'adminAccount', 'rememberSshPassword', 'draft', 'updatedAt'];
  if (!object(record) || Object.keys(record).some(key => !keys.includes(key)) || !version(record.revision)
    || !version(record.profileRevision) || typeof record.updatedAt !== 'string' || !Number.isFinite(Date.parse(record.updatedAt))) throw new Error('本机向导状态损坏，请保留 setup.json 并检查备份。');
  try { validateValues(record); } catch { throw new Error('本机向导状态损坏，请保留 setup.json 并检查备份。'); }
  const normalized = { ...record, rememberSshPassword: record.rememberSshPassword ?? true };
  return record.profileRevision === saved.revision ? normalized : { ...normalized, profileRevision: saved.revision, draft: null, step: 0, view: 'setup' };
}
