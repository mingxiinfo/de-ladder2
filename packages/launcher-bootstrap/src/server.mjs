import { createServer } from 'node:http';
import { randomBytes, randomUUID, createHmac, timingSafeEqual } from 'node:crypto';
import { readFile, writeFile, rename, unlink, lstat, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve, basename } from 'node:path';
import { validateProfile } from './profile.mjs';
import { createPlan } from './plan.mjs';
import { inspectLocal, inspectDomestic } from './preflight.mjs';
import { BootstrapState, PersistentTasks, PreflightTasks, ConflictError, acquireStateLock } from './state.mjs';
import { RuntimeController } from './runtime-controller.mjs';
import { SshAccess } from './ssh-access.mjs';
import { InstallController } from './install-controller.mjs';
import { SshCredentials } from './ssh-credentials.mjs';
import { ElevationRuntime, assertElevationIdle } from './windows-elevation.mjs';
import { collectDiagnostics } from './diagnostics.mjs';
import { hostname } from 'node:os';
import { checkDomain } from './domain-guidance.mjs';
import { createDemoService } from '../../launcher-runtime/src/demo-service.mjs';
import { createDemoPublication } from './demo-publication.mjs';
import { extensionCatalog } from '../../launcher-runtime/src/extension-manifest.mjs';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/product-features.js', ['product-features.js', 'text/javascript; charset=utf-8']],
  ['/topology.js', ['topology.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/assets/qpjoy-mark.svg', ['assets/qpjoy-mark.svg', 'image/svg+xml']]
]);
const uiDirectory = fileURLToPath(new URL('../ui/', import.meta.url));
const servicesDirectory = fileURLToPath(new URL('../../launcher-runtime/ui/services/', import.meta.url));
const servicesAssets = new Map([['/runtime-services/services.js', ['services.js', 'text/javascript; charset=utf-8']], ['/runtime-services/services.css', ['services.css', 'text/css; charset=utf-8']]]);
const sourceRoot = fileURLToPath(new URL('../../../', import.meta.url));
const instanceFilename = 'console-instance.json';
const designDirectory = fileURLToPath(new URL('../../../console/ui-design/dist/', import.meta.url));
const designAssets = new Map([
  ['/ui-design/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/ui-design/tokens.css', ['tokens.css', 'text/css; charset=utf-8']],
  ['/ui-design/select.css', ['select.css', 'text/css; charset=utf-8']],
  ['/ui-design/select.js', ['select.js', 'text/javascript; charset=utf-8']]
]);
const capabilities = { stage: 'bootstrap-local-runtime', installation: false,
  localPreflight: true, domesticPreflight: true, profilePersistence: true,
  message: '可保存配置、检查环境，并使用完整运行包准备本机服务与部署站点网络；完整客户端链路仍需验收。' };

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
async function jsonBody(request) {
  if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
    throw new HttpError(415, '请求必须使用 JSON。');
  }
  const chunks = []; let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 128 * 1024) throw new HttpError(413, '配置内容过大。');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new HttpError(400, 'JSON 格式不正确。'); }
}
function authorized(request, token) {
  const supplied = Buffer.from(request.headers.authorization ?? '');
  const expected = Buffer.from(`Bearer ${token}`);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}
function checked(input) {
  const result = validateProfile(input);
  if (!result.valid) {
    const error = new HttpError(422, '部署配置未通过校验。');
    error.errors = result.errors;
    throw error;
  }
  return result.profile;
}

async function instanceIdentity(stateDir, runtimeBundle, url, developmentMode) {
  const metadata = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const root = await realpath(sourceRoot), directory = await realpath(stateDir);
  const packaged = runtimeBundle?.packageRoot && resolve(runtimeBundle.packageRoot).toLowerCase() === root.toLowerCase()
    && /^[a-f0-9]{64}$/.test(runtimeBundle.packageManifestDigest ?? '');
  return { schemaVersion: 1, product: 'qpjoy.launcher.bootstrap', instanceId: randomUUID(),
    version: metadata.version, kind: packaged ? 'package' : 'source', sourceRoot: root, developmentMode,
    packageId: packaged ? basename(root) : null, manifestDigest: packaged ? runtimeBundle.packageManifestDigest : null,
    stateDir: directory, pid: process.pid, startedAt: new Date().toISOString(), url };
}
async function saveInstance(stateDir, record) {
  const file = join(stateDir, instanceFilename), temporary = `${file}.${record.instance.instanceId}.tmp`;
  try {
    try { const info = await lstat(file); if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error('控制台身份文件路径不安全。'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await writeFile(temporary, JSON.stringify(record), { flag: 'wx', mode: 0o600 }); await rename(temporary, file);
  } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}
async function removeInstance(stateDir, instanceId) {
  const file = join(stateDir, instanceFilename);
  try {
    const info = await lstat(file);
    if (info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && JSON.parse(await readFile(file, 'utf8')).instance?.instanceId === instanceId) await unlink(file);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export async function startBootstrapServer({ stateDir, port = 18089,
  token = randomBytes(32).toString('hex'), inspectors = { local: inspectLocal, domestic: inspectDomestic }, runtimeBundle, runtimeDependencies, sshDependencies, credentialDependencies, elevationDependencies, developmentMode } = {}) {
  if (!stateDir) throw new Error('stateDir is required');
  if (typeof token !== 'string' || token.length < 32) throw new Error('引导访问令牌过短');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('监听端口无效');
  developmentMode ??= runtimeDependencies?.developmentMode ?? null;
  if (developmentMode !== null && !['source', 'bundle'].includes(developmentMode)) throw new Error('开发模式必须为 source 或 bundle。');
  const useElevation = !runtimeDependencies || Boolean(elevationDependencies);
  if (developmentMode) runtimeDependencies = { ...runtimeDependencies, developmentMode };
  stateDir = resolve(stateDir);
  const unlock = await acquireStateLock(stateDir);
  const state = new BootstrapState(stateDir);
  try { await assertElevationIdle(stateDir); await state.initialize(); } catch (error) { await unlock(); throw error; }
  const runner = new PersistentTasks(state);
  const runtime = useElevation ? new ElevationRuntime(state, runner, runtimeBundle, { ...runtimeDependencies, ...elevationDependencies })
    : new RuntimeController(state, runner, runtimeBundle, runtimeDependencies);
  try { await runtime.initialize(); } catch (error) { await unlock(); throw error; }
  const tasks = new PreflightTasks(state, {
    local: (profile, options) => useElevation && inspectors.local === inspectLocal
      ? runtime.inspectLocal(profile, options) : inspectors.local(profile, options),
    domestic: (profile, options) => inspectors.domestic(profile, options),
  }, runner);
  const installation = new InstallController(state, tasks, runtime);
  const sshAccess = new SshAccess(state, runtime, sshDependencies);
  const sshCredentials = new SshCredentials(stateDir, credentialDependencies);
  const demo = createDemoService();
  const demoPublication = await createDemoPublication({ demo, runtime, directory: stateDir, getProfile: () => state.profile() });
  let origin, instance, shuttingDown = false;
  // This proves a live endpoint matches its local descriptor; it never authorizes API access.
  const probeKey = randomBytes(32).toString('hex');
  let collectingDiagnostics;
  function diagnostics() {
    // Concurrent refresh/export requests share a bounded, read-only collection.
    collectingDiagnostics ??= (async () => {
      let report;
      try { report = await runtime.diagnostics(); }
      catch { report = await collectDiagnostics({ state }); }
      report.instance = { version: instance?.version, kind: instance?.kind, developmentMode: instance?.developmentMode,
        startedAt: instance?.startedAt, pid: instance?.pid, packageId: instance?.packageId,
        manifestDigest: instance?.manifestDigest, sourceRoot: instance?.sourceRoot, platform: process.platform, architecture: process.arch };
      return report;
    })().finally(() => { collectingDiagnostics = null; });
    return collectingDiagnostics;
  }
  const requests = new Set();
  let mutationQueue = Promise.resolve();
  const mutate = action => {
    const operation = mutationQueue.then(action);
    mutationQueue = operation.catch(() => {});
    return operation;
  };
  async function idleSettings() {
    installation.assertIdle();
    if ((await runtime.snapshot()).status.busy || (await state.tasks()).some(task => ['queued', 'running'].includes(task.status))) {
      throw new ConflictError('任务正在执行，请等待结束后再修改设置。');
    }
  }
  async function credentialBody(body, profile) {
    const { useSavedSshPassword, ...payload } = body;
    if (useSavedSshPassword !== undefined && typeof useSavedSshPassword !== 'boolean') throw new HttpError(400, '保存密码的使用方式无效。');
    if (useSavedSshPassword) {
      if (body.sshPassword) throw new HttpError(400, '请使用输入密码或已保存密码中的一种。');
      // Accepted request IDs must remain recoverable even after the user forgets a password.
      if (!(await state.tasks()).some(task => task.requestId === body.requestId)) {
        if (profile?.domestic.ssh.identityFile) throw new HttpError(422, '密钥登录不能使用已保存的 SSH 密码。');
        const password = await sshCredentials.read(profile);
        if (!password) throw new HttpError(422, '当前服务器没有已保存的 SSH 密码，请重新输入。');
        payload.sshPassword = password;
      }
    }
    return payload;
  }
  const server = createServer((request, response) => {
    if (shuttingDown) { response.setHeader('Connection', 'close'); json(response, 503, { error: '本机控制台正在关闭。' }); return; }
    const finished = new Promise(resolve => { response.once('finish', resolve); response.once('close', resolve); });
    const operation = handle(request, response).finally(() => finished);
    requests.add(operation);
    operation.finally(() => requests.delete(operation)).catch(() => {});
  });
  async function handle(request, response) {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      if (request.headers.host !== new URL(origin).host) throw new HttpError(403, '仅允许本机控制台地址。');
      if (request.headers.origin && request.headers.origin !== origin) throw new HttpError(403, '拒绝其他网页访问本机安装接口。');
      const url = new URL(request.url, origin);
      if (url.pathname.startsWith('/api/') && request.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(request.headers['sec-fetch-site'])) throw new HttpError(403, '拒绝其他网页访问本机安装接口。');
      if (request.method === 'GET' && url.pathname === '/api/instance') {
        if (!instance) throw new HttpError(503, '控制台正在启动。');
        const challenge = url.searchParams.get('challenge');
        if (challenge !== null && !/^[a-f0-9]{64}$/.test(challenge)) throw new HttpError(400, '实例检查参数无效。');
        return json(response, 200, { instance, ...(challenge === null ? {} : { challenge,
          proof: createHmac('sha256', probeKey).update(challenge + '\n' + JSON.stringify(instance)).digest('hex') }) });
      }
      if (request.method === 'GET' && (assets.has(url.pathname) || designAssets.has(url.pathname) || servicesAssets.has(url.pathname))) {
        const design = designAssets.has(url.pathname);
        const services = servicesAssets.has(url.pathname);
        const [name, contentType] = (services ? servicesAssets : design ? designAssets : assets).get(url.pathname);
        const body = await readFile(join(services ? servicesDirectory : design ? designDirectory : uiDirectory, name));
        response.writeHead(200, { 'Content-Type': contentType }); response.end(body); return;
      }
      if (!authorized(request, token)) throw new HttpError(401, '请使用启动程序提供的控制台链接。');
      if (request.method === 'GET' && ['/api/diagnostics', '/api/diagnostics/export'].includes(url.pathname)) {
        if (url.search) throw new HttpError(400, '诊断接口不接受路径或命令参数。');
        const report = await diagnostics();
        if (url.pathname.endsWith('/export')) {
          response.setHeader('Content-Disposition', `attachment; filename="QP-Tunnel-diagnostics-${new Date().toISOString().replace(/[:.]/g, '-')}.json"`);
        }
        return json(response, 200, report);
      }
      if (request.method === 'GET' && url.pathname === '/api/state') {
        const saved = await state.profile();
        const runtimeState = await runtime.snapshot(saved);
        const installState = await installation.snapshot(saved, runtimeState);
        return json(response, 200, { ...saved, setup: await state.setup(), sshCredential: await sshCredentials.status(saved.profile), elevation: runtime.elevationStatus?.() ?? { available: false, elevated: false, requesting: false }, capabilities: { ...capabilities, installation: installState.capabilities.available, sshPassword: true, sshHostKey: true, siteOpenvpn: runtimeState.capabilities.siteOpenvpn }, runtime: runtimeState,
          installation: installState, tasks: (await state.tasks()).slice(0, 50), taskError: tasks.taskError || installation.taskError,
          platform: process.platform, architecture: process.arch, device: { name: hostname(), id: saved.profile?.internal.id ?? null }, demo: demoPublication.status(), instance });
      }
      if (request.method === 'GET' && url.pathname === '/api/demo') return json(response, 200, demoPublication.status());
      if (request.method === 'GET' && url.pathname === '/api/extensions') return json(response, 200, { extensions: extensionCatalog(), installationAvailable: false });
      if (request.method === 'GET' && url.pathname === '/api/runtime/client-profile') {
        return json(response, 200, await runtime.clientProfile());
      }
      if (request.method === 'GET' && ['/api/runtime/services', '/api/runtime/admin-account'].includes(url.pathname)) {
        if (url.search) throw new HttpError(400, '本机管理接口不接受路径或连接参数。');
        return json(response, 200, await (url.pathname.endsWith('/admin-account') ? runtime.adminAccount() : runtime.services()));
      }
      if (request.method === 'GET' && /^\/api\/runtime\/services\/tasks\/[A-Za-z0-9-]{8,80}$/.test(url.pathname)) {
        if (url.search) throw new HttpError(400, '任务接口不接受连接参数。');
        return json(response, 200, await runtime.serviceTask(url.pathname.split('/').at(-1)));
      }
      if (request.method === 'GET' && /^\/api\/tasks\/[0-9a-f-]{36}$/.test(url.pathname)) {
        const task = await state.task(url.pathname.split('/').at(-1));
        if (!task) throw new HttpError(404, '任务不存在。');
        return json(response, 200, task);
      }
      if (['POST', 'PUT'].includes(request.method)) {
        const body = await jsonBody(request);
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, '请求格式无效。');
        if (request.method === 'POST' && url.pathname === '/api/domain/check') {
          if (url.search || Object.keys(body).some(key => key !== 'profile')) throw new HttpError(400, 'DNS 检查参数无效。');
          // DNS inspection does not request a certificate or require accepting its terms.
          const automatic = body.profile?.access?.tls?.mode === 'letsencrypt';
          const input = automatic ? { ...body.profile, access: { ...body.profile.access, tls: { mode: 'private-ca' } } } : body.profile;
          const profile = checked(input); if (automatic) profile.access.tls = { mode: 'letsencrypt' };
          return json(response, 200, await checkDomain(profile));
        }
        if (request.method === 'POST' && ['/api/demo/start', '/api/demo/restart', '/api/demo/stop'].includes(url.pathname)) {
          const action = url.pathname.split('/').at(-1);
          if (url.search || Object.keys(body).some(key => key !== 'port') || action === 'stop' && Object.keys(body).length
              || action === 'restart' && !Object.hasOwn(body, 'port')) throw new HttpError(400, 'Demo 参数无效。');
          return json(response, 200, await mutate(async () => {
            await idleSettings();
            return demoPublication[action === 'start' ? 'startLocal' : action](body);
          }));
        }
        if (request.method === 'POST' && url.pathname === '/api/demo/publish') {
          if (url.search || Object.keys(body).some(key => !['expectedRevision', 'service'].includes(key))
              || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0 || !body.service || typeof body.service !== 'object' || Array.isArray(body.service)) throw new HttpError(400, 'Demo 发布参数无效。');
          return json(response, 200, await mutate(async () => { await idleSettings(); return demoPublication.publish(body); }));
        }
        if (request.method === 'POST' && url.pathname === '/api/runtime/pairing') {
          if (url.search) throw new HttpError(400, '配对接口不接受连接参数。');
          return await mutate(async () => {
            await idleSettings(); const pairing = await runtime.pairing(body);
            try { json(response, 200, pairing); } finally { if (pairing.password) pairing.password = ''; }
          });
        }
        if (request.method === 'PUT' && url.pathname === '/api/runtime/services') {
          if (url.search) throw new HttpError(400, '服务接口不接受连接参数。');
          return json(response, 202, await mutate(async () => { await idleSettings(); return runtime.saveServices(body); }));
        }
        if (request.method === 'POST' && url.pathname === '/api/runtime/admin-password') {
          try {
            if (url.search) throw new HttpError(400, '账号接口不接受连接参数。');
            return json(response, 200, await mutate(async () => { await idleSettings(); return runtime.resetAdminPassword(body); }));
          } finally { body.password = ''; }
        }
        if (request.method === 'POST' && url.pathname === '/api/runtime/admin-token') {
          if (url.search) throw new HttpError(400, '令牌接口不接受路径或连接参数。');
          // Finish inside the queue so its retained promise never retains the disclosed token.
          return await mutate(async () => {
            await idleSettings(); const disclosed = await runtime.adminToken(body);
            try { json(response, 200, disclosed); }
            finally { disclosed.token = ''; }
          });
        }
        if (request.method === 'POST' && url.pathname === '/api/runtime/gateway-upgrade') {
          let payload;
          try {
            if (url.search) throw new HttpError(400, '更新接口不接受路径或程序参数。');
            return json(response, 202, await mutate(async () => {
              installation.assertIdle(); payload = await credentialBody(body, (await state.profile()).profile);
              return runtime.upgradeGateway(payload);
            }));
          } finally { body.sshPassword = ''; if (payload) payload.sshPassword = ''; }
        }
        if (request.method === 'POST' && ['/api/ssh/host-key', '/api/ssh/trust'].includes(url.pathname)) {
          return json(response, 200, await mutate(() => { installation.assertIdle(); return url.pathname.endsWith('/trust') ? sshAccess.trust(body) : sshAccess.inspect(body); }));
        }
        if (request.method === 'POST' && url.pathname === '/api/elevation') {
          return json(response, 200, await mutate(async () => {
            await idleSettings();
            if (Object.keys(body).some(key => key !== 'expectedRevision') || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 1) throw new HttpError(400, '管理员授权请求无效。');
            if (!runtime.ensureElevated) throw new HttpError(503, '当前运行环境未提供管理员安装会话。');
            return runtime.ensureElevated(body);
          }));
        }
        if (request.method === 'POST' && url.pathname === '/api/ssh/credential') {
          try {
            return json(response, 200, await mutate(async () => {
              await idleSettings();
              if (Object.keys(body).some(key => !['expectedRevision', 'sshPassword', 'remember'].includes(key))
                || !Number.isSafeInteger(body.expectedRevision) || typeof body.remember !== 'boolean') throw new HttpError(400, '密码保存请求无效。');
              const saved = await state.profile();
              if (!saved.profile || saved.revision !== body.expectedRevision) throw new ConflictError('配置已变化，请重新核对后保存密码。');
              if (!body.remember) return sshCredentials.clear();
              if (saved.profile.domestic.ssh.identityFile) throw new HttpError(422, '密钥登录不保存 SSH 密码。');
              if (body.sshPassword) return sshCredentials.save(saved.profile, body.sshPassword);
              const status = await sshCredentials.status(saved.profile);
              if (!status.saved) throw new HttpError(422, '请输入要保存的 SSH 密码。');
              return status;
            }));
          } finally { body.sshPassword = ''; }
        }
        if (request.method === 'PUT' && url.pathname === '/api/profile') {
          if (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0) throw new HttpError(400, '配置版本无效。');
          return json(response, 200, await mutate(() => { installation.assertIdle(); return runtime.saveProfile(checked(body.profile), body.expectedRevision); }));
        }
        if (request.method === 'PUT' && url.pathname === '/api/setup' || request.method === 'POST' && url.pathname === '/api/setup/restart') {
          return json(response, 200, await mutate(async () => {
            installation.assertIdle();
            if ((await runtime.snapshot()).status.busy || (await state.tasks()).some(task => ['queued', 'running'].includes(task.status))) {
              throw new ConflictError('任务正在执行，请等待结束后再修改或重新开始向导。');
            }
            if (tasks.taskError || installation.taskError) throw new HttpError(503, tasks.taskError || installation.taskError);
            return state.saveSetup(body, { restart: url.pathname.endsWith('/restart') });
          }));
        }
        const runtimeAction = /^\/api\/runtime\/(prepare|start|stop|deploy-network|install-service)$/.exec(url.pathname);
        if (request.method === 'POST' && runtimeAction) {
          try { return json(response, 202, await mutate(() => { installation.assertIdle(); return runtime.submit(runtimeAction[1], body); })); }
          finally { for (const key of ['adminPassword', 'sshPassword']) if (Object.hasOwn(body, key)) body[key] = ''; }
        }
        if (request.method === 'POST' && url.pathname === '/api/install') {
          let payload;
          try { return json(response, 202, await mutate(async () => {
            payload = await credentialBody(body, (await state.profile()).profile);
            return installation.submit(payload);
          })); }
          finally { for (const key of ['adminPassword', 'sshPassword']) { if (Object.hasOwn(body, key)) body[key] = ''; if (payload) payload[key] = ''; } }
        }
        if (request.method === 'POST' && url.pathname === '/api/plan') {
          return json(response, 200, createPlan(checked(body.profile)));
        }
        if (request.method === 'POST' && url.pathname === '/api/preflight') {
          if (!['local', 'domestic'].includes(body.scope)) throw new HttpError(400, '检查目标无效。');
          if (typeof body.requestId !== 'string' || !/^[a-zA-Z0-9-]{8,80}$/.test(body.requestId)) throw new HttpError(400, '请求 ID 无效。');
          if(body.sshPassword!==undefined&&(body.scope!=='domestic'||typeof body.sshPassword!=='string'||!body.sshPassword.length||body.sshPassword.length>1024||body.sshPassword.includes('\0')))throw new HttpError(422,'SSH 密码格式无效。');
          const profile = checked(body.profile);
          const plan = createPlan(profile);
          let payload;
          try{return json(response, 202, await mutate(async () => {
            installation.assertIdle();
            if (body.useSavedSshPassword) {
              const saved = await state.profile();
              if (body.scope !== 'domestic' || !saved.profile || createPlan(saved.profile).profileDigest !== plan.profileDigest) throw new ConflictError('请保存当前公网服务器配置后再使用已保存密码。');
            }
            payload = await credentialBody(body, profile);
            return tasks.submit({ scope: body.scope, profile, profileDigest: plan.profileDigest, requestId: body.requestId,
              options:payload.sshPassword?{sshPassword:payload.sshPassword}:undefined });
          }));}
          finally{body.sshPassword='';if(payload)payload.sshPassword='';}
        }
      }
      throw new HttpError(404, '接口不存在。');
    } catch (error) {
      const status = error instanceof ConflictError ? 409 : (error.status ?? 500);
      json(response, status, { error: status === 500 ? '本机控制台处理失败，请保留状态文件并检查日志。' : error.message,
        ...(/^[A-Z][A-Z0-9_]{0,79}$/.test(error.code || '') ? { code: error.code } : {}),
        ...(error.errors ? { errors: error.errors } : {}) });
    }
  }
  server.requestTimeout = 15_000;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
  } catch (error) { await unlock(); throw error; }
  origin = `http://127.0.0.1:${server.address().port}`;
  try {
    instance = await instanceIdentity(stateDir, runtimeBundle, origin, developmentMode);
    await saveInstance(stateDir, { instance, probeKey });
  } catch (error) {
    await new Promise(resolve => { server.close(resolve); server.closeIdleConnections(); });
    await unlock(); throw error;
  }
  let closing;
  return { server, url: origin, token, state, tasks, runtime, installation, demo: demoPublication, instance,
    async close() {
      closing ??= (async () => {
        shuttingDown = true;
        // A disconnected HTTP client can leave a profile write or task submission running.
        await Promise.allSettled([...requests]);
        try { await demoPublication.close(); }
        catch (error) { shuttingDown = false; closing = null; throw error; }
        installation.beginClose(); runtime.beginClose();
        const closed = new Promise((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeIdleConnections(); });
        // Browsers may preconnect without sending HTTP. Drain accepted responses first,
        // then close these otherwise unbounded sockets before releasing the state lock.
        server.closeAllConnections();
        await closed;
        try { await installation.settled(); await tasks.settled(); await runtime.close(); }
        finally { try { await sshCredentials.close(); await state.settled(); await removeInstance(stateDir, instance.instanceId); } finally { await unlock(); } }
      })();
      return closing;
    }
  };
}
