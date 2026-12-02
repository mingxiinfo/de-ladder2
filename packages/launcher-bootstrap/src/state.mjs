import { mkdir, readFile, readdir, rename, writeFile, unlink, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { setupSnapshot, validateSetupRequest } from './setup-state.mjs';
import { withTaskEvents } from './task-events.mjs';
import { redactDiagnosticText, sanitizeDiagnosticDetails } from './diagnostic-redaction.mjs';

export async function acquireStateLock(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') {
    // A kernel-owned pipe disappears on process exit. Never race to delete a stale PID file.
    const name = createHash('sha256').update((await realpath(directory)).toLowerCase()).digest('hex');
    const guard = createServer(socket => socket.destroy());
    try {
      await new Promise((resolve, reject) => {
        guard.once('error', reject);
        guard.listen(`\\\\.\\pipe\\qpjoy-launcher-bootstrap-${name}`, resolve);
      });
    } catch (error) { throw Object.assign(new Error('该数据目录已有引导服务运行，或无法取得系统锁；请使用已有控制台。'), { code: error.code === 'EADDRINUSE' ? 'BOOTSTRAP_LOCKED' : 'BOOTSTRAP_LOCK_UNAVAILABLE' }); }
    return () => new Promise((resolve, reject) => guard.close(error => error ? reject(error) : resolve()));
  }
  const file = join(directory, 'bootstrap.lock');
  const owner = { pid: process.pid, nonce: randomUUID() };
  try {
    await writeFile(file, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    // Fail closed on POSIX until its service adapter supplies a native process lock.
    throw Object.assign(new Error('该数据目录已有引导服务锁；异常退出后请先核对进程，再人工移除 bootstrap.lock。'), { code: 'BOOTSTRAP_LOCKED' });
  }
  return async () => {
    const current = await readJson(file, null);
    if (current?.nonce === owner.nonce) await unlink(file);
  };
}

export class ConflictError extends Error {}

export class TaskStorageError extends Error {
  constructor() {
    super('任务状态无法保存，已停止接受新任务。请保留状态目录，检查磁盘和权限后重启本机引导服务。');
    this.status = 503;
  }
}

async function readJson(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error(`无法读取本机状态文件 ${path}，请保留文件并检查备份。`, { cause: error });
  }
}

async function atomicJson(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    for (let attempt = 0; ; attempt++) {
      try { await rename(temporary, path); break; }
      catch (error) {
        if (process.platform !== 'win32' || !['EBUSY', 'EPERM', 'EACCES'].includes(error.code) || attempt >= 3) throw error;
        // Retry only this local commit when a short-lived Windows reader holds the file.
        await delay(10 * (attempt + 1));
      }
    }
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

export class BootstrapState {
  #queue = Promise.resolve();
  constructor(directory) { this.directory = directory; }
  #serialize(action) {
    const operation = this.#queue.then(action);
    this.#queue = operation.catch(() => {});
    return operation;
  }
  async initialize() {
    await mkdir(join(this.directory, 'tasks'), { recursive: true, mode: 0o700 });
    await this.setup();
    // A restarted bootstrap cannot assume a persisted task completed before it stopped.
    for (const task of await this.tasks()) {
      if (task.status === 'queued' || task.status === 'running') {
        await this.writeTask({ ...task, status: 'interrupted', finishedAt: new Date().toISOString(),
          error: '本机引导进程已重启；上次任务结果未知，请核对状态后重新发起。' });
      }
    }
  }
  profile() { return this.#serialize(() => readJson(join(this.directory, 'profile.json'), { revision: 0, profile: null })); }
  saveProfile(profile, expectedRevision) {
    return this.#serialize(async () => {
      const current = await readJson(join(this.directory, 'profile.json'), { revision: 0, profile: null });
      if (current.revision !== expectedRevision) throw new ConflictError('配置已被其他窗口修改，请重新加载后再保存。');
      if (isDeepStrictEqual(current.profile, profile)) return current;
      const result = { revision: current.revision + 1, updatedAt: new Date().toISOString(), profile };
      await atomicJson(join(this.directory, 'profile.json'), result);
      return result;
    });
  }
  setup() {
    return this.#serialize(async () => setupSnapshot(await readJson(join(this.directory, 'setup.json'), null),
      await readJson(join(this.directory, 'profile.json'), { revision: 0, profile: null })));
  }
  saveSetup(body, { restart = false } = {}) {
    validateSetupRequest(body, restart);
    return this.#serialize(async () => {
      const saved = await readJson(join(this.directory, 'profile.json'), { revision: 0, profile: null });
      const current = setupSnapshot(await readJson(join(this.directory, 'setup.json'), null), saved);
      if (saved.revision !== body.expectedProfileRevision || current.revision !== body.expectedRevision) {
        throw new ConflictError('向导或配置已被其他窗口修改，请重新加载后继续。');
      }
      const values = restart ? { step: 0, view: 'setup', auth: current.auth, adminAccount: current.adminAccount,
        draft: saved.profile ? null : current.draft }
        : { step: body.step, view: body.view, auth: body.auth, adminAccount: body.adminAccount, draft: body.draft };
      const result = { revision: current.revision + 1, profileRevision: saved.revision, ...values,
        rememberSshPassword: restart ? current.rememberSshPassword : body.rememberSshPassword ?? current.rememberSshPassword,
        updatedAt: new Date().toISOString() };
      await atomicJson(join(this.directory, 'setup.json'), result);
      return result;
    });
  }
  async settled() { await this.#queue; }
  runtimeReference() { return this.#serialize(() => readJson(join(this.directory, 'runtime-reference.json'), null)); }
  saveRuntimeReference(reference) { return this.#serialize(() => atomicJson(join(this.directory, 'runtime-reference.json'), reference)); }
  async writeTask(task) {
    if (!/^[0-9a-f-]{36}$/.test(task.taskId)) throw new Error('任务 ID 无效');
    await this.#serialize(async () => {
      const file = join(this.directory, 'tasks', `${task.taskId}.json`);
      await atomicJson(file, withTaskEvents(await readJson(file, null), task));
    });
  }
  async task(id) {
    if (!/^[0-9a-f-]{36}$/.test(id)) return null;
    return this.#serialize(() => readJson(join(this.directory, 'tasks', `${id}.json`), null));
  }
  async tasks() {
    return this.#serialize(async () => {
      const names = await readdir(join(this.directory, 'tasks'));
      const result = await Promise.all(names.filter(name => /^[0-9a-f-]{36}\.json$/.test(name))
        .map(name => readJson(join(this.directory, 'tasks', name), null)));
      return result.filter(Boolean).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    });
  }
}

export class PersistentTasks {
  #submission = Promise.resolve();
  #execution = Promise.resolve();
  #storageError = null;
  constructor(state) { this.state = state; }
  get taskError() { return this.#storageError?.message ?? null; }
  #storageFailed() { return this.#storageError ??= new TaskStorageError(); }
  submit({ kind, scope, profileDigest, requestId, requestDigest }, execute, { onSettled = () => {} } = {}) {
    const operation = this.#submission.then(async () => {
      if (this.#storageError) throw this.#storageError;
      const existing = (await this.state.tasks()).find(task => task.requestId === requestId);
      if (existing) {
        if (existing.profileDigest !== profileDigest || existing.scope !== scope || (existing.kind ?? 'preflight') !== kind || existing.requestDigest !== requestDigest) {
          throw new ConflictError('同一请求 ID 不能用于不同的检查或配置。');
        }
        return existing;
      }
      const task = { taskId: randomUUID(), requestId, kind, scope, profileDigest, ...(requestDigest ? { requestDigest } : {}),
        status: 'queued', createdAt: new Date().toISOString() };
      try { await this.state.writeTask(task); }
      catch { throw this.#storageFailed(); }
      const execution = this.#execution.then(async () => {
        const running = { ...task, status: 'running', startedAt: new Date().toISOString() };
        try {
          if (this.#storageError) return;
          await this.state.writeTask(running);
          const result = await execute({ progress: async value => {
            // Callers supply only explicit public progress, never subprocess output or protected materials.
            running.progress = value;
            await this.state.writeTask(running);
          } });
          await this.state.writeTask({ ...running, status: result.status === 'blocked' ? 'blocked' : 'completed',
            result, finishedAt: new Date().toISOString() });
        } catch (error) {
          // Do not persist process stderr or arbitrary exceptions that can include credentials.
          try {
            const publicFailure = error?.code === 'TASK_PUBLIC';
            const diagnostics = publicFailure ? sanitizeDiagnosticDetails(error.diagnostics) : null;
            await this.state.writeTask({ ...running, status: 'failed',
              error: publicFailure ? redactDiagnosticText(error.message, 2048) : '任务执行或状态保存失败，请核对本机状态、工具与受保护日志后重试。',
              errorCode: publicFailure ? redactDiagnosticText(error.diagnosticCode || 'RUNTIME_OPERATION_FAILED', 128) : 'TASK_EXECUTION_FAILED',
              ...(diagnostics ? { diagnostics } : {}), finishedAt: new Date().toISOString() });
          } catch { this.#storageFailed(); }
        } finally { await onSettled(); }
      });
      this.#execution = execution.catch(() => {});
      return task;
    });
    this.#submission = operation.catch(() => {});
    return operation;
  }
  async settled() { await this.#submission; await this.#execution; }
}

export class PreflightTasks {
  constructor(state, inspectors, runner = new PersistentTasks(state)) { this.runner = runner; this.inspectors = inspectors; }
  get taskError() { return this.runner.taskError; }
  submit({ scope, profile, profileDigest, requestId, options }) {
    const invocationOptions=options?{...options}:undefined;
    const clear=()=>{if(invocationOptions)invocationOptions.sshPassword='';};
    return this.runner.submit({ kind: 'preflight', scope, profileDigest, requestId }, async()=>{
      try{return await this.inspectors[scope](profile,invocationOptions);}finally{clear();}
    },{onSettled:clear}).catch(error=>{clear();throw error;});
  }
  settled() { return this.runner.settled(); }
}
