import { redactDiagnosticText } from './diagnostic-redaction.mjs';

const names = { queued: '等待执行', running: '开始执行', completed: '已完成', blocked: '需要处理', failed: '执行失败', interrupted: '已中断' };
const level = status => ['failed', 'blocked'].includes(status) ? 'error' : status === 'interrupted' ? 'warning' : 'info';
const bounded = (value, limit = 768) => typeof value === 'string' ? redactDiagnosticText(value, limit) : '';

/** Store a bounded public timeline with the task's atomic update, never request bodies. */
export function withTaskEvents(previous, task) {
  const events = Array.isArray(previous?.events) ? previous.events.slice(-100) : [];
  const at = new Date().toISOString();
  const add = (stage, status, message, code) => events.push({ at, stage: bounded(stage, 96), level: level(status),
    code: bounded(code, 96), message: bounded(message) });
  if (previous?.status !== task.status) {
    add(task.scope || task.kind || 'task', task.status, task.error || names[task.status] || '状态已更新', task.errorCode || `TASK_${String(task.status).toUpperCase()}`);
  }
  const oldStages = new Map((Array.isArray(previous?.progress?.stages) ? previous.progress.stages : [])
    .filter(stage => stage && typeof stage === 'object').map(stage => [stage.id, stage]));
  for (const stage of Array.isArray(task.progress?.stages) ? task.progress.stages.slice(0, 40) : []) {
    if (!stage || typeof stage !== 'object') continue;
    if (stage.status === 'pending') continue;
    const old = oldStages.get(stage.id);
    if (old?.status !== stage.status || old?.message !== stage.message || old?.title !== stage.title) {
      add(stage.id, stage.status, [stage.title, names[stage.status], stage.message].filter(value => typeof value === 'string' && value).join(' · '), stage.errorCode || `STAGE_${String(stage.status).toUpperCase()}`);
    }
  }
  return { ...task, events: events.slice(-100), eventsTruncated: Boolean(previous?.eventsTruncated || events.length > 100) };
}
