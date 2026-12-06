import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createPlan } from './plan.mjs';
import { ConflictError, PersistentTasks } from './state.mjs';

const terminal = new Set(['completed', 'blocked', 'failed', 'interrupted']);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const failure = (status, message) => Object.assign(new Error(message), { status });
const draftReason = '当前向导配置尚未应用，不能沿用旧配置的安装结果。请先保存配置；已有部署请点击“重新查看配置”返回已保存配置。';
const definitions = [
  ['local', '检查本机环境'], ['domestic', '连接公网服务器'],
  ['prepare', '准备本机服务'], ['network', '部署访问链路'], ['service', '启动后台服务']
];

/** A durable coordinator with a separate queue from the operations it awaits. */
export class InstallController {
  #submission = Promise.resolve();
  #pending = 0;
  #active = false;
  #closing = false;
  constructor(state, preflight, runtime) {
    this.state = state; this.preflight = preflight; this.runtime = runtime;
    this.runner = new PersistentTasks(state);
  }
  get busy() { return this.#active || this.#pending > 0; }
  get taskError() { return this.runner.taskError; }
  assertIdle() {
    if (this.busy) throw new ConflictError('安装正在执行，请等待当前任务结束。');
    if (this.#closing) throw failure(503, '安装控制台正在关闭。');
  }
  async #draftMatches(profileDigest) {
    const { draft } = await this.state.setup();
    if (!draft) return true;
    // Checkpoints may contain incomplete input, and formatting alone is not a deployment change.
    try { return createPlan(draft).profileDigest === profileDigest; } catch { return false; }
  }
  async snapshot(saved, runtime) {
    saved ??= await this.state.profile(); runtime ??= await this.runtime.snapshot(saved);
    const profileDigest = saved.profile ? createPlan(saved.profile).profileDigest : null;
    const draftMatches = await this.#draftMatches(profileDigest);
    // Historical attempts remain in tasks, but cannot describe a different saved configuration.
    const task = draftMatches ? (await this.state.tasks()).find(item => item.kind === 'installation' && item.profileDigest === profileDigest) : null;
    const matches = Boolean(task && task.profileDigest === profileDigest);
    const available = Boolean(runtime.capabilities.available && runtime.network?.capabilities.available && runtime.service?.capabilities.available);
    const reason = !draftMatches ? draftReason : runtime.status.prepared && !runtime.status.profileMatches ? '已保存配置与已准备服务不一致，请查看安装与运行记录核对原配置。本版本不支持直接覆盖已有部署。'
      : !available ? runtime.service?.capabilities.reason || '请使用包含本机运行、网络和系统服务组件的完整安装包。' : runtime.capabilities.reason;
    const progress = task?.progress;
    const phase = task?.result?.phase === 'interrupted' ? 'interrupted' : task?.status || 'idle';
    return {
      capabilities: { available, start: available && !reason && !this.busy && !runtime.status.busy && !this.runner.taskError,
        reason: this.runner.taskError || reason || null },
      status: { busy: this.busy, phase, taskId: task?.taskId ?? null, profileDigest: task?.profileDigest ?? null,
        profileMatches: matches, stages: progress?.stages ?? [], error: progress?.error || task?.error || null,
        startedAt: task?.startedAt ?? task?.createdAt ?? null, updatedAt: task?.finishedAt ?? progress?.updatedAt ?? task?.startedAt ?? null,
        serviceReady: Boolean(matches && runtime.status.profileMatches && runtime.service?.status.ready), h2iReady: false }
    };
  }
  submit(body) {
    this.#pending++;
    const operation = this.#submission.then(() => this.#accept(body));
    this.#submission = operation.catch(() => {});
    return operation.finally(() => { this.#pending--; });
  }
  async #accept(body) {
    if (this.#closing) throw failure(503, '安装控制台正在关闭。');
    if (Object.keys(body).some(key => !['expectedRevision', 'requestId', 'adminAccount', 'adminPassword', 'sshPassword'].includes(key))) throw failure(400, '安装请求包含不支持的字段。');
    if (body.sshPassword !== undefined && (typeof body.sshPassword !== 'string' || body.sshPassword.length > 1024 || body.sshPassword.includes('\0'))) throw failure(422, 'SSH 密码格式无效。');
    if (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 1 || !/^[a-zA-Z0-9-]{8,80}$/.test(body.requestId || '')) throw failure(400, '配置版本或请求 ID 无效。');
    const saved = await this.state.profile();
    if (!saved.profile || saved.revision !== body.expectedRevision) throw new ConflictError('配置已变化，请重新核对后开始安装。');
    const profileDigest = createPlan(saved.profile).profileDigest;
    if (!await this.#draftMatches(profileDigest)) throw new ConflictError(draftReason);
    const adminAccount = body.adminAccount ?? 'admin';
    if (typeof adminAccount !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_.-]{2,63}$/.test(adminAccount)) throw failure(422, '管理员账号格式不正确。');
    const requestDigest = digest({ profileDigest, revision: saved.revision, adminAccount });
    const metadata = { kind: 'installation', scope: 'install', requestId: body.requestId, requestDigest, profileDigest };
    const existing = (await this.state.tasks()).find(task => task.requestId === body.requestId);
    if (existing) return this.runner.submit(metadata, async () => { throw new Error('Existing installation must not replay'); });
    if (this.#active) throw new ConflictError('另一项安装正在执行。');
    if ((await this.state.tasks()).some(task => task.kind !== 'installation' && ['queued', 'running'].includes(task.status))) throw new ConflictError('已有检查或服务操作正在执行，请等待完成。');
    const runtime = await this.runtime.snapshot(saved);
    if (runtime.status.busy) throw new ConflictError('本机服务正在执行其他操作，请等待完成。');
    const capability = await this.snapshot(saved, runtime);
    if (!capability.capabilities.available || runtime.capabilities.reason) throw failure(503, capability.capabilities.reason);
    if (runtime.status.prepared && !runtime.status.profileMatches) throw new ConflictError('已有服务使用不同配置，请先核对现有部署。');
    if (!runtime.status.prepared) {
      if (typeof body.adminPassword !== 'string' || body.adminPassword.length < 8 || body.adminPassword.length > 128) throw failure(422, '请设置 8–128 位管理员密码。');
    }
    const credentials = { adminAccount, adminPassword: body.adminPassword, sshPassword: body.sshPassword };
    this.#active = true;
    try {
      return await this.runner.submit(metadata, context => this.#execute(saved, metadata, credentials, context), {
        onSettled: () => { credentials.adminPassword = ''; credentials.sshPassword = ''; this.#active = false; }
      });
    } catch (error) { credentials.adminPassword = ''; credentials.sshPassword = ''; this.#active = false; throw error; }
  }
  async #execute(saved, metadata, credentials, { progress }) {
    const stages = definitions.map(([id, title]) => ({ id, title, status: 'pending' }));
    let current;
    const publish = async error => progress({ stages: structuredClone(stages), error: error || null, updatedAt: new Date().toISOString() });
    const ensureCurrent = async () => {
      if (this.#closing) throw failure(503, '安装已停止。重新打开后请核对任务记录，再点击重试。');
      const actual = await this.state.profile();
      if (actual.revision !== saved.revision || createPlan(actual.profile).profileDigest !== metadata.profileDigest) throw failure(409, '配置在安装期间发生变化，已停止后续步骤。');
    };
    const child = async (scope, submit) => {
      await ensureCurrent();
      const requestId = `install-${digest({ parent: metadata.requestId, scope }).slice(0, 48)}`;
      const task = await submit(requestId); current.taskId = task.taskId; await publish();
      let previous = '';
      for (;;) {
        await ensureCurrent();
        const latest = await this.state.task(task.taskId);
        if (!latest) throw failure(503, '任务记录无法读取，已停止安装。');
        const signature = JSON.stringify(latest.progress);
        if (signature !== previous) {
          previous = signature;
          if (latest.progress?.stages) current.details = latest.progress.stages;
          await publish();
        }
        if (terminal.has(latest.status)) {
          if (latest.result?.checks) current.checks = latest.result.checks;
          if (latest.status !== 'completed') {
            const runtime = await this.runtime.snapshot(saved);
            const checks = latest.result?.checks?.filter(check => check.status === 'blocked').map(check => check.message || check.id);
            throw failure(422, checks?.length ? checks.join('\n') : (latest.errorCode && latest.error) || runtime.status.error || latest.error || `${current.title}未完成，请检查后重试。`);
          }
          return latest;
        }
        await delay(150);
      }
    };
    const runRuntime = action => child(action, requestId => this.runtime.submit(action, {
      expectedRevision: saved.revision, requestId,
      ...(action === 'prepare' ? { adminAccount: credentials.adminAccount, adminPassword: credentials.adminPassword } : {}),
      ...(action === 'deploy-network' && credentials.sshPassword ? { sshPassword: credentials.sshPassword } : {})
    }));
    const runStage = async (index, execute) => {
      await ensureCurrent(); current = stages[index]; current.status = 'running'; await publish();
      await execute(); current.status = 'completed'; await publish();
    };
    try {
      let runtime = await this.runtime.snapshot(saved);
      const networkConfigured = runtime.status.profileMatches && runtime.network?.status.phase === 'completed';
      const resumingNetwork = runtime.status.prepared && runtime.status.profileMatches
        && ['failed', 'blocked', 'interrupted'].includes(runtime.network?.status.phase);
      await runStage(0, async () => {
        if (networkConfigured) { current.message = '已部署的服务继续沿用。'; return; }
        if (runtime.status.prepared && runtime.capabilities.stop) await runRuntime('stop');
        await child('local', requestId => this.preflight.submit({ scope: 'local', profile: saved.profile, profileDigest: metadata.profileDigest, requestId }));
      });
      await runStage(1, async () => {
        if (networkConfigured) { current.message = '已部署的公网入口继续沿用。'; return; }
        // Generic preflight treats every listener as foreign. After an interrupted network
        // attempt, the executor must check actual resource ownership before reusing it.
        if (resumingNetwork) { current.message = '将在部署阶段核对已有公网入口与端口归属。'; return; }
        await child('domestic', requestId => this.preflight.submit({ scope: 'domestic', profile: saved.profile, profileDigest: metadata.profileDigest, requestId,
          options: credentials.sshPassword ? { sshPassword: credentials.sshPassword } : undefined }));
      });
      await runStage(2, async () => {
        runtime = await this.runtime.snapshot(saved);
        if (runtime.status.prepared && runtime.status.profileMatches) { current.message = '本机服务已准备。'; return; }
        await runRuntime('prepare'); credentials.adminPassword = '';
      });
      await runStage(3, async () => {
        if (networkConfigured) { current.message = '访问链路已配置。'; return; }
        await runRuntime('deploy-network');
      });
      await runStage(4, async () => {
        runtime = await this.runtime.snapshot(saved);
        if (!runtime.service.status.ready) await runRuntime(runtime.service.status.installed ? 'start' : 'install-service');
        runtime = await this.runtime.snapshot(saved);
        if (!runtime.service.status.ready) throw failure(503, '后台服务尚未就绪，请检查服务状态后重试。');
      });
      return { status: 'passed', phase: 'completed', serviceReady: true, h2iReady: false };
    } catch (error) {
      const interrupted = this.#closing;
      const message = interrupted ? '安装已中断，已完成的操作会保留。请核对任务记录后重试。' : error.status ? error.message : '安装未完成，请查看当前步骤的检查结果。';
      if (current) { current.status = interrupted ? 'interrupted' : 'failed'; current.message = message; }
      await publish(message);
      return { status: 'blocked', phase: interrupted ? 'interrupted' : 'blocked', serviceReady: false, h2iReady: false };
    } finally { credentials.adminPassword = ''; credentials.sshPassword = ''; }
  }
  beginClose() { this.#closing = true; }
  async settled() { await this.#submission; await this.runner.settled(); }
}
