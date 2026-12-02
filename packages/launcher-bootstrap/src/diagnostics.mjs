import { lstat, realpath, open, opendir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, resolve, isAbsolute, parse } from 'node:path';
import { createHash } from 'node:crypto';
import { redactDiagnosticText } from './diagnostic-redaction.mjs';
export { redactDiagnosticText, sanitizeDiagnosticDetails } from './diagnostic-redaction.mjs';

export const DIAGNOSTIC_LIMITS = Object.freeze({ logBytes: 65536, totalLogBytes: 524288, logFiles: 9,
  jsonBytes: 262144, tasks: 50, scannedTasks: 500, timelineEntries: 300, reportBytes: 1572864 });
const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const unsafe = () => Object.assign(new Error('unsafe-path'), { code: 'UNSAFE_PATH' });

function localPath(value) {
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0') || /^[/\\]{2}/.test(value)) throw unsafe();
  const path = resolve(value);
  if (process.platform === 'win32' && /:/.test(path.slice(parse(path).root.length))) throw unsafe();
  return path;
}
async function regularPath(value, file = false) {
  const path = localPath(value), info = await lstat(path);
  // realpath resolves every ancestor, including Windows directory junctions.
  if (info.isSymbolicLink() || (file ? !info.isFile() || info.nlink !== 1 : !info.isDirectory())
    || !same(await realpath(path), path)) throw unsafe();
}
function failure(error) {
  return { status: 'unavailable', reason: ({ ENOENT: '文件尚未生成。', EACCES: '当前进程无权读取；未申请管理员权限。',
    EPERM: '当前进程无权读取；未申请管理员权限。', UNSAFE_PATH: '路径包含链接或不是普通本机文件，已跳过。',
    TOO_LARGE: '文件超过诊断读取上限，已跳过。', INVALID_JSON: '状态文件格式无效。' })[error?.code] ?? '无法读取本机记录。' };
}
async function readBounded(file, limit, tail = false) {
  let handle;
  try {
    await regularPath(file, true);
    const before = await lstat(file);
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.dev !== before.dev || info.ino !== before.ino) throw unsafe();
    await regularPath(file, true);
    const after = await lstat(file);
    if (after.dev !== info.dev || after.ino !== info.ino) throw unsafe();
    if (!tail && info.size > limit) throw Object.assign(new Error(), { code: 'TOO_LARGE' });
    const size = Math.min(info.size, limit), bytes = Buffer.alloc(size), start = tail ? Math.max(0, info.size - limit) : 0;
    let offset = 0;
    while (offset < size) {
      const result = await handle.read(bytes, offset, size - offset, start + offset);
      if (!result.bytesRead) break;
      offset += result.bytesRead;
    }
    let text = bytes.subarray(0, offset).toString('utf8');
    // Never export a partial first line: it could start halfway through a secret.
    if (start) text = text.includes('\n') ? text.slice(text.indexOf('\n') + 1) : '';
    return { status: 'available', bytes: offset, truncated: start > 0, text };
  } catch (error) { return failure(error); }
  finally { await handle?.close().catch(() => {}); }
}
async function readJson(file) {
  const result = await readBounded(file, DIAGNOSTIC_LIMITS.jsonBytes);
  if (result.status !== 'available') return result;
  try { return { status: 'available', value: JSON.parse(result.text) }; }
  catch { return failure({ code: 'INVALID_JSON' }); }
}
const text = (value, length = 512) => typeof value === 'string' ? redactDiagnosticText(value, length) : undefined;
const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const pick = (value, fields) => Object.fromEntries(fields.flatMap(key => {
  const item = value?.[key];
  return typeof item === 'string' ? [[key, text(item)]] : typeof item === 'boolean' || typeof item === 'number' && Number.isFinite(item) ? [[key, item]] : [];
}));
const level = status => /failed|error|blocked/i.test(status ?? '') ? 'error' : /unknown|interrupted|warning/i.test(status ?? '') ? 'warning' : 'info';

function addEntry(report, item) {
  if (report.timeline.length >= DIAGNOSTIC_LIMITS.timelineEntries) { report.truncation.timeline = true; return; }
  report.timeline.push({ at: date(item.at), source: text(item.source, 80) || 'installation', stage: text(item.stage, 120) || '',
    level: ['info', 'warning', 'error'].includes(item.level) ? item.level : level(item.status), code: text(item.code, 120) || '', message: text(item.message) || '' });
}
function diagnosticsEntries(report, diagnostics, defaults) {
  const entries = Array.isArray(diagnostics) ? diagnostics : diagnostics && typeof diagnostics === 'object' ? [diagnostics, ...(Array.isArray(diagnostics.checks) ? diagnostics.checks.slice(0, 32) : [])] : [];
  for (const item of entries.slice(0, 40)) if (item && (item.message || item.code)) addEntry(report, { ...defaults, ...pick(item, ['at', 'stage', 'level', 'status', 'code', 'message']) });
}
function taskEntries(report, task) {
  const defaults = { at: task.finishedAt || task.progress?.updatedAt || task.startedAt || task.createdAt,
    source: task.kind || 'installation', stage: task.scope || '', status: task.status };
  if (Array.isArray(task.events) && task.events.length) {
    if (task.events.length > 200) report.truncation.timeline = true;
    for (const event of task.events.slice(-200)) if (event && typeof event === 'object') addEntry(report, { ...defaults, ...pick(event, ['at', 'stage', 'level', 'code', 'message']) });
    for (const value of [task.diagnostics, task.progress?.diagnostics, task.result?.diagnostics]) diagnosticsEntries(report, value, defaults);
    return;
  }
  addEntry(report, { ...defaults, code: task.errorCode || task.status, message: task.error || `${task.scope || task.kind || '任务'}: ${task.status || 'unknown'}` });
  const walk = (stages, parent = '', depth = 0) => {
    for (const stage of (Array.isArray(stages) ? stages.slice(0, 16) : [])) {
      if (!stage || typeof stage !== 'object') continue;
      const label = [parent, stage.title || stage.id].filter(Boolean).join(' / ');
      addEntry(report, { ...defaults, at: stage.finishedAt || stage.updatedAt || stage.startedAt || defaults.at, stage: label,
        status: stage.status, code: stage.code || stage.id, message: stage.message || stage.error || stage.status || 'unknown' });
      for (const check of (Array.isArray(stage.checks) ? stage.checks.slice(0, 24) : [])) if (check && typeof check === 'object') addEntry(report, { ...defaults, stage: label,
        status: check.status, code: check.code || check.id, message: check.message });
      if (depth < 1) walk(stage.details, label, depth + 1);
      diagnosticsEntries(report, stage.diagnostics, { ...defaults, stage: label });
    }
  };
  walk(task.progress?.stages);
  for (const check of (Array.isArray(task.result?.checks) ? task.result.checks.slice(0, 32) : [])) if (check && typeof check === 'object') addEntry(report, { ...defaults, status: check.status, code: check.code || check.id, message: check.message });
  for (const value of [task.diagnostics, task.progress?.diagnostics, task.result?.diagnostics]) diagnosticsEntries(report, value, defaults);
}
async function collectTasks(directory, report) {
  let names = [], scanned = 0;
  try {
    const tasksDir = join(directory, 'tasks'); await regularPath(tasksDir);
    for await (const entry of await opendir(tasksDir)) {
      if (++scanned > DIAGNOSTIC_LIMITS.scannedTasks) { report.truncation.tasks = true; break; }
      if (!/^[a-f0-9-]{36}\.json$/.test(entry.name)) continue;
      const file = join(tasksDir, entry.name);
      const info = await lstat(file).catch(() => null);
      names.push({ file, mtime: info?.mtimeMs ?? 0 });
    }
    names.sort((a, b) => b.mtime - a.mtime);
    if (names.length > DIAGNOSTIC_LIMITS.tasks) report.truncation.tasks = true;
    for (const item of names.slice(0, DIAGNOSTIC_LIMITS.tasks)) {
      const result = await readJson(item.file);
      if (result.status === 'available' && result.value && typeof result.value === 'object') taskEntries(report, result.value);
      else { report.warnings.push(`任务记录：${result.reason || '内容无效。'}`); if (result.reason?.includes('上限')) report.truncation.tasks = true; }
    }
  } catch (error) { report.warnings.push(`任务记录：${failure(error).reason}`); }
}

/** Read-only local collection. Caller supplies its own state/instance, never HTTP paths. */
export async function collectDiagnostics({ state, instance, runtimeSnapshot, installationSnapshot } = {}) {
  const report = { schemaVersion: 1, product: 'QP Tunnel', generatedAt: new Date().toISOString(),
    summary: { platform: process.platform, architecture: process.arch, nodeVersion: process.versions.node,
      instance: pick(instance, ['instanceId', 'version', 'kind', 'developmentMode', 'packageId', 'pid', 'startedAt']) },
    timeline: [], runtime: { snapshot: { status: pick(runtimeSnapshot?.status, ['phase', 'prepared', 'busy', 'profileMatches', 'systemServiceInstalled', 'error']),
      service: pick(runtimeSnapshot?.service?.status, ['installed', 'ready', 'state', 'runsWithoutGui']),
      network: pick(runtimeSnapshot?.network?.status?.health, ['status', 'checkedAt', 'message']) } }, logs: [], warnings: [],
    limits: { ...DIAGNOSTIC_LIMITS }, truncation: { tasks: false, timeline: false, logs: false, report: false },
    privacy: { uploaded: false, credentialsExcluded: true, note: '仅本机收集；不包含配置文件、环境变量、密码库、私钥和客户端连接资料。分享前请检查业务信息。' } };
  report.summary.installation = pick(installationSnapshot?.status, ['phase', 'busy', 'profileMatches', 'error']);
  let directory;
  try { directory = localPath(state?.directory); await regularPath(directory); }
  catch (error) { report.warnings.push(`本机状态目录：${failure(error).reason}`); return report; }
  await collectTasks(directory, report);
  const saved = await readJson(join(directory, 'profile.json')), reference = await readJson(join(directory, 'runtime-reference.json'));
  const profile = saved.value?.profile, ref = reference.value;
  report.summary.deployment = { ...pick(profile, ['deploymentId']), internal: pick(profile?.internal, ['os', 'runtime']),
    domestic: pick(profile?.domestic?.ssh, ['host', 'port', 'user']), protocol: text(profile?.network?.site?.driver, 20) };
  let dataDir;
  try {
    if (saved.status !== 'available' || reference.status !== 'available') throw Object.assign(new Error(), { code: 'ENOENT' });
    dataDir = localPath(profile?.internal?.dataDir);
    if (ref?.schemaVersion !== 1 || !/^[a-z][a-z0-9-]{0,62}$/.test(ref.deploymentId ?? '') || ref.deploymentId !== profile.deploymentId
      || typeof ref.configFile !== 'string' || !same(localPath(ref.configFile), join(dataDir, 'runtime.json'))) throw unsafe();
    await regularPath(dataDir);
    const owner = await readJson(join(dataDir, 'runtime-owner.json'));
    if (owner.status !== 'available') { report.runtime.availability = owner; dataDir = null; }
    else if (owner.value?.schemaVersion !== 1 || owner.value.deploymentId !== ref.deploymentId) throw unsafe();
    else report.runtime.availability = { status: 'available' };
  } catch (error) { report.runtime.availability = failure(error); dataDir = null; }
  if (!dataDir) report.warnings.push(`运行记录：${report.runtime.availability.reason}`);
  else {
    for (const [name, property, fields] of [['runtime-status.json', 'status', ['state', 'at']],
      ['service-install-journal.json', 'serviceJournal', ['schemaVersion', 'id', 'deploymentId', 'phase', 'createdAt', 'updatedAt']],
      ['service-upgrade-journal.json', 'serviceUpgrade', ['schemaVersion', 'id', 'deploymentId', 'phase', 'createdAt', 'updatedAt']],
      ['services/gateway-status.json', 'gateway', ['schemaVersion', 'deploymentId', 'phase', 'generation', 'checkedAt', 'requestId']]]) {
      const result = await readJson(join(dataDir, name));
      report.runtime[property] = result.status === 'available' ? { status: 'available', ...pick(result.value, fields),
        ...(name === 'runtime-status.json' ? { reasons: (Array.isArray(result.value?.reasons) ? result.value.reasons : []).slice(0, 24).map(value => text(value, 200)).filter(Boolean) } : {}) } : result;
    }
    const serviceId = `QPJoyLauncher${createHash('sha256').update(ref.deploymentId).digest('hex').slice(0, 16)}`;
    const services=await readJson(join(dataDir,'services','services.json'));
    report.runtime.services=services.status==='available'?{status:'available',...pick(services.value,['revision','appliedRevision','domesticRevision']),tasks:(Array.isArray(services.value.tasks)?services.value.tasks:[]).slice(-20).map(task=>({...pick(task,['id','status','revision','createdAt','updatedAt']),error:task.error?{code:text(task.error.code,100),message:text(task.error.message,1000)}:null,events:(Array.isArray(task.events)?task.events:[]).slice(-50).map(event=>pick(event,['at','stage','level','message']))}))}:services;
    const files = ['gateway.log', 'core.log', 'identity.log', 'postgres.log', 'database-error.log', 'database-initialization-error.log',
      ...['out', 'err', 'wrapper'].map(kind => `logs/${serviceId}.${kind}.log`)];
    let remaining = DIAGNOSTIC_LIMITS.totalLogBytes;
    for (const name of files.slice(0, DIAGNOSTIC_LIMITS.logFiles)) {
      const result = await readBounded(join(dataDir, name), Math.min(DIAGNOSTIC_LIMITS.logBytes, remaining), true);
      if (result.status === 'available') { remaining -= result.bytes; result.text = redactDiagnosticText(result.text); if (result.truncated) report.truncation.logs = true; }
      report.logs.push({ name, ...result });
    }
  }
  report.timeline.sort((a, b) => (b.at || '').localeCompare(a.at || ''));
  report.warnings = [...new Set(report.warnings)].slice(0, 20);
  while (Buffer.byteLength(JSON.stringify(report)) > DIAGNOSTIC_LIMITS.reportBytes) {
    report.truncation.report = true;
    const largest = report.logs.filter(log => log.text).sort((a, b) => b.text.length - a.text.length)[0];
    if (largest) { largest.text = largest.text.slice(Math.ceil(largest.text.length / 2)); largest.truncated = true; report.truncation.logs = true; }
    else if (report.timeline.length) { report.timeline.pop(); report.truncation.timeline = true; }
    else break;
  }
  return report;
}
