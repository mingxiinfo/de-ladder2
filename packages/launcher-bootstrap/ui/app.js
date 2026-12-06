import { installNeonSelects } from '/ui-design/select.js';
import { mountServices, validateService } from '/runtime-services/services.js';
import { mountProductFeatures } from '/product-features.js';
import { renderTopology } from '/topology.js';

const $ = selector => document.querySelector(selector);
const form = $('#profile-form');
const storage = {
  get(key) { try { return sessionStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { sessionStorage.setItem(key, value); } catch {} },
  remove(key) { try { sessionStorage.removeItem(key); } catch {} }
};
const token = new URLSearchParams(location.hash.slice(1)).get('token') || storage.get('launcher-bootstrap-token') || '';
if (token) storage.set('launcher-bootstrap-token', token);
history.replaceState(null, '', location.pathname);
const draftKey = 'launcher-setup-draft-v3', stepKey = 'launcher-setup-step-v3', installKey = 'launcher-setup-install-request', viewKey = 'qpjoy-internal-view';
const names = { windows: 'Windows', macos: 'macOS', linux: 'Linux' };
const numeric = new Set(['domestic.ssh.port', 'internal.ports.api', 'internal.ports.identity', 'internal.ports.dns', 'internal.database.port', 'network.endpoint.port']);
const phaseNames = { idle: '准备安装', queued: '等待开始', running: '正在安装', completed: '安装完成', blocked: '需要处理后继续', failed: '安装未完成', interrupted: '安装已中断' };
const runtimeNames = { unprepared: '尚未准备', prepared: '已准备', ready: '本机运行中', stopped: '已停止', failed: '操作失败', unavailable: '运行组件不可用', unknown: '状态待确认', 'service-ready': '后台运行中', 'service-stopped': '后台已停止', preparing: '正在准备', starting: '正在启动', stopping: '正在停止' };
let state = null, profileBase = null, savedSignature = null, revision = 0, step = 0, setupStep = 0, view = 'setup';
let connected = false, initialized = false, submitting = false, refreshing = null, lastTasks = '', hostKey = null, previousHost = '';
let setupRevision = 0, setupSignature = '', setupQueue = Promise.resolve(), setupTimer, setupSaving = false, setupConflict = false, setupFailed = false, restoring = false;
let setupAttempt = null;
let credentialChoice, elevating = false;
let localServices = null, localServicesLoading = false, localServicesOpening = null, localServicesProfile = null, adminInfo = null, adminLoading = false, adminResetting = false, gatewayUpgrading = false;
let clientExporting = false, adminTokenLoading = false, adminTokenValue = '', adminTokenGeneration = 0, adminTokenExpiresAt = 0, adminTokenRevision = null, adminTokenTimer;
let diagnostics = null, diagnosticsLoading = false, diagnosticsExporting = false, diagnosticsAuthorizing = false, diagnosticsTab = 'installation', diagnosticsLoadedAt = 0;
const selects = installNeonSelects(document);
const features = mountProductFeatures({ api, getState: () => state, isConnected: () => connected, isPairingView: () => view === 'overview' || view === 'setup' && step === 2, readProfile, ensureElevation, openServices: configureDemoService, publishDemo: publishDemoService, showError });
const workspace = window.qpWorkspace;
let workspaceRoute = null;
function applyWorkspaceRoute() {
  if (!workspaceRoute || !initialized) return;
  if (workspaceRoute === 'device' && workflow()?.busy) setStep(1, false);
  else setView(({ device: 'overview', setup: 'setup', services: 'services', topology: 'topology', settings: 'advanced' })[workspaceRoute] || 'overview', false);
}
if (workspace?.embedded) {
  document.documentElement.dataset.workspaceEmbedded = 'true';
  workspace.onNavigate(route => { if (route === 'connect') return; workspaceRoute = route; applyWorkspaceRoute(); });
  workspace.onDeactivate(() => {
    clearAdminToken();
    for (const id of ['ssh-password', 'admin-password', 'admin-new-password', 'admin-new-password-confirm']) $('#' + id).value = '';
  });
}

async function configureDemoService(demo) {
  await openLocalServices({ authorize: true });
  if (!localServices) throw new Error('无法读取服务配置，请核对后台服务。');
  await localServices.ready;
  const service = demoServiceDraft(demo);
  setView('services');
  if (!localServices.edit(service)) throw new Error('请先处理服务页中的未提交修改或运行任务，再设置 Demo 端口。');
}
function demoServiceDraft(demo) {
  const snapshot = localServices?.controller.state.snapshot, id = demo?.publication?.serviceId;
  if (!id) throw new Error('Demo 发布记录尚未就绪，请重试启动。');
  const existing = snapshot?.services?.find(service => service.id === id);
  return existing ? { ...existing, enabled: true, upstream: { host: '127.0.0.1', port: demo.port, scheme: 'http' } }
    : { ...(demo.publication.service || {}), id, name: 'QP Tunnel Demo', protocol: 'http', upstream: { host: '127.0.0.1', port: demo.port, scheme: 'http' },
      internalPort: snapshot?.capabilities?.autoInternalPort ? null : demo.publication.service?.internalPort ?? 18080,
      domesticPort: demo.publication.service?.domesticPort ?? demo.port, access: 'public', enabled: true };
}
async function saveDemoService(service, snapshot) {
  const result = await api('/api/demo/publish', 'POST', { expectedRevision: snapshot.revision, service }, { timeoutMs: 120_000 });
  state.demo = result; features.update(state, view);
  return result;
}
async function stopDemoService() {
  state.demo = await api('/api/demo/stop', 'POST', {}, { timeoutMs: 120_000 });
  features.update(state, view);
}
async function publishDemoService(demo) {
  await openLocalServices({ authorize: true });
  const model = localServices?.controller;
  if (!model || model.state.snapshot?.readState?.source !== 'live' || model.state.snapshot?.readState?.readOnly || model.state.snapshot?.capabilities?.readOnly) throw new Error('需要核对本机服务后才能发布 Demo。');
  if (model.state.dirty || model.state.uncertain || model.active()) throw new Error('请先处理发布服务中的未提交修改或运行任务，再启动 Demo。');
  const service = demoServiceDraft(demo);
  try {
    const portConflict = validateService(service, model.state.snapshot.services, { autoInternalPort: model.state.snapshot.capabilities?.autoInternalPort }).find(message => /端口/.test(message));
    if (portConflict) throw Object.assign(new Error(portConflict), { code: 'DEMO_PORT_CONFLICT' });
    const result = await saveDemoService(service, model.state.snapshot);
    await localServices.refresh(); return result;
  } catch (error) {
    // A conflict asks for a port choice; never silently replace somebody else's mapping.
    if (/PORT|RESERVED/.test(error.code || '') || /端口.*(?:占用|冲突|保留|无法监听)|(?:占用|冲突).*端口/.test(error.message || '')) {
      await configureDemoService(state.demo || demo);
    }
    throw error;
  }
}

function field(name) { return form.elements.namedItem(name); }
function at(object, path) { return path.split('.').reduce((value, key) => value?.[key], object); }
function put(object, path, value) { const keys = path.split('.'); let cursor = object; for (const key of keys.slice(0, -1)) cursor = cursor[key] ??= {}; cursor[keys.at(-1)] = value; }
function node(tag, className, text) { const element = document.createElement(tag); if (className) element.className = className; if (text !== undefined) element.textContent = text; return element; }
function notice(text = '', kind = '') { $('#message').textContent = text; $('#message').hidden = !text; $('#message').className = 'notice' + (kind ? ' notice--' + kind : ''); }
function setConnected(value) { connected = value; $('#connection-dot').dataset.state = value ? 'connected' : 'disconnected'; $('#connection-label').textContent = value ? '本机已连接' : '连接已断开'; $('#connection-error').hidden = value; }
function showInstance(instance) {
  if (!instance) return;
  const mode = instance.developmentMode === 'source' ? '源码开发' : instance.developmentMode === 'bundle' ? '开发快照' : instance.kind === 'package' ? '分发包' : '源码';
  $('#instance-label').textContent = `v${instance.version} · ${mode}`;
  $('#instance-source').textContent = instance.sourceRoot;
  $('#instance-state').textContent = instance.stateDir;
  $('#config-file').textContent = instance.stateDir.replace(/[\\/]$/, '') + (instance.stateDir.includes('\\') ? '\\' : '/') + 'profile.json';
  $('#instance-process').textContent = `PID ${instance.pid} · ${instance.packageId || new Date(instance.startedAt).toLocaleString()}`;
  $('#instance-details').hidden = false;
}
fetch('/api/instance').then(response => response.ok ? response.json() : null).then(value => showInstance(value?.instance)).catch(() => {});
function workflow() { const current = state?.installation?.status; return !isSaved() || current?.profileMatches === false ? null : current; }
function taskBusy() { return Boolean(state?.demo?.publication?.busy || state?.installation?.status?.busy || state?.runtime?.status?.busy || elevationStatus()?.requesting || state?.tasks?.some(task => ['queued', 'running'].includes(task.status))); }
function busy() { return submitting || taskBusy() || adminLoading || adminResetting || localServicesLoading || gatewayUpgrading || clientExporting || adminTokenLoading; }
function isSaved() { return savedSignature !== null && savedSignature === JSON.stringify(readProfile()); }
function prepared() { return isSaved() && Boolean(state?.runtime?.status?.prepared && state?.runtime?.status?.profileMatches); }
function savedRuntimePrepared() { return Boolean(state?.profile && state?.runtime?.status?.prepared && state?.runtime?.status?.profileMatches); }
function serviceReady() { return savedRuntimePrepared() && Boolean(state?.runtime?.service?.status?.ready || state?.runtime?.status?.phase === 'ready'); }
function runtimeInspectionRequired() { return hasRuntimeReference() && state?.runtime?.status?.inspectionCode === 'authorization-required' && elevationStatus()?.available && !elevationStatus()?.elevated; }
function completedServiceStopped() { return workflow()?.phase === 'completed' && state?.runtime?.service?.status?.installed === true && state.runtime.service.status.state === 'Stopped'; }
function configurationLock() {
  const runtime = state?.runtime;
  if (runtime?.service?.status?.installed || runtime?.status?.systemServiceInstalled) return '后台服务已接管配置。本版本暂不支持已部署配置的在线变更，当前可查看和导出设置。';
  if (runtime?.status?.managedHere) return '后台服务正在使用此配置，当前可查看和核对。更换公网服务器需要迁移流程，本版本暂不支持直接改写。';
  if (hasRuntimeReference()) return '本机已按此配置生成部署身份，当前可查看、核对或继续安装。更换公网服务器需要迁移流程，本版本暂不支持直接改写。';
  if (runtime?.status?.prepared && !runtime.capabilities?.prepare && !busy()) return '当前无法确认配置是否可变更，请先检查后台服务状态。';
  return '';
}
function canEditSshCredential() {
  // Deployment identity stays fixed, but a failed installation may need a fresh SSH password to resume.
  return !configurationLock() || hasRuntimeReference() && state?.runtime?.service?.status?.installed !== true
    && !['completed', 'queued', 'running'].includes(state?.installation?.status?.phase);
}
function hostUrl(host) { return host ? 'https://' + (host.includes(':') ? '[' + host + ']' : host) : ''; }
function sshTarget(profile) {
  return profile ? JSON.stringify([profile.deploymentId, profile.domestic.ssh.host.toLowerCase().replace(/\.$/, ''), profile.domestic.ssh.port, profile.domestic.ssh.user]) : '';
}
function savedSshPassword() { return Boolean(state?.sshCredential?.saved && sshTarget(readProfile()) === sshTarget(state.profile)); }
function sshPasswordAvailable() { return Boolean($('#ssh-password').value || $('#remember-ssh-password').checked && savedSshPassword()); }
function sshCredentials() {
  if ($('#ssh-auth').value !== 'password') return {};
  return $('#ssh-password').value ? { sshPassword: $('#ssh-password').value } : savedSshPassword() && $('#remember-ssh-password').checked ? { useSavedSshPassword: true } : {};
}
function elevationStatus() { return state?.elevation || state?.runtime?.elevation; }
function elevationPrompt(purpose = 'installation') {
  const action = purpose === 'logs' ? '读取受保护的运行日志' : purpose === 'inspection' ? '核对已安装服务的运行状态' : purpose === 'client-export' ? '导出已有部署的客户端连接资料' : purpose === 'admin-token' ? '读取本机运维 Token' : purpose === 'administration' ? '管理本机账号和服务端口' : purpose === 'upgrade' ? '更新本机与公网网关组件' : '配置后台服务和网络隧道';
  const authorization = elevationStatus()?.authorization;
  const development = state?.instance?.kind === 'source' || ['source', 'bundle'].includes(state?.instance?.developmentMode);
  let program = '';
  if (authorization?.appName === 'QP Tunnel') {
    program = '系统弹窗会显示 QP Tunnel。';
    if (authorization.development === true && authorization.publisher === 'unknown') program += '当前开发包未签名，发布者显示“未知发布者”。';
  } else if (authorization?.appName === 'Node.js JavaScript Runtime') {
    program = '当前授权组件由 Node.js 运行，系统弹窗会显示 Node.js JavaScript Runtime。';
  } else if (!authorization && development) {
    program = '开发环境由 Node.js 运行授权组件，系统弹窗会显示 Node.js。';
  }
  return 'QP Tunnel 需要管理员权限来' + action + '，请在 Windows 弹窗中允许。'
    + '\n授权后会校验并启动组件。'
    + (purpose === 'administration' ? '\n本次授权用于读取和管理已保存配置；已有转发持续运行，重新打开无需重新应用。' : '')
    + (program ? '\n' + program : '');
}
async function ensureElevation({ purpose = 'installation' } = {}) {
  const elevation = elevationStatus();
  if (!elevation?.available || elevation.elevated) return;
  elevating = true; clearTimeout(setupTimer); notice(elevationPrompt(purpose)); update();
  try {
    // Drain the checkpoint before a possibly long UAC request owns the server's
    // mutation queue. No autosave may queue behind that authorization request.
    await flushSetup();
    // Include protected-file preparation, the backend's 120 s startup budget
    // and guard cleanup; the browser must not time out before that result.
    const authorized = await api('/api/elevation', 'POST', { expectedRevision: revision }, { timeoutMs: 180_000 });
    try { await refresh(); }
    catch (error) {
      if (authorized?.elevated) throw Object.assign(new Error('Windows 管理员授权已完成，但未能读取运行状态。请重新读取状态后继续，本次操作尚未提交。'), { code: 'ELEVATION_STATUS_READ_FAILED' });
      throw error;
    }
    if (!elevationStatus()?.elevated) throw new Error(elevationStatus()?.reason || '尚未获得安装权限，请重试。');
    notice();
  } catch (error) {
    if (['TimeoutError', 'AbortError'].includes(error.name)) {
      let checked = false; try { await refresh(); checked = true; } catch {}
      const message = checked && elevationStatus()?.elevated
        ? 'Windows 授权已完成，本次操作尚未提交。请核对后再次点击继续。'
        : checked && elevationStatus()?.requesting
          ? '管理员授权或组件校验仍在进行，本次操作尚未提交。请处理 Windows 弹窗并等待状态更新，不会重复申请授权。'
          : '管理员授权状态尚未确认，本次操作未继续。请刷新状态后手动重试。';
      throw Object.assign(new Error(message), { code: 'ELEVATION_STATUS_UNCONFIRMED' });
    }
    throw error;
  } finally { elevating = false; scheduleSetup(); update(); }
}
async function saveSshCredential() {
  if (!state?.sshCredential) return;
  const passwordMode = $('#ssh-auth').value === 'password';
  const remember = passwordMode && state.sshCredential.available && $('#remember-ssh-password').checked;
  const password = $('#ssh-password').value;
  if (remember && password || !remember && savedSshPassword()) {
    await api('/api/ssh/credential', 'POST', { expectedRevision: revision, remember: Boolean(remember), ...(remember ? { sshPassword: password } : {}) });
    if (remember) $('#ssh-password').value = '';
    await refresh();
  }
}
async function api(path, method = 'GET', body, { timeoutMs = 20_000 } = {}) {
  const response = await fetch(path, { method, headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(timeoutMs) });
  const result = await response.json();
  if (!response.ok) { const error = new Error(result.error || result.message || '请求失败，请重试。'); error.errors = result.errors || []; error.status = response.status; error.code = result.code; throw error; }
  return result;
}
function hasRuntimeReference() { return Boolean(state?.profile && state?.runtime?.status?.deploymentId === state.profile.deploymentId && state.runtime.status.profileRevision); }
function localServicesRequest(path, options = {}) {
  if (!/^\/admin-api\/native\/services(?:\/tasks\/[A-Za-z0-9-]{8,80})?$/.test(path) || !['GET', 'PUT'].includes(options.method ?? 'GET')) throw new Error('不支持的服务管理请求。');
  return api(path.replace('/admin-api/native/services', '/api/runtime/services'), options.method ?? 'GET', options.body);
}
function openLocalServices({ authorize = false } = {}) {
  if (localServicesOpening) return authorize ? localServicesOpening.then(() => openLocalServices({ authorize: true })) : localServicesOpening;
  if (!state?.profile || localServices && !authorize) return Promise.resolve();
  localServicesLoading = true; update();
  localServicesOpening = (async () => {
  try {
    if (authorize) await ensureElevation({ purpose: 'administration' });
    localServicesProfile = JSON.stringify(state.profile);
    if (localServices) await localServices.refresh();
    else {
      localServices = mountServices($('#local-services-root'), { request: localServicesRequest, session: { authenticated: true, canManage: true },
        refreshInterval: 30_000, onChange: renderServicesAccess,
        isManagedService: service => service.id === state?.demo?.publication?.serviceId,
        saveService: saveDemoService, stopService: stopDemoService });
      await localServices.ready;
    }
    renderServicesAccess(localServices.controller.state);
  } catch (error) {
    // Keep an already visible saved list when authorization is cancelled or a live read fails.
    $('#local-services-status').textContent = error.message || '无法连接本机服务，请核对运行状态。';
    if (authorize) throw error;
  } finally { localServicesLoading = false; localServicesOpening = null; update(); }
  })();
  return localServicesOpening;
}
function renderServicesAccess(model) {
  const read = model?.snapshot?.readState;
  $('#local-services-access').hidden = Boolean(model?.snapshot && !read?.readOnly && !model.snapshot.capabilities?.readOnly && !read?.code && !model.error);
  $('#local-services-heading').hidden = Boolean(localServices || model?.snapshot);
  $('#local-services-status').textContent = read?.message || model?.error || (model?.loading ? '正在读取本机已发布的服务…' : '已保存的服务会自动显示。需要修改或核对实时状态时再授权。');
  if (view === 'topology') updateTopology();
}
function updateTopology() {
  renderTopology($('#topology-panel'), state?.profile, localServices?.controller.state.snapshot,
    { error: localServices?.controller.state.error, connected });
}
async function loadAdminAccount() {
  if (adminLoading || !hasRuntimeReference()) return;
  adminLoading = true; update();
  try {
    await ensureElevation({ purpose: 'administration' });
    adminInfo = await api('/api/runtime/admin-account');
    $('#admin-account').value = adminInfo.account;
    $('#local-admin-status').textContent = '已读取实际安装账号。密码不会从服务中读回。';
    $('#local-admin-account').textContent = adminInfo.account;
    const entry = new URL(adminInfo.managementUrl);
    if (entry.protocol !== 'https:' || entry.username || entry.password || entry.pathname !== '/admin/') throw new Error('管理入口无效。');
    $('#local-admin-entry').href = entry.href; $('#local-admin-entry').textContent = entry.href;
    $('#local-admin-details').hidden = false; $('#admin-password-reset').hidden = false;
  } catch (error) { adminInfo = null; $('#local-admin-details').hidden = true; $('#admin-password-reset').hidden = true; $('#local-admin-status').textContent = error.message || '无法读取账号，请核对运行目录权限。'; }
  finally { adminLoading = false; update(); }
}
function canExportClientProfile() { return savedRuntimePrepared() || runtimeInspectionRequired(); }
async function exportClientProfile() {
  if (busy() || !connected || !canExportClientProfile()) return;
  const expectedRevision = revision, deploymentId = state.profile.deploymentId;
  clientExporting = true; update();
  try {
    await ensureElevation({ purpose: 'client-export' });
    if (revision !== expectedRevision || state?.revision !== expectedRevision || state?.profile?.deploymentId !== deploymentId || !savedRuntimePrepared()) throw new Error('部署配置已变化或尚未核对，请刷新后再导出。');
    const profile = await api('/api/runtime/client-profile');
    if (revision !== expectedRevision || state?.revision !== expectedRevision || profile.deploymentId !== deploymentId || profile.kind !== 'launcher-native-h2i-client-profile') throw new Error('连接资料与当前部署不匹配，未导出。');
    download(deploymentId + '.h2i.json', profile);
    notice(profile.status?.networkConfigured === false ? '连接资料已导出。站点网络尚未配置，目前不能联网。' : '连接资料已导出，请在 QP Tunnel Connect 中导入并使用部署账号密码登录。', 'success');
  } catch (error) { showError(error); }
  finally { clientExporting = false; update(); }
}
function clearAdminToken(message = '已清空显示。如需使用，请重新授权查看。') {
  adminTokenGeneration++; clearTimeout(adminTokenTimer); adminTokenTimer = undefined;
  adminTokenValue = ''; adminTokenExpiresAt = 0; adminTokenRevision = null;
  $('#admin-token-value').value = ''; $('#admin-token-api').textContent = '';
  $('#admin-token-result').hidden = true; $('#copy-admin-token').disabled = true;
  $('#admin-token-status').textContent = message;
}
function canShowAdminToken(generation, expectedRevision) {
  return generation === adminTokenGeneration && view === 'advanced' && !document.hidden && $('#admin-token-panel').open
    && revision === expectedRevision && state?.revision === expectedRevision && hasRuntimeReference();
}
async function revealAdminToken() {
  if (busy() || !connected || !hasRuntimeReference() || view !== 'advanced' || document.hidden || !$('#admin-token-panel').open) return;
  clearAdminToken('正在授权读取本机运维 Token…');
  const generation = adminTokenGeneration, expectedRevision = revision;
  adminTokenLoading = true; adminTokenRevision = expectedRevision; update();
  let result;
  try {
    await ensureElevation({ purpose: 'admin-token' });
    if (!canShowAdminToken(generation, expectedRevision)) return;
    result = await api('/api/runtime/admin-token', 'POST', { expectedRevision });
    if (!canShowAdminToken(generation, expectedRevision)) return;
    if (typeof result?.token !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(result.token)
      || result.apiBaseUrl !== 'http://127.0.0.1:' + state.profile.internal.ports.api) throw new Error('Invalid maintenance response');
    adminTokenValue = result.token; adminTokenExpiresAt = Date.now() + 60_000;
    $('#admin-token-value').value = adminTokenValue; $('#admin-token-api').textContent = result.apiBaseUrl;
    $('#admin-token-result').hidden = false; $('#copy-admin-token').disabled = false;
    $('#admin-token-status').textContent = '仅显示 60 秒，请勿分享给客户端使用者。';
    adminTokenTimer = setTimeout(() => clearAdminToken('显示已到期，Token 已从页面清空。'), 60_000);
  } catch {
    if (canShowAdminToken(generation, expectedRevision)) clearAdminToken('未能读取运维 Token，请核对本机授权与配置后重试。');
  } finally {
    if (result && typeof result === 'object') result.token = '';
    adminTokenLoading = false; update();
  }
}
async function copyAdminToken() {
  if (!adminTokenValue || Date.now() >= adminTokenExpiresAt || !canShowAdminToken(adminTokenGeneration, adminTokenRevision)) { clearAdminToken(); return; }
  const generation = adminTokenGeneration;
  try {
    await navigator.clipboard.writeText(adminTokenValue);
    if (generation === adminTokenGeneration) $('#admin-token-status').textContent = 'Token 已复制，请仅用于本机维护。到期后页面会清空。';
  } catch { if (generation === adminTokenGeneration) $('#admin-token-status').textContent = '无法访问剪贴板，请在显示期间手动复制。'; }
}
async function resetAdminPassword(event) {
  event.preventDefault(); if (adminResetting || !adminInfo || busy() || !connected) return;
  const input = $('#admin-new-password'), confirmation = $('#admin-new-password-confirm'), password = input.value;
  if (password.length < 8 || password.length > 128 || password !== password.trim()) { $('#admin-reset-status').textContent = '请设置 8–128 位新密码，首尾不要留空格。'; return; }
  if (password !== confirmation.value) { $('#admin-reset-status').textContent = '两次输入的密码不一致。'; return; }
  const payload = { expectedRevision: adminInfo.expectedRevision, requestId: crypto.randomUUID(), password };
  adminResetting = true; $('#admin-reset-status').textContent = '正在重置密码…'; update();
  try {
    await ensureElevation({ purpose: 'administration' });
    const request = api('/api/runtime/admin-password', 'POST', payload);
    input.value = ''; confirmation.value = ''; payload.password = '';
    const result = await request;
    $('#admin-reset-status').textContent = result.status === 'completed' && result.sessionsRevoked ? '新密码已生效，原有网页登录和令牌已退出。' : '未能确认重置结果，请使用新密码尝试登录后核对。';
  } catch (error) { $('#admin-reset-status').textContent = error.message || '重置结果未确认，请使用新密码尝试登录后核对。'; }
  finally { input.value = ''; confirmation.value = ''; payload.password = ''; adminResetting = false; update(); }
}
async function upgradeGateway() {
  if (busy() || !connected || !state?.runtime?.gatewayUpgrade?.available) return;
  const key = 'qp-gateway-upgrade-request', signature = JSON.stringify([revision, state?.instance?.manifestDigest]);
  let pending;
  try { pending = JSON.parse(storage.get(key)); } catch { /* Invalid non-secret recovery metadata is replaced. */ }
  if (!pending || pending.signature !== signature || !/^[A-Za-z0-9-]{8,80}$/.test(pending.requestId || '')) pending = { signature, requestId: crypto.randomUUID() };
  storage.set(key, JSON.stringify(pending));
  const payload = { expectedRevision: revision, requestId: pending.requestId, ...sshCredentials() };
  gatewayUpgrading = true; update();
  try {
    await flushSetup(); await ensureElevation({ purpose: 'upgrade' });
    const request = api('/api/runtime/gateway-upgrade', 'POST', payload);
    $('#ssh-password').value = ''; payload.sshPassword = '';
    await request; storage.remove(key); await refresh();
    $('#diagnostics-panel').hidden = false; $('#diagnostics-panel').open = true; void loadDiagnostics();
    notice('组件更新已提交，先更新公网控制组件，再短暂重启 QP Tunnel 后台。', 'success');
  } catch (error) { showError(error); }
  finally { payload.sshPassword = ''; gatewayUpgrading = false; update(); }
}
function defaults(platform) {
  const os = ({ win32: 'windows', darwin: 'macos', linux: 'linux' })[platform] || 'windows';
  const id = 'home-' + crypto.randomUUID().slice(0, 8);
  return {
    schemaVersion: 1, deploymentId: id,
    internal: { id: 'internal-1', os, runtime: 'native', dataDir: os === 'windows' ? 'C:\\ProgramData\\QPJoyLauncher-' + id : os === 'macos' ? '/Library/Application Support/Launcher-' + id : '/opt/launcher/' + id, ports: { api: 18090, identity: 18443, dns: 15353 }, database: { mode: 'managed', port: 15432 } },
    domestic: { id: 'domestic-1', os: 'linux', runtime: 'native', ssh: { host: '', port: 22, user: 'root', identityFile: '', knownHostsFile: '' } },
    network: { driver: 'wireguard', endpoint: { host: '', port: 51828 }, subnet: '10.203.0.0/24', domesticAddress: '10.203.0.1', internalAddress: '10.203.0.2', clientSubnet: '10.204.0.0/24', lanCidrs: [] },
    access: { publicBaseUrl: '', issuer: '', tls: { mode: 'private-ca' }, dns: { zone: 'lab.internal', server: '10.203.0.2' } }
  };
}
function readProfile() {
  if (!profileBase) return null;
  const result = structuredClone(profileBase);
  for (const input of form.elements) if (input.name) put(result, input.name, input.type === 'checkbox' ? input.checked : numeric.has(input.name) ? Number(input.value.trim()) : input.value.trim());
  if (result.access.tls.mode !== 'letsencrypt') result.access.tls = { mode: result.access.tls.mode };
  if (!profileBase.access.issuer || profileBase.access.issuer === profileBase.access.publicBaseUrl.replace(/\/$/, '') + '/identity') result.access.issuer = result.access.publicBaseUrl ? result.access.publicBaseUrl.replace(/\/$/, '') + '/identity' : '';
  if (!profileBase.access.dns.server || profileBase.access.dns.server === profileBase.network.internalAddress) result.access.dns.server = result.network.internalAddress;
  if ($('#ssh-auth').value !== 'key') result.domestic.ssh.identityFile = '';
  if ($('#site-driver').value === 'openvpn') result.network.site = { driver: 'openvpn', port: Number($('#openvpn-port').value), transport: $('#openvpn-transport').value };
  else delete result.network.site;
  return result;
}
function fillProfile(profile, { preserveAuth = false } = {}) {
  const auth = $('#ssh-auth').value;
  profileBase = structuredClone(profile);
  for (const input of form.elements) if (input.name) { if (input.type === 'checkbox') input.checked = at(profile, input.name) === true; else input.value = at(profile, input.name) ?? ''; }
  $('#ssh-auth').value = preserveAuth && auth === 'password' ? 'password' : profile.domestic.ssh.identityFile ? 'key' : 'agent';
  $('#site-driver').value = profile.network.site?.driver === 'openvpn' ? 'openvpn' : 'wireguard';
  $('#openvpn-port').value = profile.network.site?.port || 1194;
  $('#openvpn-transport').value = profile.network.site?.transport || 'udp';
  previousHost = profile.domestic.ssh.host;
  selects.refresh(); updateForm();
}
function syncHost() {
  const host = field('domestic.ssh.host').value.trim(), publicInput = field('access.publicBaseUrl'), endpoint = field('network.endpoint.host');
  if (!host) return;
  if (!publicInput.value || publicInput.value === hostUrl(previousHost)) publicInput.value = hostUrl(host);
  if (!endpoint.value || endpoint.value === previousHost) endpoint.value = host;
  previousHost = host;
}
function renderFormState() {
  if (!profileBase) return;
  const readOnly = Boolean(configurationLock()), credentialEditable = canEditSshCredential();
  const automaticCertificate = field('access.tls.mode').value === 'letsencrypt';
  $('#certificate-email-field').hidden = !automaticCertificate; $('#certificate-terms-field').hidden = !automaticCertificate;
  field('access.tls.email').required = automaticCertificate;
  field('access.tls.agreeToTerms').required = automaticCertificate;
  features.formChanged();
  $('#ssh-key-field').hidden = $('#ssh-auth').value !== 'key';
  $('#ssh-password-field').hidden = view === 'advanced' || !credentialEditable || $('#ssh-auth').value !== 'password';
  const credential = state?.sshCredential;
  $('#ssh-credential').hidden = !credential?.clearable && ($('#ssh-auth').value !== 'password' || !credentialEditable);
  $('#remember-ssh-password').checked = Boolean(credential?.available && credentialChoice !== false);
  $('#remember-ssh-password').disabled = !credential?.available || busy() || !credentialEditable || $('#ssh-auth').value !== 'password';
  $('#ssh-password').placeholder = savedSshPassword() ? '已安全保存，留空继续使用' : '';
  $('#ssh-credential-status').textContent = credential?.reason || (!credential?.available ? '当前系统暂不支持保存密码' : savedSshPassword() ? '已由系统加密保存' : credential?.clearable ? '已保存其他连接的密码' : credentialChoice === false ? '仅本次使用' : '使用系统加密保存');
  $('#clear-ssh-password').hidden = !credential?.clearable; $('#clear-ssh-password').disabled = busy() || !connected;
  field('domestic.ssh.identityFile').required = $('#ssh-auth').value === 'key';
  const openvpn = $('#site-driver').value === 'openvpn';
  $('#openvpn-port-field').hidden = !openvpn; $('#openvpn-transport-field').hidden = !openvpn;
  $('#openvpn-port').required = openvpn;
  $('#admin-password-field').hidden = view === 'advanced' || readOnly || prepared();
  $('#admin-account').disabled = readOnly || prepared() || busy();
}
function updateForm() {
  if (!profileBase) return;
  const profile = readProfile();
  $('#local-machine').textContent = names[profile.internal.os] || profile.internal.os;
  $('#sidebar-platform').textContent = (names[profile.internal.os] || profile.internal.os) + ' · 服务端';
  scheduleSetup();
  update();
}
function setupValues() {
  return { profileRevision: revision, step: setupStep, view: ['services', 'topology'].includes(view) ? 'overview' : view, auth: $('#ssh-auth').value,
    adminAccount: $('#admin-account').value.trim(), rememberSshPassword: credentialChoice !== false, draft: configurationLock() && state?.profile ? state.setup?.draft ?? null : isSaved() ? null : readProfile() };
}
function checkpointValues(saved) {
  return { profileRevision: saved.profileRevision, step: saved.step, view: saved.view, auth: saved.auth, adminAccount: saved.adminAccount, rememberSshPassword: saved.rememberSshPassword !== false, draft: saved.draft };
}
function acceptSetup(saved, values) {
  setupRevision = saved.revision; if (state) state.setup = saved;
  setupSignature = JSON.stringify(values ?? checkpointValues(saved));
  setupFailed = false; setupConflict = false; $('#setup-save-error').hidden = true;
}
function reconcileSetup(saved) {
  if (!initialized || !saved || saved.profileRevision !== revision || saved.revision < setupRevision) return;
  const signature = JSON.stringify(checkpointValues(saved));
  const acknowledgedAttempt = setupAttempt && saved.revision === setupAttempt.expectedRevision + 1 && signature === JSON.stringify(setupAttempt.values);
  if (signature === JSON.stringify(setupValues()) || acknowledgedAttempt) {
    acceptSetup(saved); setupAttempt = null; return;
  }
  if (saved.revision > setupRevision && !setupSaving) {
    setupConflict = setupFailed = true;
    $('#setup-save-detail').textContent = '设置已在其他窗口更新。当前修改仍保留在页面中，请核对后重新载入。';
    $('#setup-save-error').hidden = false; $('#retry-setup-save').hidden = true;
  } else if (saved.revision === setupRevision && setupConflict && signature === setupSignature) {
    // A busy operation can also return 409. An unchanged checkpoint proves
    // that this was not another editor overwriting the wizard.
    setupConflict = false; $('#retry-setup-save').hidden = false;
    $('#setup-save-detail').textContent = setupFailureMessage(setupValues());
  }
}
function setupFailureMessage(values) {
  let previousDraft; try { previousDraft = JSON.parse(setupSignature).draft; } catch { /* No acknowledged checkpoint yet. */ }
  return values.draft && JSON.stringify(values.draft) !== JSON.stringify(previousDraft) ? '配置草稿尚未保存到本机，请重试后再关闭窗口。'
    : '页面位置与向导偏好暂未保存。已保存的部署配置和服务规则不受影响，请重试。';
}
function scheduleSetup() {
  if (!initialized || restoring || submitting || elevating || setupConflict || !connected || taskBusy()) return;
  clearTimeout(setupTimer);
  if (JSON.stringify(setupValues()) === setupSignature) return;
  setupTimer = setTimeout(() => { void flushSetup().catch(() => {}); }, 450);
}
function flushSetup({ force = false } = {}) {
  clearTimeout(setupTimer);
  if (!initialized || restoring || taskBusy()) return Promise.resolve();
  if (setupConflict) return Promise.reject(new Error('向导已在其他窗口修改，请重新载入后继续。'));
  const values = setupValues();
  const operation = setupQueue.then(async () => {
    if (setupConflict) throw new Error('向导已在其他窗口修改，请重新载入后继续。');
    if (!force && JSON.stringify(values) === setupSignature) return;
    const attempt = { values, expectedRevision: setupRevision };
    setupSaving = true; setupAttempt = attempt; update();
    try {
      const { profileRevision, ...content } = values;
      const saved = await api('/api/setup', 'PUT', { ...content, expectedRevision: setupRevision, expectedProfileRevision: profileRevision });
      acceptSetup(saved, values); setupAttempt = null;
    } catch (error) {
      if (setupRevision > attempt.expectedRevision && setupSignature === JSON.stringify(values)) return;
      setupFailed = true; setupConflict = error.status === 409;
      $('#setup-save-detail').textContent = setupConflict ? '保存尚未确认，正在核对是否由其他窗口更新。当前修改仍保留在页面中。' : setupFailureMessage(values);
      $('#setup-save-error').hidden = false; $('#retry-setup-save').hidden = setupConflict;
      throw error;
    } finally { setupSaving = false; update(); }
  });
  setupQueue = operation.catch(() => {}); return operation;
}
function renderView(focus = true) {
  const route = ['services', 'topology', 'setup'].includes(view) ? view : view === 'advanced' ? 'settings' : 'device';
  if (workspace?.embedded && initialized && route !== workspaceRoute) { workspaceRoute = route; void workspace.navigate(route).catch(showError); }
  if (view !== 'advanced' && (adminTokenValue || adminTokenLoading)) clearAdminToken();
  document.body.dataset.view = view;
  $('#setup-steps').hidden = view !== 'setup';
  $('#page-label').textContent = ({ setup: '部署公网入口', overview: '本机设备', advanced: '设置', services: '发布服务', topology: '设备拓扑' })[view];
  $('#setup-heading').textContent = view === 'advanced' ? '高级设置' : '填写公网服务器';
  $('#setup-eyebrow').textContent = view === 'advanced' ? '服务器与本机设置' : '第 1 步 · 在这台 Internal 电脑上操作';
  $('#connect-heading').textContent = view === 'overview' ? '本机设备' : '发布与访问';
  $('#overview-eyebrow').hidden = !state?.profile;
  $('#advanced-settings').open = view === 'advanced';
  document.title = 'QP Tunnel · ' + $('#page-label').textContent;
  for (const button of document.querySelectorAll('.primary-nav [data-view]')) {
    const active = button.dataset.view === view; button.classList.toggle('is-active', active);
    if (active) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current');
  }
  for (const panel of document.querySelectorAll('[data-panel]')) panel.hidden = ['services', 'topology'].includes(view) || Number(panel.dataset.panel) !== step;
  $('#local-services-panel').hidden = view !== 'services'; $('#local-admin-panel').hidden = view !== 'advanced';
  $('#topology-panel').hidden = view !== 'topology';
  for (const item of document.querySelectorAll('[data-step]')) {
    const index = Number(item.dataset.step);
    item.classList.toggle('is-active', index === step); item.classList.toggle('is-complete', index < step);
    if (index === step) item.setAttribute('aria-current', 'step'); else item.removeAttribute('aria-current');
  }
  scheduleSetup(); update();
  if (focus) { (view === 'topology' ? $('#topology-heading') : view === 'services' ? $('#local-services-heading') : ['#setup-heading', '#install-heading', '#connect-heading'].map(selector => $(selector))[step]).focus({ preventScroll: true }); window.scrollTo({ top: 0, behavior: 'auto' }); }
}
function setStep(value, focus = true) {
  view = 'setup'; setupStep = step = Math.max(0, Math.min(2, value)); renderView(focus);
}
function setView(value, focus = true) {
  if (view === 'advanced' && value !== 'advanced') { $('#admin-new-password').value = ''; $('#admin-new-password-confirm').value = ''; }
  view = ['overview', 'advanced', 'services', 'topology'].includes(value) ? value : 'setup';
  step = view === 'overview' ? 2 : view === 'advanced' ? 0 : isSaved() ? setupStep : 0;
  renderView(focus);
  if (['services', 'topology'].includes(view)) void openLocalServices({ authorize: false });
}
function reveal(input) { if (view !== 'advanced') setStep(0); for (let parent = input?.parentElement; parent; parent = parent.parentElement) if (parent.tagName === 'DETAILS') parent.open = true; }
function showError(error) {
  const lines = [error.name === 'TimeoutError' ? '请求超时，正在核对任务状态。重试不会重复创建同一任务。' : error.message || '请求失败'];
  for (const item of error.errors || []) { const input = field(item.path); if (input) input.setAttribute('aria-invalid', 'true'); lines.push((input?.closest('label')?.querySelector('.field-title')?.textContent || item.path) + '：' + item.message); }
  const first = (error.errors || []).map(item => field(item.path)).find(Boolean);
  if (first) { reveal(first); first.focus(); }
  notice(lines.join('\n'), 'error');
}
function validate(includePassword = false) {
  syncHost();
  if ($('#site-driver').value === 'openvpn' && !state?.capabilities?.siteOpenvpn) { notice('当前安装包未提供兼容连接组件，请使用标准连接。', 'error'); return false; }
  if ($('#ssh-auth').value === 'password' && !state?.capabilities?.sshPassword) { notice('当前安装包不支持 SSH 密码登录，请选择密钥或本机 SSH 身份。', 'error'); return false; }
  const invalid = [...form.elements].find(input => input.willValidate && !input.disabled && (input.name || input.id === 'openvpn-port' && $('#site-driver').value === 'openvpn') && !input.validity.valid);
  if (invalid) { reveal(invalid); invalid.reportValidity(); return false; }
  if (includePassword && !prepared()) {
    const account = $('#admin-account'), password = $('#admin-password');
    if (!/^[a-zA-Z][a-zA-Z0-9_.-]{2,63}$/.test(account.value.trim())) { reveal(account); account.focus(); notice('管理员账号需为 3–64 位，以字母开头。', 'error'); return false; }
    if (password.value.length < 8 || password.value.length > 128) { reveal(password); password.focus(); notice('请设置 8–128 位登录密码。', 'error'); return false; }
  }
  if (includePassword && $('#ssh-auth').value === 'password' && !sshPasswordAvailable()) { reveal($('#ssh-password')); $('#ssh-password').focus(); notice('请输入 SSH 密码。', 'error'); return false; }
  return true;
}
function download(name, value) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2) + '\n'], { type: 'application/json' }));
  const link = node('a'); link.href = url; link.download = name; document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function logTime(value) { const time = new Date(value); return Number.isFinite(time.getTime()) ? time.toLocaleString(undefined, { hour12: false }) : ''; }
function diagnosticEntries() { return [...(diagnostics?.timeline || [])].sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0)).slice(0, 200); }
function diagnosticLine(entry) { return [logTime(entry.at), entry.stage || entry.source, entry.code && '[' + entry.code + ']', entry.message].filter(Boolean).join(' · '); }
function diagnosticError(message = '') { $('#diagnostics-error').textContent = message; $('#diagnostics-error').hidden = !message; }
function canAuthorizeDiagnostics() {
  const availability = diagnostics?.runtime?.availability, elevation = elevationStatus();
  return Boolean(state?.profile && availability?.status === 'unavailable' && /无权读取|权限不足|permission denied|access denied|EACCES|EPERM/i.test(availability.reason || '') && elevation?.available && !elevation.elevated);
}
function updateDiagnosticActions() {
  $('#diagnostics-refresh').disabled = diagnosticsLoading || diagnosticsAuthorizing;
  $('#diagnostics-refresh').textContent = diagnosticsLoading ? '读取中…' : '刷新';
  $('#diagnostics-copy').disabled = !diagnostics || diagnosticsLoading;
  $('#diagnostics-authorize').hidden = !canAuthorizeDiagnostics() && !diagnosticsAuthorizing;
  $('#diagnostics-authorize').disabled = diagnosticsLoading || diagnosticsAuthorizing || elevating;
  $('#diagnostics-authorize').textContent = diagnosticsAuthorizing ? '等待授权并启动组件…' : '授权读取运行日志';
  for (const button of document.querySelectorAll('[data-export-diagnostics]')) { button.disabled = diagnosticsExporting; button.textContent = diagnosticsExporting ? '正在导出…' : '导出诊断'; }
}
function renderRuntimeLog() {
  const file = (diagnostics?.logs || []).find(log => log.name === $('#diagnostics-log-file').value);
  $('#diagnostics-log-status').textContent = !file ? diagnostics?.runtime?.availability?.reason || '暂无运行日志。' : file.reason || (file.truncated ? '仅显示文件末尾。' : file.text ? '' : '日志文件为空。');
  $('#diagnostics-log-text').textContent = file?.text || '';
  $('#diagnostics-log-text').hidden = !file?.text;
}
function renderDiagnostics() {
  const entries = diagnosticEntries(), timeline = $('#diagnostics-timeline');
  timeline.replaceChildren();
  for (const entry of entries) {
    const row = node('li'); row.dataset.level = entry.level || 'info';
    const meta = node('div', 'diagnostics-entry-meta');
    meta.append(node('time', '', logTime(entry.at)), node('span', '', entry.stage || entry.source || '安装'));
    if (entry.code) meta.append(node('code', '', entry.code));
    row.append(meta, node('p', '', entry.message || '')); timeline.append(row);
  }
  if (!entries.length) timeline.append(node('li', 'muted', '暂无安装日志。'));
  $('#diagnostics-updated').textContent = diagnostics?.generatedAt ? '更新于 ' + logTime(diagnostics.generatedAt) : '';
  const runtimeStatus = diagnostics?.runtime?.snapshot?.status || diagnostics?.runtime?.status;
  $('#diagnostics-runtime-status').textContent = typeof runtimeStatus === 'string' ? runtimeNames[runtimeStatus] || runtimeStatus : runtimeStatus?.phase ? '本机服务：' + (runtimeNames[runtimeStatus.phase] || runtimeStatus.phase) : '';
  const select = $('#diagnostics-log-file'), previous = select.value;
  select.replaceChildren(...(diagnostics?.logs || []).map(log => { const option = node('option', '', log.name); option.value = log.name; return option; }));
  if ((diagnostics?.logs || []).some(log => log.name === previous)) select.value = previous;
  else if (diagnostics?.logs?.some(log => log.text)) select.value = diagnostics.logs.find(log => log.text).name;
  select.disabled = !(diagnostics?.logs || []).length;
  renderRuntimeLog(); selects.refresh();
  const warnings = diagnostics?.warnings || [];
  $('#diagnostics-warnings').hidden = !warnings.length;
  $('#diagnostics-warning-list').replaceChildren(...warnings.map(warning => node('li', '', typeof warning === 'string' ? warning : warning.message || warning.reason || '记录无法读取')));
  updateDiagnosticActions();
}
async function loadDiagnostics({ quiet = false } = {}) {
  if (diagnosticsLoading) return;
  diagnosticsLoading = true; diagnosticsLoadedAt = Date.now(); updateDiagnosticActions();
  if (!quiet) { diagnosticError(); $('#diagnostics-status').textContent = '正在读取日志…'; }
  try {
    diagnostics = await api('/api/diagnostics', 'GET', undefined, { timeoutMs: 30_000 });
    diagnosticsLoadedAt = Date.now(); diagnosticError(); renderDiagnostics();
    $('#diagnostics-status').textContent = [taskBusy() ? '安装进行中，日志会自动更新。' : '', diagnostics.timeline?.length > 200 ? '显示最近 200 条，完整记录可导出。' : ''].filter(Boolean).join(' ');
  } catch (error) { diagnosticError('无法读取日志：' + error.message); $('#diagnostics-status').textContent = diagnostics ? '保留上次读取的记录。' : ''; }
  finally { diagnosticsLoading = false; updateDiagnosticActions(); }
}
function openDiagnostics() {
  const panel = $('#diagnostics-panel'); panel.hidden = false; panel.open = true;
  panel.scrollIntoView({ block: 'start', behavior: 'smooth' });
  void loadDiagnostics();
}
async function exportDiagnostics() {
  if (diagnosticsExporting) return;
  const panel = $('#diagnostics-panel'); panel.hidden = false; panel.open = true;
  diagnosticsExporting = true; diagnosticError(); updateDiagnosticActions();
  $('#diagnostics-status').textContent = '正在导出诊断…';
  try {
    const response = await fetch('/api/diagnostics/export', { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(30_000) });
    if (!response.ok) { const error = await response.json().catch(() => ({})); throw new Error(error.error || '请求失败，请重试。'); }
    const url = URL.createObjectURL(await response.blob()), link = node('a');
    link.href = url; link.download = 'qp-tunnel-diagnostics-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
    document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    $('#diagnostics-status').textContent = '诊断文件已导出。';
  } catch (error) { diagnosticError('导出失败：' + error.message); $('#diagnostics-status').textContent = ''; panel.scrollIntoView({ block: 'start', behavior: 'smooth' }); }
  finally { diagnosticsExporting = false; updateDiagnosticActions(); }
}
function managementUrl(profile) {
  try {
    const url = new URL(profile?.access?.publicBaseUrl);
    return url.protocol === 'https:' && !url.username && !url.password ? new URL('/admin/', url).href : '';
  } catch { return ''; }
}
function deploymentConnections(profile) {
  if (!managementUrl(profile)) return { rows: [], guidance: '' };
  const { internal, domestic, network, access } = profile, origin = new URL(access.publicBaseUrl);
  const endpoint = (host, port) => (host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host) + ':' + port;
  const httpsPort = Number(origin.port || 443), site = network.site;
  const rows = [
    { name: 'HTTPS 管理入口', scope: '公网 · TCP', route: endpoint(origin.hostname, httpsPort) + ' → ' + endpoint(network.internalAddress, internal.ports.identity), note: 'Domestic 转发至 Internal 身份服务。' },
    { name: '本机 API', scope: '非公网 · TCP', route: endpoint('127.0.0.1', internal.ports.api), note: '仅本机回环监听，不直接发布。' },
    { name: '本机数据库', scope: '非公网 · TCP', route: endpoint('127.0.0.1', internal.database.port), note: '仅本机回环监听，不直接发布。' },
    { name: 'SSH 控制', scope: '公网 · TCP', route: endpoint(domestic.ssh.host, domestic.ssh.port), note: '用于部署与管理，限制为可信管理来源。' },
    { name: '设备连接入口', scope: '公网 · UDP', route: endpoint(network.endpoint.host, network.endpoint.port), note: '设备通过此端口连接公网服务器。' }
  ];
  const publicPorts = ['TCP ' + httpsPort, 'TCP ' + domestic.ssh.port, 'UDP ' + network.endpoint.port];
  if (access.tls.mode === 'letsencrypt') { rows.push({ name: 'HTTP / 自动证书', scope: '公网 · TCP', route: endpoint(origin.hostname, 80), note: '用于证书签发与自动续期，其他请求跳转 HTTPS。' }); publicPorts.push('TCP 80'); }
  if (site?.driver === 'openvpn') {
    rows.push({ name: '兼容连接入口', scope: '公网 · ' + site.transport.toUpperCase(), route: endpoint(network.endpoint.host, site.port), note: '本机主动连接公网服务器，其他设备使用设备连接入口。' });
    publicPorts.push(site.transport.toUpperCase() + ' ' + site.port);
  }
  rows.push({ name: '内网 DNS', scope: '非公网 · TCP / UDP', route: endpoint(access.dns.server, 53) + ' → ' + endpoint(network.internalAddress, internal.ports.dns), note: internal.ports.dns === 53 ? '仅经 H2I 隧道访问，未向公网开放 53。' : '由 Domestic 转换端口；仅经 H2I 隧道访问，未向公网开放 53。' });
  return { rows, guidance: '云安全组需放行公网 ' + [...new Set(publicPorts)].join('、') + '；SSH 仅允许可信管理来源。有 TUN 代理时还需核对站点回源路由。此表是配置对照，不代表端口已连通。' };
}
function renderOverviewConnections() {
  const saved = state?.profile, url = managementUrl(saved), connections = deploymentConnections(saved);
  $('#public-entry').textContent = url;
  if (url) $('#public-entry').href = url; else $('#public-entry').removeAttribute('href');
  $('#copy-entry').disabled = !url;
  $('#port-mappings').replaceChildren(...connections.rows.map(item => {
    const row = node('div'), title = node('dt', '', item.name), value = node('dd');
    title.append(node('span', 'port-scope', item.scope));
    value.append(node('code', '', item.route), node('small', '', item.note)); row.append(title, value); return row;
  }));
  $('#public-port-guidance').textContent = connections.guidance;
}
async function copyManagementUrl() {
  const url = managementUrl(state?.profile);
  if (!url) return;
  try { await navigator.clipboard.writeText(url); notice('管理地址已复制。', 'success'); }
  catch { notice('无法访问剪贴板，请选中地址复制。', 'error'); }
}
function siteHealthPresentation(health, now = Date.now()) {
  const checked = Date.parse(health?.checkedAt || ''), age = now - checked;
  const dated = Number.isFinite(checked) && age >= 0;
  const fresh = dated && age < 60_000 && health?.stale !== true;
  const checkedText = dated ? '最近检查：' + new Date(checked).toLocaleString() + (fresh ? '' : ' · 结果已过期') : '尚无检查结果';
  if (health?.status === 'healthy' && fresh) return { label: '检查通过', state: 'healthy', ready: true, checkedText,
    message: '最近一次入口连接检查通过。公网访问还需在另一网络打开已发布的服务验证。' };
  if (health?.status === 'failed' && fresh) return { label: '检查未通过', state: 'failed', ready: false, checkedText,
    message: health.message || '入口连接检查未通过，请查看安装与运行记录。' };
  return { label: '待确认', state: 'unknown', ready: false, checkedText,
    message: dated ? '上次检查结果已过期，目前无法确认连接是否可用。请查看安装与运行记录。' : '连接状态尚未确认。请在安装与运行记录中核对服务，或打开已发布的服务验证。' };
}
function update() {
  if (!profileBase) return;
  features.update(state, view);
  renderFormState();
  const profile = readProfile(), install = workflow(), phase = install?.phase || 'idle', locked = busy() || !connected || Boolean(state?.taskError);
  const runtime = state?.runtime, ready = isSaved() && state?.installation?.status?.profileMatches !== false && serviceReady(), settingsLock = configurationLock(), inspectionRequired = runtimeInspectionRequired(), serviceStopped = completedServiceStopped();
  if ((adminTokenValue || adminTokenLoading) && (!connected || adminTokenRevision !== state?.revision || adminTokenValue && Date.now() >= adminTokenExpiresAt)) clearAdminToken();
  $('#reveal-admin-token').disabled = locked || !hasRuntimeReference();
  $('#reveal-admin-token').textContent = adminTokenLoading ? '正在读取…' : '授权查看';
  $('#load-local-services').disabled = locked || localServicesLoading || !hasRuntimeReference();
  $('#load-local-services').textContent = localServicesLoading ? '正在读取配置…' : elevationStatus()?.available && !elevationStatus()?.elevated ? '授权核对并编辑' : '核对实时状态';
  if (!hasRuntimeReference()) $('#local-services-status').textContent = '请先准备并启动本机服务，再管理转发端口。';
  $('#load-admin-account').disabled = locked || adminLoading || !hasRuntimeReference();
  $('#load-admin-account').textContent = adminLoading ? '正在读取…' : elevationStatus()?.available && !elevationStatus()?.elevated ? '授权读取账号' : '读取账号信息';
  $('#admin-reset-submit').disabled = locked || !adminInfo;
  $('#admin-new-password').disabled = locked || !adminInfo; $('#admin-new-password-confirm').disabled = locked || !adminInfo;
  if (adminInfo && adminInfo.expectedRevision !== state?.revision) { adminInfo = null; $('#local-admin-details').hidden = true; $('#admin-password-reset').hidden = true; $('#admin-new-password').value = ''; $('#admin-new-password-confirm').value = ''; $('#local-admin-status').textContent = '配置已变化，请重新读取实际账号。'; }
  if (localServices && localServicesProfile !== JSON.stringify(state?.profile)) { localServices.destroy(); localServices = null; $('#local-services-access').hidden = false; $('#local-services-status').textContent = '部署已变化，正在读取对应服务。'; }
  const upgrade = runtime?.gatewayUpgrade;
  const upgradeTask = state?.tasks?.find(task => task.kind === 'runtime' && task.scope === 'upgrade-gateway' && task.profileDigest === runtime?.status?.profileDigest);
  $('#gateway-upgrade').disabled = locked || !upgrade?.available;
  $('#gateway-upgrade-status').textContent = gatewayUpgrading ? '正在提交组件更新…' : upgradeTask && ['queued', 'running'].includes(upgradeTask.status) ? '组件正在更新，实际进度见下方日志与诊断。' : upgradeTask?.status === 'failed' ? upgradeTask.error : upgradeTask?.status === 'completed' ? '网关组件已完成更新。' : upgrade?.reason || (upgrade?.available ? '更新会短暂重启 QP Tunnel 后台服务，不会停止业务进程。' : '当前安装尚不支持此更新入口。');
  $('#draft-status').textContent = setupFailed ? setupValues().draft ? '草稿未保存' : '向导偏好未保存' : setupSaving ? '正在保存草稿…' : isSaved() ? '配置已保存' : JSON.stringify(setupValues()) === setupSignature ? '草稿已保存' : '等待保存草稿';
  const hasHistory = Boolean(state?.profile || state?.setup?.draft?.domestic?.ssh.host || workflow()?.taskId);
  $('#setup-history').hidden = !hasHistory || view !== 'setup';
  $('#setup-history-label').textContent = taskBusy() ? '安装正在进行' : state?.runtime?.service?.status?.installed ? '已有安装记录' : ['failed', 'blocked', 'interrupted'].includes(phase) ? '上次安装尚未完成' : '已保留设置和进度';
  $('#resume-setup').hidden = view === 'setup'; $('#resume-setup').disabled = locked;
  $('#restart-setup').disabled = locked || setupConflict;
  $('#settings-lock').textContent = settingsLock; $('#settings-lock').hidden = !settingsLock;
  $('#continue-button').disabled = locked || Boolean(settingsLock); $('#continue-button').textContent = submitting && step === 0 ? '正在保存…' : view === 'advanced' ? '保存设置' : '继续 →';
  $('#continue-button').hidden = Boolean(settingsLock || view !== 'advanced' && hostKey && !hostKey.trusted && !hostKey.changed && !hostKey.change && !hostKey.revoked);
  $('#review-installation').hidden = !settingsLock || view !== 'setup'; $('#review-installation').disabled = locked;
  $('#discard-settings').hidden = view !== 'advanced' || !state?.profile || isSaved(); $('#discard-settings').disabled = locked;
  $('#import-button').disabled = locked || Boolean(settingsLock);
  $('#host-key-panel').hidden = Boolean(settingsLock || view === 'advanced' || !hostKey || hostKey.trusted);
  $('#trust-host').disabled = locked || Boolean(settingsLock) || !hostKey?.fingerprint || Boolean(hostKey.revoked || hostKey.changed || hostKey.change);
  $('#edit-button').disabled = busy();
  $('#edit-button').textContent = settingsLock ? '查看配置' : '← 修改配置';
  const credentialEditable = canEditSshCredential();
  for (const control of form.elements) if (control.name || ['ssh-auth', 'site-driver', 'openvpn-port', 'openvpn-transport', 'admin-password', 'ssh-password'].includes(control.id)) {
    const credential = credentialEditable && (control.id === 'ssh-password' || control.id === 'ssh-auth' && !state?.profile?.domestic.ssh.identityFile);
    control.disabled = Boolean(settingsLock && !credential || state?.installation?.status?.busy || state?.runtime?.status?.busy || submitting);
  }
  for (const item of document.querySelectorAll('[data-step]')) item.disabled = Number(item.dataset.step) === 1 ? !isSaved() : Number(item.dataset.step) === 2 ? !ready : false;
  const caps = state?.capabilities || {};
  $('#ssh-auth option[value=password]').disabled = !caps.sshPassword;
  $('#ssh-auth option[value=key]').disabled = Boolean(settingsLock && !state?.profile?.domestic.ssh.identityFile);
  $('#site-driver option[value=openvpn]').disabled = !caps.siteOpenvpn;
  $('#install-server').textContent = profile.domestic.ssh.host || '公网服务器';
  $('#install-local').textContent = names[profile.internal.os] || '这台电脑';
  const stages = install?.stages?.length ? install.stages : ['检查本机', '连接公网服务器', '准备本机服务', '部署站点网络', '启动后台服务'].map((title, index) => ({ id: String(index), title, status: 'pending' }));
  const current = stages.find(stage => stage.status === 'running');
  $('#install-status').textContent = current?.title || (phase === 'completed' && !ready ? inspectionRequired ? '安装已完成，待授权核对状态' : serviceStopped ? '安装已完成，服务已停止' : '安装已完成，状态待核对' : phaseNames[phase]) || '状态待确认';
  $('.installation-status').dataset.state = phase;
  const statusIcon = $('#install-status-icon');
  const iconState = ['running', 'queued'].includes(phase) ? 'running' : phase === 'completed' && ready ? 'complete' : ['failed', 'blocked', 'interrupted'].includes(phase) || phase === 'completed' && !ready ? 'warning' : 'ready';
  if (statusIcon.dataset.state !== iconState) {
    statusIcon.dataset.state = iconState;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    svg.setAttribute('viewBox', '0 0 24 24');
    path.setAttribute('d', { ready: 'M12 3v11m-4-4 4 4 4-4M5 15v5h14v-5', running: 'M12 3v10m-4-4 4 4 4-4', complete: 'm5 12 4 4L19 6', warning: 'M12 4v9m0 4v1' }[iconState]);
    svg.append(path);
    if (iconState === 'running') { const base = document.createElementNS('http://www.w3.org/2000/svg', 'path'); base.setAttribute('d', 'M5 15v5h14v-5'); svg.append(base); }
    statusIcon.replaceChildren(svg);
  }
  $('#install-detail').textContent = !isSaved() ? '配置已修改，请返回上一步保存并核对。此前的安装结果不适用于这份配置。' : phase === 'completed' ? ready ? '后台服务已启动。' : inspectionRequired ? '下方勾选是此配置的安装记录。当前运行状态需授权核对，不会重新安装。' : serviceStopped ? '后台服务已停止，可以启动已有服务。' : '下方勾选是此配置的安装记录，目前无法确认运行状态。请刷新状态或查看运行日志。' : phase === 'interrupted' ? '上次安装已停止，请核对结果后重试。' : phase === 'running' || phase === 'queued' ? '进度会自动更新。' : phase === 'idle' ? '安装公网入口、隧道和本机后台服务。' : '处理下方问题后可以重试。';
  const stageList = $('#install-stages'); stageList.replaceChildren();
  for (const [index, stage] of stages.entries()) {
    const row = node('li'); row.dataset.status = stage.status;
    row.append(node('span', 'stage-mark', ['completed', 'skipped'].includes(stage.status) ? '✓' : ['failed', 'blocked'].includes(stage.status) ? '!' : String(index + 1)));
    const text = node('div'); text.append(node('strong', '', stage.title));
    const detail = stage.details?.find?.(item => ['running', 'failed', 'unknown'].includes(item.status));
    if (stage.message || detail?.title) text.append(node('small', '', stage.message || detail.title));
    row.append(text); stageList.append(row);
  }
  $('#install-progress').value = stages.length ? Math.round(stages.filter(stage => ['completed', 'skipped'].includes(stage.status)).length / stages.length * 100) : 0;
  const error = install?.error || (phase === 'completed' && !ready && runtime?.status?.inspectionCode !== 'authorization-required' ? runtime?.status?.error : '') || (phase === 'idle' ? state?.installation?.capabilities?.reason : '') || '';
  $('#install-error').textContent = error; $('#install-error').hidden = !error;
  const checks = stages.flatMap(stage => stage.checks || []).filter(check => check.status === 'blocked' || check.status === 'warning' && check.id === 'privilege');
  $('#install-checks').replaceChildren(...checks.map(check => { const line = node('p', 'check-result', check.message || check.id); line.dataset.status = check.status; return line; }));
  const started = Date.parse(install?.startedAt || ''), end = install?.busy ? Date.now() : Date.parse(install?.updatedAt || '');
  const seconds = Number.isFinite(started) && Number.isFinite(end) ? Math.max(0, Math.floor((end - started) / 1000)) : null;
  $('#elapsed').textContent = seconds === null ? '' : '已用时 ' + Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒';
  $('#install-button').textContent = elevating || elevationStatus()?.requesting ? '等待授权并启动组件…' : install?.busy || submitting ? phase === 'completed' ? '正在核对…' : '安装中…' : phase === 'completed' ? inspectionRequired ? '授权核对状态' : serviceStopped ? '启动后台服务' : '刷新状态' : ['failed', 'blocked', 'interrupted'].includes(phase) ? '重试安装' : elevationStatus()?.available && !elevationStatus().elevated ? '授权并安装' : '开始安装';
  $('#install-button').disabled = locked || (phase === 'completed' ? serviceStopped && !runtime?.capabilities?.start : !isSaved() || !state?.installation?.capabilities?.start);
  $('#install-button').hidden = phase === 'completed' && ready;
  $('#connect-step-button').hidden = !ready; $('#connect-step-button').disabled = !connected;
  $('#install-permission').hidden = phase !== 'idle' || !elevationStatus()?.available || elevationStatus().elevated;
  $('#install-permission').textContent = elevationPrompt();
  $('#local-check').disabled = locked || !isSaved(); $('#domestic-check').disabled = locked || !isSaved();
  $('#runtime-prepare').disabled = locked || !isSaved() || !runtime?.capabilities?.prepare;
  $('#runtime-start').disabled = locked || !runtime?.capabilities?.start;
  $('#runtime-stop').disabled = locked || !runtime?.capabilities?.stop;
  $('#runtime-status').textContent = runtimeNames[runtime?.status?.phase] || runtime?.capabilities?.reason || '状态待确认';
  // Overview always describes the saved deployment, never an unsaved settings draft.
  const deployed = state?.profile, actualPrepared = savedRuntimePrepared();
  const actualReady = serviceReady();
  const actualNetwork = actualPrepared && runtime?.network?.status?.phase === 'completed';
  $('#overview-empty').hidden = Boolean(deployed); $('#overview-content').hidden = !deployed;
  renderOverviewConnections();
  if (view === 'topology') updateTopology();
  $('#service-badge').textContent = !deployed ? '尚未设置' : !connected ? '连接已断开' : actualReady ? '服务运行中' : '状态待确认';
  $('#service-status').textContent = !connected ? '无法确认' : runtime?.service?.status?.ready ? '常驻运行中' : actualReady ? '临时运行中' : runtimeNames[runtime?.status?.phase] || '待确认';
  $('#service-status').dataset.ready = String(connected && actualReady);
  const health = runtime?.network?.status?.health;
  const healthView = siteHealthPresentation(health), confirmed = connected && actualNetwork && actualReady && !inspectionRequired;
  $('#network-status').textContent = !connected ? '无法确认' : inspectionRequired || !actualReady ? '待确认' : !actualNetwork ? '未完成' : health ? healthView.label : '已配置';
  $('#network-status').dataset.health = confirmed ? healthView.state : 'unknown';
  $('#network-status').dataset.ready = String(confirmed && healthView.ready);
  $('#connection-readiness').className = 'notice' + (confirmed && healthView.state === 'failed' ? ' notice--error' : '');
  $('#connection-readiness').textContent = !connected ? '控制台连接中断，暂时无法确认服务状态。' : inspectionRequired ? '请在安装页面授权核对已有服务的运行状态。' : !actualNetwork ? '连接通道尚未配置完成，请继续安装。' : !actualReady ? '后台服务尚未就绪，请查看安装与运行记录。' : healthView.message;
  $('#connection-checked-at').textContent = healthView.checkedText;
  $('#connection-checked-at').hidden = !connected || inspectionRequired || !actualNetwork;
  for (const id of ['#client-profile', '#advanced-client-profile']) {
    $(id).disabled = locked || !canExportClientProfile();
    $(id).textContent = clientExporting ? '正在导出…' : inspectionRequired ? '授权导出连接资料' : '导出连接资料';
  }
  selects.refresh();
}
function renderTasks() {
  const tasks = state?.tasks || [], signature = JSON.stringify(tasks);
  if (signature === lastTasks) return; lastTasks = signature;
  const container = $('#tasks'), opened = new Set([...container.querySelectorAll('details[open]')].map(item => item.dataset.id)); container.replaceChildren();
  if (!tasks.length) { container.append(node('p', 'muted', '暂无记录')); return; }
  for (const task of tasks.slice(0, 12)) {
    const item = node('details', 'task'); item.dataset.id = task.taskId; item.open = opened.has(task.taskId);
    const title = task.kind === 'installation' ? '安装服务' : ({ local: '本机检查', domestic: 'SSH 检查', prepare: '准备本机', start: '启动服务', stop: '停止服务', 'deploy-network': '站点网络', 'install-service': '常驻服务', 'upgrade-gateway': '更新网关组件' })[task.scope] || task.scope;
    const summary = node('summary'); summary.append(node('strong', '', title), node('time', 'task-time', logTime(task.createdAt)), node('span', '', ({ completed: '完成', running: '执行中', queued: '等待', failed: '失败', blocked: '未通过', interrupted: '已中断' })[task.status] || task.status)); item.append(summary);
    if (task.error) item.append(node('p', 'error', task.error));
    const checks = task.result?.checks || task.progress?.stages?.flatMap(stage => stage.checks || []) || [];
    for (const check of checks) item.append(node('p', check.status === 'blocked' ? 'error' : '', check.message || check.id));
    item.append(node('p', '', new Date(task.createdAt).toLocaleString())); container.append(item);
  }
}
async function refresh() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const oldPhase = workflow()?.phase, wasReady = serviceReady(); state = await api('/api/state'); setConnected(true); showInstance(state.instance);
    if (initialized && configurationLock() && state.profile && (!isSaved() || revision !== state.revision)) {
      restoring = true;
      revision = state.revision; savedSignature = JSON.stringify(state.profile); fillProfile(state.profile, { preserveAuth: true });
      if (state.profile.domestic.ssh.identityFile) $('#ssh-auth').value = 'key';
      restoring = false;
    }
    reconcileSetup(state.setup);
    $('#task-error').textContent = state.taskError || ''; $('#task-error').hidden = !state.taskError;
    if (state.installation?.status?.taskId) {
      const pending = readPending();
      if (pending && state.tasks?.some(task => task.requestId === pending.requestId)) storage.remove(installKey);
    }
    update(); renderTasks(); updateDiagnosticActions();
    if (initialized && ['services', 'topology'].includes(view) && !localServices && !localServicesLoading) void openLocalServices({ authorize: false });
    if (initialized && view === 'setup' && step === 1 && (oldPhase !== 'completed' || !wasReady) && workflow()?.phase === 'completed' && serviceReady()) setView('overview');
    if (initialized && !setupFailed) scheduleSetup();
    return state;
  })();
  try { return await refreshing; } finally { refreshing = null; }
}
async function save() {
  if (!validate()) return false;
  await flushSetup();
  if (isSaved()) return true;
  const profile = readProfile(), signature = JSON.stringify(profile);
  const saved = await api('/api/profile', 'PUT', { profile, expectedRevision: revision });
  revision = saved.revision; savedSignature = JSON.stringify(saved.profile);
  if (JSON.stringify(readProfile()) === signature) fillProfile(saved.profile, { preserveAuth: true });
  else profileBase = saved.profile;
  await refresh(); updateForm();
  return isSaved();
}
async function checkHost() {
  if (!state?.capabilities?.sshHostKey) return true;
  hostKey = await api('/api/ssh/host-key', 'POST', { expectedRevision: revision });
  $('#host-key-panel').hidden = Boolean(hostKey.trusted);
  if (hostKey.trusted) return true;
  $('#host-key-heading').textContent = hostKey.revoked ? '服务器密钥已撤销' : hostKey.change || hostKey.changed ? '服务器身份已变化' : '确认服务器身份';
  $('#host-key-fingerprint').textContent = hostKey.fingerprint || '';
  $('#host-key-detail').textContent = (hostKey.revoked ? '此密钥已被撤销，不能继续连接。' : hostKey.change || hostKey.changed ? '与已有记录不同。请先核实变更，再更新 known_hosts 文件。' : '请与服务器提供方核对指纹，再信任此服务器。') + (hostKey.algorithm ? ' ' + hostKey.algorithm : '');
  $('#trust-host').disabled = !hostKey.fingerprint || hostKey.revoked || hostKey.change || hostKey.changed;
  return false;
}
function readPending() { try { return JSON.parse(storage.get(installKey)); } catch { storage.remove(installKey); return null; } }

form.addEventListener('input', event => {
  if ($('#message').classList.contains('notice--success')) notice();
  if (event.target.name) { event.target.removeAttribute('aria-invalid'); hostKey = null; $('#host-key-panel').hidden = true; if (event.target.name === 'domestic.ssh.host') syncHost(); }
  if (event.target.name || ['ssh-auth', 'site-driver', 'openvpn-port', 'openvpn-transport', 'admin-account'].includes(event.target.id)) updateForm();
});
form.addEventListener('change', event => { if (event.target.name || ['ssh-auth', 'site-driver', 'openvpn-transport'].includes(event.target.id)) updateForm(); });
form.addEventListener('submit', async event => {
  event.preventDefault(); if (busy() || !connected || configurationLock() || !validate(view !== 'advanced')) return;
  submitting = true; notice(); update();
  try {
    if (await save()) {
      await saveSshCredential();
      if (view === 'advanced') notice('设置已保存，继续安装时使用。', 'success');
      else if (await checkHost()) setStep(1);
      await flushSetup();
    }
  } catch (error) { showError(error); } finally { submitting = false; update(); }
});
$('#trust-host').addEventListener('click', async () => {
  if (!hostKey?.fingerprint || submitting || !isSaved()) return;
  submitting = true; update();
  try {
    await flushSetup({ force: true });
    await api('/api/ssh/trust', 'POST', { expectedRevision: revision, fingerprint: hostKey.fingerprint });
    const latest = await refresh(); revision = latest.revision; savedSignature = JSON.stringify(latest.profile); fillProfile(latest.profile, { preserveAuth: true }); $('#host-key-panel').hidden = true; hostKey = null; setStep(1); await flushSetup();
  } catch (error) { showError(error); } finally { submitting = false; update(); }
});
$('#install-button').addEventListener('click', async () => {
  if (busy() || !connected) return;
  if (workflow()?.phase === 'completed') {
    if (completedServiceStopped()) { $('#runtime-start').click(); return; }
    submitting = true; notice(); update();
    try { if (runtimeInspectionRequired()) await ensureElevation({ purpose: 'inspection' }); else await refresh(); }
    catch (error) { showError(error); }
    finally { submitting = false; update(); }
    return;
  }
  if (!isSaved()) return;
  const runtimeStatus = state?.runtime?.status, elevation = elevationStatus();
  const recoverPrepared = runtimeStatus?.phase === 'unknown' && runtimeStatus.profileRevision === revision
    && runtimeStatus.deploymentId === state?.profile?.deploymentId && elevation?.available && !elevation.elevated;
  if (recoverPrepared) {
    if (!validate(false)) return;
    submitting = true; notice(); update();
    try { await flushSetup({ force: true }); await ensureElevation(); }
    catch (error) { showError(error); return; }
    finally { submitting = false; updateForm(); }
    if (busy() || !connected || !isSaved()) return;
  }
  const signature = JSON.stringify({ revision, profile: readProfile(), adminAccount: $('#admin-account').value.trim(), auth: $('#ssh-auth').value });
  let pending = readPending(); if (pending?.signature !== signature) pending = null;
  if ((!pending || recoverPrepared) && !validate(true)) return;
  pending ??= { signature, requestId: crypto.randomUUID(), adminAccount: $('#admin-account').value.trim() || 'admin' };
  storage.set(installKey, JSON.stringify(pending));
  const payload = { expectedRevision: revision, requestId: pending.requestId, adminAccount: pending.adminAccount || $('#admin-account').value.trim() || 'admin', ...sshCredentials() };
  if (!prepared()) payload.adminPassword = $('#admin-password').value;
  submitting = true; notice(); update();
  try {
    await flushSetup({ force: true });
    await saveSshCredential();
    await ensureElevation();
    const request = api('/api/install', 'POST', payload);
    $('#admin-password').value = ''; $('#ssh-password').value = ''; payload.adminPassword = ''; payload.sshPassword = '';
    await request; storage.remove(installKey); await refresh();
  } catch (error) { if (error.status && error.status < 500) storage.remove(installKey); showError(error); }
  finally { payload.adminPassword = ''; payload.sshPassword = ''; elevating = false; submitting = false; updateForm(); }
});
$('#edit-button').addEventListener('click', () => setStep(0));
$('#connect-step-button').addEventListener('click', () => setStep(2));
$('#back-install').addEventListener('click', () => setStep(1));
$('#edit-settings').addEventListener('click', () => setView('advanced'));
$('#begin-setup').addEventListener('click', () => setStep(0));
$('#review-installation').addEventListener('click', () => setStep(1));
$('#resume-setup').addEventListener('click', () => setStep(isSaved() ? Math.max(setupStep, workflow()?.taskId || state?.runtime?.status?.prepared ? 1 : 0) : 0));
$('#restart-setup').addEventListener('click', async () => {
  if (busy() || !connected || setupConflict) return;
  submitting = true; update();
  try {
    await flushSetup();
    const saved = await api('/api/setup/restart', 'POST', { expectedRevision: setupRevision, expectedProfileRevision: revision });
    restoring = true; acceptSetup(saved);
    credentialChoice = saved.rememberSshPassword !== false;
    fillProfile(state.profile || saved.draft || profileBase);
    $('#ssh-auth').value = saved.auth; $('#admin-account').value = saved.adminAccount;
    $('#ssh-password').value = ''; $('#admin-password').value = ''; hostKey = null; storage.remove(installKey);
    setStep(0); restoring = false; updateForm();
    notice(state?.runtime?.service?.status?.installed ? '已回到第一步。服务继续运行，当前配置可查看；运行配置变更需维护流程。' : '已回到第一步，保留已有配置。');
  } catch (error) { showError(error); } finally { restoring = false; submitting = false; update(); }
});
$('#retry-setup-save').addEventListener('click', () => { void flushSetup().catch(() => {}); });
$('#remember-ssh-password').addEventListener('change', () => { credentialChoice = $('#remember-ssh-password').checked; scheduleSetup(); update(); });
$('#clear-ssh-password').addEventListener('click', async () => {
  if (busy() || !connected || !state?.sshCredential?.clearable) return;
  submitting = true; update();
  try { await api('/api/ssh/credential', 'POST', { expectedRevision: revision, remember: false }); $('#ssh-password').value = ''; await refresh(); notice('已清除保存的 SSH 密码。'); }
  catch (error) { showError(error); } finally { submitting = false; update(); }
});
$('#reload-setup').addEventListener('click', () => location.reload());
$('#discard-settings').addEventListener('click', () => { if (!busy() && state?.profile) { fillProfile(state.profile, { preserveAuth: true }); $('#ssh-password').value = ''; $('#admin-password').value = ''; updateForm(); notice(); } });
for (const button of document.querySelectorAll('.primary-nav [data-view]')) button.addEventListener('click', () => setView(button.dataset.view));
for (const button of document.querySelectorAll('[data-topology-view]')) button.addEventListener('click', () => setView(button.dataset.topologyView));
$('#load-local-services').addEventListener('click', () => { void openLocalServices({ authorize: true }).catch(showError); });
$('#load-admin-account').addEventListener('click', () => { void loadAdminAccount(); });
$('#admin-password-reset-form').addEventListener('submit', resetAdminPassword);
$('#reveal-admin-token').addEventListener('click', () => { void revealAdminToken(); });
$('#copy-admin-token').addEventListener('click', () => { void copyAdminToken(); });
$('#hide-admin-token').addEventListener('click', () => clearAdminToken());
$('#admin-token-panel').addEventListener('toggle', () => { if (!$('#admin-token-panel').open) clearAdminToken(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) clearAdminToken(); });
$('#gateway-upgrade').addEventListener('click', upgradeGateway);
window.addEventListener('pagehide', () => { clearAdminToken(); localServices?.destroy(); $('#admin-new-password').value = ''; $('#admin-new-password-confirm').value = ''; });
if (typeof window.qpjoyDesktop?.openWebConsole === 'function') {
  $('#open-web-console').hidden = false;
  $('#open-web-console').addEventListener('click', async () => { try { await window.qpjoyDesktop.openWebConsole(); } catch { notice('无法打开浏览器，请从应用菜单重试。', 'error'); } });
}
for (const button of document.querySelectorAll('[data-step]')) button.addEventListener('click', () => { if (!button.disabled) setStep(Number(button.dataset.step)); });
$('#import-button').addEventListener('click', () => $('#import-file').click());
$('#import-file').addEventListener('change', async event => {
  try { const file = event.target.files[0]; if (!file) return; if (file.size > 128 * 1024) throw new Error('配置文件过大。'); const profile = JSON.parse(await file.text()); await api('/api/plan', 'POST', { profile }); fillProfile(profile); notice('配置已导入，尚未保存。'); }
  catch (error) { showError(error); } finally { event.target.value = ''; }
});
$('#export-button').addEventListener('click', async () => { try { if (!validate()) return; const profile = readProfile(); await api('/api/plan', 'POST', { profile }); download(profile.deploymentId + '.json', profile); } catch (error) { showError(error); } });
for (const button of document.querySelectorAll('[data-view-logs]')) button.addEventListener('click', openDiagnostics);
for (const button of document.querySelectorAll('[data-export-diagnostics]')) button.addEventListener('click', () => { void exportDiagnostics(); });
$('#diagnostics-refresh').addEventListener('click', () => { void loadDiagnostics(); });
$('#diagnostics-authorize').addEventListener('click', async () => {
  if (!canAuthorizeDiagnostics() || diagnosticsAuthorizing || diagnosticsLoading) return;
  diagnosticsAuthorizing = true; diagnosticError(); updateDiagnosticActions();
  try { await ensureElevation({ purpose: 'logs' }); await loadDiagnostics(); }
  catch (error) { notice(); diagnosticError(error.message || '授权未完成，请重试。'); $('#diagnostics-status').textContent = '保留原有记录，可重新授权读取。'; }
  finally { diagnosticsAuthorizing = false; updateDiagnosticActions(); }
});
$('#diagnostics-log-file').addEventListener('change', renderRuntimeLog);
for (const button of document.querySelectorAll('[data-log-tab]')) {
  button.addEventListener('click', () => {
    diagnosticsTab = button.dataset.logTab;
    for (const tab of document.querySelectorAll('[data-log-tab]')) { const selected = tab === button; tab.setAttribute('aria-selected', String(selected)); tab.tabIndex = selected ? 0 : -1; $('#diagnostics-' + tab.dataset.logTab).hidden = !selected; }
  });
  button.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const target = event.key === 'Home' ? $('#diagnostics-installation-tab') : event.key === 'End' ? $('#diagnostics-runtime-tab') : document.querySelector('[data-log-tab]:not([aria-selected="true"])');
    target.click(); target.focus();
  });
}
$('#diagnostics-copy').addEventListener('click', async () => {
  const file = (diagnostics?.logs || []).find(log => log.name === $('#diagnostics-log-file').value);
  const text = diagnosticsTab === 'installation' ? diagnosticEntries().map(diagnosticLine).join('\n') : [file?.name, file?.reason, file?.text].filter(Boolean).join('\n');
  try { await navigator.clipboard.writeText(text); diagnosticError(); $('#diagnostics-status').textContent = '日志已复制。'; }
  catch { diagnosticError('无法访问剪贴板，请选中日志复制或导出诊断。'); }
});
for (const id of ['#client-profile', '#advanced-client-profile']) $(id).addEventListener('click', () => { void exportClientProfile(); });
$('#copy-entry').addEventListener('click', copyManagementUrl);
for (const scope of ['local', 'domestic']) $('#' + scope + '-check').addEventListener('click', async () => {
  if (busy() || !isSaved()) return;
  const password=scope==='domestic'&&$('#ssh-auth').value==='password';
  if(password&&!sshPasswordAvailable()){setStep(0);notice('请输入 SSH 密码。','error');$('#ssh-password').focus();return;}
  const payload={profile:readProfile(),scope,requestId:crypto.randomUUID(),...(password?sshCredentials():{})};
  submitting = true; update();
  try { await flushSetup(); if(password)await saveSshCredential(); const request=api('/api/preflight','POST',payload);if(password)$('#ssh-password').value='';payload.sshPassword='';await request; $('#tasks').closest('details').open = true; await refresh(); }
  catch (error) { showError(error); } finally { payload.sshPassword='';submitting = false; update(); }
});
for (const action of ['prepare', 'start', 'stop']) $('#runtime-' + action).addEventListener('click', async () => {
  if (busy() || !connected || action === 'prepare' && !validate(true)) return;
  const payload = { expectedRevision: revision, requestId: crypto.randomUUID() };
  if (action === 'prepare') { payload.adminAccount = $('#admin-account').value.trim(); payload.adminPassword = $('#admin-password').value; }
  submitting = true; update();
  try { await flushSetup(); await ensureElevation(); const request = api('/api/runtime/' + action, 'POST', payload); if (action === 'prepare') { $('#admin-password').value = ''; payload.adminPassword = ''; } await request; $('#tasks').closest('details').open = true; await refresh(); }
  catch (error) { showError(error); } finally { payload.adminPassword = ''; submitting = false; updateForm(); }
});

try {
  const initial = await refresh(); revision = initial.revision;
  const remembered = initial.setup;
  if (remembered) { acceptSetup(remembered); credentialChoice = remembered.rememberSshPassword !== false; }
  fillProfile(initial.profile || defaults(initial.platform)); savedSignature = initial.profile ? JSON.stringify(initial.profile) : null;
  if (!initial.profile && initial.capabilities?.sshPassword) $('#ssh-auth').value = 'password';
  let draft; try { draft = JSON.parse(storage.get(draftKey)); } catch { storage.remove(draftKey); }
  if (remembered?.revision && remembered.profileRevision === revision) {
    if (remembered.draft && !configurationLock()) fillProfile(remembered.draft);
    $('#ssh-auth').value = configurationLock() && initial.profile?.domestic.ssh.identityFile ? 'key' : remembered.auth; $('#admin-account').value = remembered.adminAccount;
  } else if (draft?.revision === revision && draft.profile?.schemaVersion === 1) {
    fillProfile(draft.profile);
    if (['agent', 'key', 'password'].includes(draft.auth)) $('#ssh-auth').value = draft.auth;
    if (typeof draft.adminAccount === 'string') $('#admin-account').value = draft.adminAccount;
  }
  const pending = readPending();
  if (pending?.adminAccount) try { if (JSON.parse(pending.signature).revision === revision) $('#admin-account').value = pending.adminAccount; } catch { storage.remove(installKey); }
  setupStep = isSaved() ? remembered?.revision ? remembered.step : workflow()?.taskId || initial.runtime?.service?.status?.installed ? 1 : Number(storage.get(stepKey)) === 1 ? 1 : 0 : 0;
  if (workflow()?.busy) setStep(1, false);
  else if (remembered?.revision && remembered.view === 'advanced') setView('advanced', false);
  else if (remembered?.revision && remembered.view === 'setup' && remembered.step === 0) setStep(0, false);
  else if (initial.runtime?.service?.status?.installed || workflow()?.phase === 'completed' || remembered?.view === 'overview') setView('overview', false);
  else setStep(serviceReady() ? 2 : Math.min(1, setupStep), false);
  initialized = true; applyWorkspaceRoute(); updateForm();
  if (!taskBusy()) await flushSetup().catch(() => {});
  storage.remove(draftKey); storage.remove(stepKey); storage.remove(viewKey);
} catch (error) { setConnected(false); showError(error); }
async function poll() {
  try { await refresh(); } catch { setConnected(false); update(); }
  finally {
    if (!$('#diagnostics-panel').hidden && $('#diagnostics-panel').open && Date.now() - diagnosticsLoadedAt > 5000 && !diagnosticsExporting && !diagnosticsAuthorizing) void loadDiagnostics({ quiet: true });
    setTimeout(poll, 2000);
  }
}
setTimeout(poll, 2000);
