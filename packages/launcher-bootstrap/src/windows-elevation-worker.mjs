import { createConnection } from 'node:net';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BootstrapState, PersistentTasks, acquireStateLock } from './state.mjs';
import { RuntimeController } from './runtime-controller.mjs';
import { validateProfile } from './profile.mjs';
import { readElevationDescriptor } from './windows-elevation.mjs';
import { elevationError, proof, authentic, messages } from './elevation-channel.mjs';

const methods = new Set(['snapshot', 'diagnostics', 'inspectLocal', 'saveProfile', 'submit', 'clientProfile', 'adminAccount', 'adminToken', 'services', 'pairing', 'serviceTask', 'saveServices', 'resetAdminPassword', 'upgradeGateway', 'beginClose', 'close']);
export function bindElevationTasks(state, sessionId) {
  if (!/^[a-f0-9]{32}$/.test(sessionId)) throw elevationError('管理员任务会话无效。', 400);
  const write = state.writeTask.bind(state);
  // The tag is written with the accepted task itself, including if its IPC reply is lost.
  state.writeTask = task => write(task.kind === 'runtime' ? { ...task, elevationSessionId: sessionId } : task);
  return state;
}
export function validateRuntimeRequest(message) {
  if (message.type !== 'request' || !/^[0-9]{1,12}$/.test(message.id || '') || !methods.has(message.method)
    || !Array.isArray(message.args) || Object.keys(message).some(key => !['type', 'id', 'method', 'args'].includes(key))) throw elevationError('管理员请求格式无效。', 400);
  const count = ['saveProfile', 'submit'].includes(message.method) ? 2 : ['inspectLocal', 'adminToken', 'pairing', 'serviceTask', 'saveServices', 'resetAdminPassword', 'upgradeGateway'].includes(message.method) ? 1 : 0;
  if (message.args.length !== count) throw elevationError('管理员请求参数无效。', 400);
  if (message.method === 'pairing') {
    const input = message.args[0];
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['action', 'expectedRevision'].includes(key))
        || !['status', 'create', 'revoke', 'device-status', 'device-rotate', 'device-revoke'].includes(input.action) || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) throw elevationError('配对请求无效。', 400);
  }
  if (message.method === 'serviceTask' && (typeof message.args[0] !== 'string' || !/^[A-Za-z0-9-]{8,80}$/.test(message.args[0]))) throw elevationError('服务任务标识无效。', 400);
  if (message.method === 'adminToken') {
    const input = message.args[0];
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => key !== 'expectedRevision')
        || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) throw elevationError('管理令牌请求无效。', 400);
  }
  if (['saveServices', 'resetAdminPassword'].includes(message.method)) {
    const input = message.args[0], reset = message.method === 'resetAdminPassword';
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['expectedRevision', 'requestId', reset ? 'password' : 'services'].includes(key))
        || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < (reset ? 1 : 0)
        || typeof input.requestId !== 'string' || !/^[A-Za-z0-9-]{8,80}$/.test(input.requestId)
        || (reset ? typeof input.password !== 'string' || input.password.length < 8 || input.password.length > 128 || input.password !== input.password.trim() : !Array.isArray(input.services) || input.services.length > 32)) throw elevationError('本机管理请求无效。', 422);
  }
  if (message.method === 'upgradeGateway') {
    const input = message.args[0];
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['expectedRevision', 'requestId', 'sshPassword'].includes(key))
        || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1 || typeof input.requestId !== 'string' || !/^[A-Za-z0-9-]{8,80}$/.test(input.requestId)
        || input.sshPassword !== undefined && (typeof input.sshPassword !== 'string' || !input.sshPassword.length || input.sshPassword.length > 1024 || input.sshPassword.includes('\0'))) throw elevationError('网关更新请求无效。', 422);
  }
  if (message.method === 'inspectLocal') {
    const request = message.args[0];
    if (!request || typeof request !== 'object' || Array.isArray(request)
      || Object.keys(request).some(key => !['expectedRevision', 'profileDigest'].includes(key))
      || !Number.isSafeInteger(request.expectedRevision) || request.expectedRevision < 1
      || typeof request.profileDigest !== 'string' || !/^[a-f0-9]{64}$/.test(request.profileDigest)) throw elevationError('本机检查参数无效。', 400);
  }
  if (message.method === 'saveProfile') {
    const validated = validateProfile(message.args[0]);
    if (!validated.valid || !Number.isSafeInteger(message.args[1]) || message.args[1] < 0) throw elevationError('配置格式无效。', 422);
    message.args[0] = validated.profile;
  }
  if (message.method === 'submit' && (!['prepare', 'start', 'stop', 'deploy-network', 'install-service'].includes(message.args[0])
    || !message.args[1] || typeof message.args[1] !== 'object' || Array.isArray(message.args[1]))) throw elevationError('管理员操作无效。', 400);
  return message;
}

export async function startElevationWorker(descriptorFile, digest, { readDescriptor = readElevationDescriptor, runtimeFactory } = {}) {
  const descriptor = await readDescriptor(descriptorFile, digest);
  const socket = createConnection(descriptor.pipe);
  let runtime, runner, unlock, ready = false, disconnected = false, closing = false, idle, shutdownPromise;
  const operations = new Set();
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    closing = true; clearTimeout(idle);
    shutdownPromise = (async () => {
      // Losing the UI does not interrupt an accepted privileged operation.
      await Promise.allSettled([...operations]);
      try { await runner?.settled(); await runtime?.close(); }
      finally { if (unlock) { await unlock(); unlock = null; } socket.end(); }
    })();
    return shutdownPromise;
  };
  const finish = () => { void shutdown().catch(() => { process.exitCode = 1; socket.destroy(); }); };
  // Keep successful authorization for this app session. Only unauthenticated startup expires.
  const timeout = () => { clearTimeout(idle); if (!ready) idle = setTimeout(finish, 30000); };
  timeout();
  const send = messages(socket, message => {
    timeout();
    if (!ready) {
      if (message.type !== 'accepted' || !authentic(message.proof, proof(descriptor.secret, 'parent', descriptor.id))) { socket.destroy(); return; }
      // A second accepted frame is forbidden while initialization is in progress.
      ready = true;
      clearTimeout(idle);
      const initialize = (async () => {
        try {
          if (runtimeFactory) ({ runtime, runner } = await runtimeFactory(descriptor));
          else {
            unlock = await acquireStateLock(join(descriptor.stateDir, 'elevation-session'));
            const { verifyRuntimeBundle } = await import('../scripts/verify-runtime-bundle.mjs');
            const verified = await verifyRuntimeBundle(join(descriptor.packageRoot, 'runtime-bundle.json'), { expectedManifestDigest: descriptor.packageManifestDigest });
            const state = bindElevationTasks(new BootstrapState(descriptor.stateDir), descriptor.id), saved = await state.profile();
            if (!saved.profile || saved.revision !== descriptor.expectedRevision || !validateProfile(saved.profile).valid) throw elevationError('等待授权期间配置已变化，请重新开始安装。');
            // The regular backend retains its state lock and installation coordinator.
            // Never initialize this shared state: doing so would mark its running tasks interrupted.
            runner = new PersistentTasks(state);
            runtime = new RuntimeController(state, runner, verified.bundle, { developmentMode: descriptor.developmentMode });
            await runtime.initialize();
          }
          if (disconnected) return;
          send({ type: 'ready', elevated: true });
        } catch (error) {
          send({ type: 'startup-error', message: error.status ? error.message : '管理员安装组件核验失败，请使用完整运行包。' }); socket.end();
        } finally { descriptor.secret.fill(0); }
      })();
      operations.add(initialize); initialize.finally(() => operations.delete(initialize)).catch(finish); return;
    }
    const operation = (async () => {
      try {
        validateRuntimeRequest(message);
        if (!runtime || closing) throw elevationError('管理员会话正在启动或关闭。', 503);
        if (message.method === 'close') closing = true;
        const result = await runtime[message.method](...message.args);
        if (message.method === 'close') {
          await runner?.settled();
          if (unlock) { await unlock(); unlock = null; }
        }
        send({ id: message.id, result: result ?? null });
      } catch (error) {
        send({ id: message.id, status: error.status || (error.constructor?.name === 'ConflictError' ? 409 : 503),
          error: error.status || error.constructor?.name === 'ConflictError' ? error.message : '管理员操作未完成，请核对任务和受保护运行状态。',
          ...(/^[A-Z][A-Z0-9_]{0,79}$/.test(error.code || '') ? { code: error.code } : {}) });
      } finally {
        const body = message.args?.[1];
        if (body && typeof body === 'object') for (const key of ['adminPassword', 'sshPassword']) if (Object.hasOwn(body, key)) body[key] = '';
        if (message.method === 'resetAdminPassword' && message.args?.[0] && typeof message.args[0] === 'object') message.args[0].password = '';
        if (message.method === 'upgradeGateway' && message.args?.[0] && typeof message.args[0] === 'object') message.args[0].sshPassword = '';
        if (message.method === 'close') { clearTimeout(idle); socket.end(); }
      }
    })();
    operations.add(operation); operation.finally(() => operations.delete(operation)).catch(finish);
  }, () => { disconnected = true; clearTimeout(idle); finish(); });
  socket.once('connect', () => send({ type: 'hello', id: descriptor.id, proof: proof(descriptor.secret, 'worker', descriptor.id) }));
  return { socket, shutdown };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (process.platform !== 'win32' || args.length !== 4 || args[0] !== '--descriptor' || args[2] !== '--digest') process.exitCode = 1;
  else startElevationWorker(args[1], args[3]).catch(() => { process.exitCode = 1; });
}
