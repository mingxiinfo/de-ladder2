import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BootstrapState, PersistentTasks } from '../src/state.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'qp-tunnel-task-events-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const state = new BootstrapState(directory); await state.initialize();
  return { state, runner: new PersistentTasks(state) };
}

test('installation timeline records transitions, survives restart and does not duplicate unchanged progress', async t => {
  const { state, runner } = await fixture(t);
  const task = await runner.submit({ kind: 'runtime', scope: 'deploy-network', requestId: 'event-history', profileDigest: 'fixture' }, async ({ progress }) => {
    const stages = [{ id: 'domestic', title: '公网入口', status: 'running' }];
    await progress({ stages }); await progress({ stages });
    await progress({ stages: [{ ...stages[0], status: 'failed', message: '服务启动失败', errorCode: 'DOMESTIC_START_FAILED' }] });
    throw Object.assign(new Error('公网入口启动失败'), { code: 'TASK_PUBLIC', diagnosticCode: 'SITE_NETWORK_PUBLIC',
      diagnostics: { code: 'WG_APPARMOR_CONFIG_DENIED', message: '配置文件被路径策略拒绝', password: 'not-persisted', checks: [{ code: 'WG_CONFIG', status: 'failed', message: '检查失败' }] } });
  });
  await runner.settled();
  const record = await state.task(task.taskId);
  assert.equal(record.status, 'failed'); assert.equal(record.error, '公网入口启动失败');
  assert.deepEqual(record.events.map(event => event.code), ['TASK_QUEUED', 'TASK_RUNNING', 'STAGE_RUNNING', 'DOMESTIC_START_FAILED', 'SITE_NETWORK_PUBLIC']);
  assert(record.events.every(event => Number.isFinite(Date.parse(event.at))));
  assert.equal(record.diagnostics.code, 'WG_APPARMOR_CONFIG_DENIED');
  assert(!JSON.stringify(record).includes('not-persisted'));
  const reopened = new BootstrapState(state.directory); await reopened.initialize();
  assert.deepEqual((await reopened.task(task.taskId)).events, record.events);
});

test('arbitrary process errors never enter persisted task diagnostics or events', async t => {
  const { state, runner } = await fixture(t);
  const task = await runner.submit({ kind: 'runtime', scope: 'prepare', requestId: 'unsafe-exception', profileDigest: 'fixture' }, async () => {
    throw Object.assign(new Error('sensitive raw process output'), { diagnostics: { message: 'sensitive raw process output' } });
  });
  await runner.settled();
  const record = await state.task(task.taskId);
  assert.equal(record.errorCode, 'TASK_EXECUTION_FAILED');
  assert.equal(record.diagnostics, undefined);
  assert(!JSON.stringify(record).includes('sensitive raw process output'));
});

test('task history is bounded and excludes request fields from its event projection', async t => {
  const { state, runner } = await fixture(t);
  const task = await runner.submit({ kind: 'runtime', scope: 'prepare', requestId: 'bounded-history', profileDigest: 'fixture', sshPassword: 'request-secret' }, async ({ progress }) => {
    for (let index = 0; index < 110; index++) await progress({ stages: [{ id: 'copy', title: '复制文件', status: 'running', message: `文件 ${index}` }], sshPassword: undefined });
    return { status: 'passed' };
  });
  await runner.settled();
  const record = await state.task(task.taskId);
  assert.equal(record.events.length, 100); assert.equal(record.eventsTruncated, true);
  assert.equal(record.events.at(-1).code, 'TASK_COMPLETED');
  assert(!JSON.stringify(record).includes('request-secret'));
});
