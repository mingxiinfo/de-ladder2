import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { readServiceJson, writeServiceJson } from '../../launcher-runtime/src/service-state.mjs';
import { normalizeServiceRequests } from '../../launcher-runtime/src/service-rules.mjs';

const failure = (code, message, status = 409) => Object.assign(new Error(message), { code, status });
const active = task => ['queued', 'running'].includes(task?.status);
const uncertain = task => ['SERVICE_REMOTE_UNCONFIRMED', 'GATEWAY_ROLLBACK_FAILED'].includes(task?.error?.code);
const port = value => Number.isInteger(value) && value > 0 && value <= 65535;
const own = (rules, id) => rules.find(rule => rule.id === id) ?? null;
const otherRules = (rules, id) => rules.filter(rule => rule.id !== id);
const copy = value => structuredClone(value);
const report = error => ({ code: /^(DEMO_|SERVICE_|GATEWAY_)/.test(error?.code ?? '') ? error.code : 'DEMO_PUBLICATION_FAILED',
  message: /^(DEMO_|SERVICE_|GATEWAY_)/.test(error?.code ?? '') ? error.message : 'Demo 映射尚未确认，请检查后台授权与服务状态后重试。' });
const matches = (actual, wanted) => wanted === null ? actual === null : Boolean(actual &&
  equal(actual, { ...wanted, internalPort: wanted.internalPort === null ? actual.internalPort : wanted.internalPort }) && port(actual.internalPort));
const replace = (rules, id, rule) => [...rules.filter(item => item.id !== id), ...(rule ? [rule] : [])].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function checkedRecord(record) {
  if (!record || record.schemaVersion !== 1 || record.kind !== 'qp-tunnel-demo-publication'
      || !/^demo-[0-9a-f-]{36}$/.test(record.serviceId) || !(record.deploymentId === null || typeof record.deploymentId === 'string')
      || !(record.port === null || port(record.port)) || typeof record.active !== 'boolean') throw failure('DEMO_RECORD_INVALID', 'Demo 发布记录损坏，已保留原文件；请检查记录后重试。');
  const checkRule = rule => {
    if (rule !== null && (!rule || rule.id !== record.serviceId || rule.protocol !== 'http' || rule.upstream?.host !== '127.0.0.1'
        || rule.upstream?.scheme !== 'http' || !port(rule.upstream?.port) || !['public', 'h2i'].includes(rule.access)
        || typeof rule.enabled !== 'boolean' || typeof rule.name !== 'string' || !port(rule.domesticPort)
        || !(rule.internalPort === null || port(rule.internalPort)))) throw failure('DEMO_RECORD_INVALID', 'Demo 规则记录无效，不能据此接管已有服务。');
  };
  checkRule(record.rule);
  if (record.pending !== null) {
    const pending = record.pending;
    if (!pending || !['publish', 'restart', 'stop'].includes(pending.kind) || typeof pending.compensating !== 'boolean'
        || !pending.request || !/^[0-9a-f-]{36}$/.test(pending.request.requestId)
        || !Number.isSafeInteger(pending.request.expectedRevision) || pending.request.expectedRevision < 0
        || !Array.isArray(pending.request.services) || pending.request.services.length > 32 || !Array.isArray(pending.baseline) || !Array.isArray(pending.requestBefore)
        || !(pending.candidatePort === null || port(pending.candidatePort))) throw failure('DEMO_RECORD_INVALID', 'Demo 未完成操作的恢复记录无效，未自动重放。');
    checkRule(pending.before); checkRule(pending.target);
    if (!equal(pending.request.services, replace(pending.baseline, record.serviceId, pending.target))
        || !equal(otherRules(pending.requestBefore, record.serviceId), otherRules(pending.baseline, record.serviceId))
        || pending.before && !equal(pending.before, record.rule)) throw failure('DEMO_RECORD_INVALID', 'Demo 恢复请求超出了原规则范围，未自动重放。');
  }
  return record;
}

/** Only the explicitly recorded rule is owned. A familiar display name never grants ownership. */
export async function createDemoPublication({ demo, runtime, directory, getProfile, dependencies = {} }) {
  const io = { read: readServiceJson, write: writeServiceJson, delay, timeoutMs: 90000, ...dependencies };
  const file = join(directory, 'demo-publication.json');
  let record = { schemaVersion: 1, kind: 'qp-tunnel-demo-publication', serviceId: `demo-${randomUUID()}`,
    deploymentId: null, port: null, active: false, rule: null, pending: null };
  let storageError = null;
  try { const loaded = await io.read(file, { optional: true }); if (loaded) record = checkedRecord(loaded); }
  catch { storageError = failure('DEMO_RECORD_INVALID', '无法读取 Demo 发布记录，已保留原文件；其他服务不会被覆盖。'); }
  let busy = false, closed = false, stage = null, latest = null, phase = record.pending ? 'unknown' : 'idle', error = storageError && report(storageError);
  const persist = async next => { await io.write(file, next); record = next; };
  const profile = async () => {
    const saved = await getProfile(), value = saved?.profile ?? saved;
    if (!value?.deploymentId) throw failure('DEMO_DEPLOYMENT_REQUIRED', '请先完成公网服务器部署，再发布 Demo。');
    if (record.deploymentId && record.deploymentId !== value.deploymentId) throw failure('DEMO_DEPLOYMENT_CHANGED', 'Demo 记录属于另一项部署，请先处理原部署的 Demo 映射。');
    return value;
  };
  const defaultRule = () => ({ ...(record.rule ?? { id: record.serviceId, name: 'QP Tunnel Demo', protocol: 'http', internalPort: null,
    domesticPort: demo.status().port ?? record.port ?? 8080, access: 'public', enabled: true }),
    upstream: { host: '127.0.0.1', port: demo.status().port ?? record.port ?? 8080, scheme: 'http' }, enabled: true });
  const status = () => {
    const applied = latest && own(latest.appliedServices, record.serviceId);
    let publicUrl = null;
    if (phase === 'published' && applied?.enabled && applied.access === 'public' && latest?.ports?.publicHost) {
      try { const url = new URL('https://example.invalid'); url.hostname = latest.ports.publicHost; url.port = String(applied.domesticPort); publicUrl = url.href; } catch { /* A missing address is not a confirmed public link. */ }
    }
    return { ...demo.status(), savedPort: record.port, publication: { state: phase, busy, serviceId: record.serviceId,
      service: defaultRule(), expectedRevision: latest?.revision ?? null, publicUrl, error: error && { ...error }, pending: Boolean(record.pending),
      pendingPort: record.pending?.candidatePort ?? null, applied: phase === 'published' && applied ? {
        revision: latest.appliedRevision, serviceId: applied.id, upstreamPort: applied.upstream.port,
        internalPort: applied.internalPort, domesticPort: applied.domesticPort, access: applied.access
      } : null } };
  };
  const run = async operation => {
    if (storageError) throw storageError;
    if (closed) throw failure('DEMO_CLOSED', 'Demo 控制器正在关闭。', 503);
    if (busy) throw failure('DEMO_BUSY', 'Demo 映射操作正在执行，请等待结束。');
    busy = true;
    try { await operation(); busy = false; return status(); }
    catch (cause) { error = report(cause); phase = record.pending ? 'unknown' : 'failed'; throw cause; }
    finally { busy = false; }
  };
  async function snapshot() {
    latest = null;
    const value = await runtime.services();
    if (!value || !Number.isSafeInteger(value.revision) || !Array.isArray(value.services) || !Array.isArray(value.appliedServices)) {
      throw failure('DEMO_SERVICES_UNAVAILABLE', '无法核对现有服务列表，未修改映射。');
    }
    if (value.readState?.source !== 'live' || value.capabilities?.readOnly === true) {
      throw failure('DEMO_AUTHORIZATION_REQUIRED', '需要系统授权并实时读取后台服务后才能发布 Demo，历史记录不能用于修改映射。');
    }
    latest = value; return value;
  }
  function editable(value, expectedRevision) {
    if (expectedRevision !== undefined && value.revision !== expectedRevision) throw failure('DEMO_REVISION_CONFLICT', '服务配置已变化，请刷新配置窗口后重新确认。');
    if (active(value.task) || uncertain(value.task)) throw failure('DEMO_SERVICES_BUSY', '服务映射有未完成或待确认的变更，请先处理后重试。');
    if (!equal(value.services, value.appliedServices)) throw failure('DEMO_SERVICES_UNAPPLIED', '存在尚未生效的服务配置，Demo 不会覆盖这些修改；请先处理服务列表。');
    for (const rules of [value.services, value.appliedServices]) {
      const rule = own(rules, record.serviceId);
      if (rule && (!record.rule || !equal(rule, record.rule))) throw failure('DEMO_RULE_CHANGED', 'Demo 规则已在其他位置修改，未覆盖该服务。请先核对服务列表。');
    }
  }
  async function ensureStage() {
    if (stage || !record.pending?.candidatePort) return;
    // Reopening is explicit after a process restart, never done by GET/status.
    if (!demo.status().running && record.port) await demo.start({ port: record.port });
    stage = await demo.stage({ port: record.pending.candidatePort });
  }
  async function finish(task, value) {
    const pending = record.pending, wanted = own(task.services ?? [], record.serviceId);
    if (!matches(wanted, pending.target) || !equal(own(value.appliedServices, record.serviceId), wanted)
        || !equal(own(value.services, record.serviceId), wanted)) throw failure('DEMO_RESULT_UNCONFIRMED', 'Demo 映射结果与当前服务列表不一致，旧端口和待确认端口均保留。');
    if (pending.compensating) {
      await persist({ ...record, pending: null });
      if (stage) { await stage.rollback(); stage = null; }
      phase = 'failed'; error = pending.originalError;
      throw failure(error?.code ?? 'DEMO_APPLY_FAILED', error?.message ?? 'Demo 映射未完成，旧端口已保留。');
    }
    await persist({ ...record, pending: null, ...(wanted ? { rule: wanted, port: wanted.upstream.port, active: wanted.enabled } : { active: false }) });
    if (pending.kind === 'stop') { await demo.stop(); phase = 'idle'; }
    else { if (stage) { await stage.commit(); stage = null; } phase = 'published'; }
    error = null;
  }
  async function executePending() {
    const p = await profile();
    normalizeServiceRequests(p, record.pending.request.services);
    let admitted = false;
    try {
      await submitPending(); admitted = true;
      const deadline = Date.now() + io.timeoutMs;
      for (;;) {
        const pending = record.pending, task = await runtime.serviceTask(pending.request.requestId);
        if (task.status === 'completed') { await finish(task, await snapshot()); return; }
        if (task.status === 'failed') {
          if (uncertain(task)) throw failure('DEMO_RESULT_UNCONFIRMED', '公网映射结果尚未确认，旧 Demo 与待确认端口均保留；请恢复连接后重试。');
          const value = await snapshot();
          if (active(value.task) || value.task?.id !== task.id || !equal(value.services, task.services)
              || !equal(own(value.appliedServices, record.serviceId), pending.before)) {
            throw failure('DEMO_RESULT_UNCONFIRMED', '服务列表已发生其他变更，Demo 未覆盖；请核对后重试。');
          }
          if (pending.compensating) {
            // A confirmed failed no-op still leaves both desired and applied at the original rule.
            if (equal(value.services, value.appliedServices)) { await finish({ services: value.appliedServices }, value); return; }
            throw failure('DEMO_RESTORE_PENDING', '旧 Demo 仍保留，但映射草稿尚未恢复，请核对服务列表。');
          }
          const originalError = { code: 'DEMO_APPLY_FAILED', message: `Demo 映射未生效，${demo.status().running ? '旧 Demo 已保留' : '本机 Demo 尚未启动，原映射未完成切换'}。${report(task.error).message}` };
          const request = { expectedRevision: value.revision, requestId: randomUUID(), services: replace(value.services, record.serviceId, pending.before) };
          await persist({ ...record, pending: { ...pending, request, requestBefore: copy(value.services), target: pending.before, compensating: true, originalError } });
          await submitPending();
          continue;
        }
        if (!active(task) || Date.now() >= deadline) throw failure('DEMO_RESULT_UNCONFIRMED', 'Demo 映射仍待确认，旧端口和新端口均保留；稍后重试可继续核对。');
        await io.delay(250);
      }
    } catch (cause) {
      if (!record.pending) throw cause;
      // These responses prove the initial PUT was rejected before creating a task.
      if (!admitted && !record.pending.compensating && cause.rejectedBeforeSubmission) {
        await persist({ ...record, pending: null });
        if (stage) { await stage.rollback(); stage = null; }
      }
      throw cause;
    }
  }
  async function submitPending() {
    const pending = record.pending, value = await snapshot();
    let task;
    try { task = await runtime.serviceTask(pending.request.requestId); }
    catch (cause) { if (cause.code !== 'SERVICE_TASK_NOT_FOUND' && cause.status !== 404) throw cause; }
    if (!task) {
      if (value.revision !== pending.request.expectedRevision || !equal(value.services, pending.requestBefore)
          || active(value.task) || uncertain(value.task)) {
        throw Object.assign(failure('DEMO_REVISION_CONFLICT', '服务配置已变化，未重放 Demo 的旧服务列表；请刷新后核对。'), { rejectedBeforeSubmission: true });
      }
      await ensureStage();
      try { await runtime.saveServices(pending.request); }
      catch (cause) {
        if (['SERVICE_REVISION_CONFLICT', 'SERVICE_BUSY', 'SERVICE_RULE_INVALID', 'SERVICE_REQUEST_INVALID'].includes(cause.code)) cause.rejectedBeforeSubmission = true;
        throw cause;
      }
      return;
    }
    if (task.status === 'completed' || task.status === 'failed' && !uncertain(task)) { await ensureStage(); return; }
    // Service-manager retries known IDs before checking revision. Never let that replay
    // restore an old full service list after another writer has made progress.
    if (value.task?.id !== task.id || value.revision !== task.revision || !equal(value.services, task.services)
        || !matches(own(task.services, record.serviceId), pending.target)
        || !equal(otherRules(task.services, record.serviceId), otherRules(pending.baseline, record.serviceId))
        || !equal(otherRules(value.appliedServices, record.serviceId), otherRules(pending.baseline, record.serviceId))) {
      throw failure('DEMO_RESULT_UNCONFIRMED', '服务列表已发生其他变更，未重放旧 Demo 请求；请先核对服务列表。');
    }
    await ensureStage();
    if (uncertain(task)) await runtime.saveServices(pending.request);
  }
  async function change(value, target, kind, p, nextStage = null) {
    const before = own(value.appliedServices, record.serviceId), request = { expectedRevision: value.revision, requestId: randomUUID(),
      services: replace(value.services, record.serviceId, target) };
    try {
      normalizeServiceRequests(p, request.services);
      await persist({ ...record, deploymentId: p.deploymentId, pending: { kind, request, before, target, baseline: copy(value.services), requestBefore: copy(value.services),
        candidatePort: nextStage?.status().port ?? null, compensating: false, originalError: null } });
    } catch (cause) { if (nextStage) await nextStage.rollback(); throw cause; }
    stage = nextStage; phase = kind === 'stop' ? 'stopping' : 'publishing'; error = null;
    await executePending();
  }
  async function recover() { if (record.pending) { await profile(); phase = 'publishing'; await executePending(); } }
  async function rememberLocal(value) { await persist({ ...record, port: value.port }); phase = 'local'; error = null; }

  return {
    status,
    startLocal(options = {}) { return run(async () => {
      await recover();
      const requested = options.port === undefined ? record.port ?? 0 : options.port;
      if (record.active && record.rule && requested !== 0 && requested !== record.rule.upstream.port) throw failure('DEMO_PORT_BOUND', '已有 Demo 映射使用其他端口，请用应用端口操作同步修改。');
      const value = await demo.start({ port: record.active && record.rule ? record.rule.upstream.port : requested });
      await rememberLocal(value);
      try {
        await profile(); const value = await snapshot(); editable(value);
        if (record.active && equal(own(value.appliedServices, record.serviceId), record.rule)) phase = 'published';
      } catch (cause) { error = report(cause); }
      return status();
    }); },
    publish({ expectedRevision, service } = {}) { return run(async () => {
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw failure('DEMO_REQUEST_INVALID', '请从当前服务配置窗口确认发布。', 400);
      await recover(); const p = await profile(), value = await snapshot(); editable(value, expectedRevision);
      const target = normalizeServiceRequests(p, [service])[0];
      if (target.id !== record.serviceId || target.protocol !== 'http' || target.upstream.host !== '127.0.0.1' || target.upstream.scheme !== 'http' || !target.enabled) {
        throw failure('DEMO_RULE_INVALID', '只能发布当前 Demo 的本机 HTTP 服务，不能替换其他服务。', 422);
      }
      if (record.active && equal(own(value.appliedServices, record.serviceId), target) && demo.status().port === target.upstream.port) {
        phase = 'published'; error = null; return status();
      }
      const next = await demo.stage({ port: target.upstream.port });
      await change(value, target, 'publish', p, next); return status();
    }); },
    restart(options = {}) { return run(async () => {
      await recover();
      if (!record.active) { const value = await demo.restart(options); await rememberLocal(value); return status(); }
      const p = await profile(), value = await snapshot(); editable(value);
      if (!own(value.appliedServices, record.serviceId)) throw failure('DEMO_RULE_MISSING', '原 Demo 映射已移除，请重新确认发布设置。');
      if (options.port === demo.status().port) { phase = 'published'; error = null; return status(); }
      const next = await demo.stage(options), target = { ...record.rule, upstream: { ...record.rule.upstream, port: next.status().port } };
      await change(value, target, 'restart', p, next); return status();
    }); },
    stop() { return run(async () => {
      await recover();
      if (record.active) {
        const p = await profile(), value = await snapshot(); editable(value);
        if (own(value.appliedServices, record.serviceId)) await change(value, null, 'stop', p);
        else { await persist({ ...record, active: false }); await demo.stop(); phase = 'idle'; error = null; }
      } else { await demo.stop(); phase = 'idle'; error = null; }
      return status();
    }); },
    async close() {
      if (busy) throw failure('DEMO_BUSY', 'Demo 映射操作正在执行，请等待结束后退出。');
      if (!demo.status().running && !stage) { closed = true; return; }
      await this.stop(); closed = true;
    }
  };
}
