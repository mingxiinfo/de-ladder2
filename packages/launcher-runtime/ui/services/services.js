const API = '/admin-api/native/services';
const ACTIVE = new Set(['queued', 'running', 'pending']);
const FAILED = new Set(['failed', 'error', 'blocked', 'interrupted', 'unknown']);
const TASK_LABELS = { queued: '等待执行', pending: '等待应用', running: '正在应用', completed: '执行完成', applied: '执行完成', failed: '应用失败', error: '应用失败', blocked: '暂时无法应用', interrupted: '执行中断', unknown: '结果待核对' };
const copy = value => JSON.parse(JSON.stringify(value));
const taskId = task => task?.taskId ?? task?.id;
const taskLabel = task => task ? TASK_LABELS[task.status] ?? '状态待核对' : '暂无执行记录';
const failureText = error => typeof error?.message === 'string' ? error.message : '无法完成请求，请检查连接后重试。';
const readOnly = snapshot => snapshot?.readState?.readOnly === true || snapshot?.capabilities?.readOnly === true;

export function serviceFingerprint(service) {
  if (!service) return '';
  return JSON.stringify([service.id, service.name, service.protocol, service.upstream?.host, service.upstream?.port,
    service.protocol === 'http' ? service.upstream?.scheme : null, service.internalPort, service.domesticPort, service.access, service.enabled]);
}
const sameServices = (left, right) => left.length === right.length && left.every((item, index) => serviceFingerprint(item) === serviceFingerprint(right[index]));

export function newService(id = globalThis.crypto.randomUUID(), { autoInternalPort = false } = {}) {
  return { id, name: '', protocol: 'http', upstream: { host: '127.0.0.1', port: 8080, scheme: 'http' }, internalPort: autoInternalPort ? null : 18080, domesticPort: 8080, access: 'h2i', enabled: true };
}

export function validateService(service, services = [], { autoInternalPort = false, reserved = {} } = {}) {
  const errors = [];
  if (!service.name.trim() || service.name.length > 80) errors.push('请输入 1–80 字的服务名称。');
  if (!['http', 'tcp', 'udp'].includes(service.protocol)) errors.push('请选择支持的协议。');
  const host = service.upstream.host;
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) errors.push('目标地址需为 127.0.0.1、localhost 或 ::1。');
  if (service.protocol === 'http' && !['http', 'https'].includes(service.upstream.scheme)) errors.push('请选择业务自身使用的 HTTP 或 HTTPS。');
  for (const [name, value] of [['目标端口', service.upstream.port], ['Internal 端口', service.internalPort], ['Domestic 端口', service.domesticPort]]) {
    if (name === 'Internal 端口' && value === null && autoInternalPort) continue;
    if (!Number.isInteger(value) || value < 1 || value > 65535) errors.push(`${name}需为 1–65535 的整数。`);
  }
  if (!['h2i', 'public'].includes(service.access)) errors.push('请选择访问范围。');
  const transport = service.protocol === 'udp' ? 'udp' : 'tcp';
  if (reserved.internal?.[transport]?.includes(service.internalPort)) errors.push('Internal 中转端口与系统服务冲突。');
  if (service.access === 'public' && reserved.domestic?.[transport]?.includes(service.domesticPort)) errors.push('Domestic 公网端口已由管理入口、SSH 或隧道保留。');
  const others = services.filter(item => item.id !== service.id && item.enabled && (item.protocol === 'udp' ? 'udp' : 'tcp') === transport);
  if (service.enabled && service.internalPort !== null && others.some(item => item.internalPort === service.internalPort)) errors.push('Internal 端口已被另一条启用的服务使用。');
  if (service.enabled && service.access === 'public' && others.some(item => item.access === 'public' && item.domesticPort === service.domesticPort)) errors.push('Domestic 端口已被另一条启用的公网服务使用。');
  return errors;
}

/** A suggestion from this deployment's records, never a reservation on Domestic. */
export function publicPortPlan(service, services = [], { appliedServices = [], reserved = {} } = {}) {
  if (service.access !== 'public' || !service.enabled) return { message: '', suggested: null };
  const transport = service.protocol === 'udp' ? 'udp' : 'tcp';
  const occupied = [...services, ...appliedServices].filter(item => item.id !== service.id && item.enabled && item.access === 'public' && (item.protocol === 'udp' ? 'udp' : 'tcp') === transport);
  const system = reserved.domestic?.[transport] ?? [], used = new Set([...system, ...occupied.map(item => item.domesticPort)]);
  if (!used.has(service.domesticPort)) return { message: '', suggested: null };
  const owner = occupied.find(item => item.domesticPort === service.domesticPort);
  const message = system.includes(service.domesticPort) ? `${transport.toUpperCase()} ${service.domesticPort} 已由管理入口、SSH 或隧道保留。` : `${transport.toUpperCase()} ${service.domesticPort} 已用于“${owner.name}”。`;
  const start = Math.max(1024, service.domesticPort);
  for (let offset = 1; offset <= 64512; offset++) {
    const port = 1024 + (start - 1024 + offset) % 64512;
    if (!used.has(port)) return { message, suggested: port };
  }
  return { message, suggested: null };
}

export function serviceState(service, snapshot, draft) {
  if (readOnly(snapshot)) return { kind: 'pending', label: '状态待核对' };
  const wanted = snapshot?.services?.find(item => item.id === service.id);
  const applied = snapshot?.appliedServices?.find(item => item.id === service.id);
  const exists = draft.some(item => item.id === service.id);
  if ((exists && serviceFingerprint(service) !== serviceFingerprint(wanted)) || (!exists && wanted)) return { kind: 'pending', label: exists ? '未提交' : '待提交移除' };
  if (exists && serviceFingerprint(service) === serviceFingerprint(applied)) {
    if (service.enabled && snapshot?.gateway && snapshot.gateway.phase !== 'ready') return { kind: snapshot.gateway.phase === 'failed' ? 'error' : 'pending', label: '网关未就绪' };
    return { kind: 'applied', label: service.enabled ? '已应用' : '已停用' };
  }
  if (FAILED.has(snapshot?.task?.status)) return { kind: 'error', label: exists ? '应用失败' : '移除失败' };
  return { kind: 'pending', label: exists ? '待应用' : '待移除' };
}

export function serviceEndpoint(service, ports = {}) {
  const host = service.access === 'public' ? ports.publicHost : service.protocol === 'http' ? (ports.internalHost || ports.internalAddress) : ports.internalAddress;
  const port = service.access === 'public' ? service.domesticPort : service.internalPort;
  if (typeof host !== 'string' || !/^[a-zA-Z0-9.-]+$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) return '';
  return service.protocol === 'http' ? `https://${host}:${port}/` : `${host}:${port}`;
}

/** A single desired-state model shared by both shells. request returns parsed JSON. */
export function createServicesController({ request, onChange = () => {}, makeRequestId = () => globalThis.crypto.randomUUID() }) {
  const state = { snapshot: null, draft: [], loading: false, saving: false, dirty: false, conflict: false, error: '', notice: '', uncertain: false, authError: false };
  let pendingRequest = null, disposed = false, loading = null;
  const emit = () => { if (!disposed) onChange(state); };
  const active = () => ACTIVE.has(state.snapshot?.task?.status);
  const reportError = error => { state.error = failureText(error); state.authError = error.status === 401 || (error.status === 403 && /ADMIN_|csrf|session|management/i.test(error.code ?? '')); };
  function setServices(services) {
    if (state.saving || active() || state.uncertain || state.conflict || readOnly(state.snapshot)) return false;
    state.draft = copy(services); state.dirty = !sameServices(state.draft, state.snapshot?.services ?? []);
    pendingRequest = null; state.error = ''; state.notice = ''; emit(); return true;
  }
  async function load({ discardDraft = false, quiet = false } = {}) {
    if (loading) return loading;
    state.loading = !quiet; emit();
    loading = (async () => {
      try {
        const snapshot = await request(API, { method: 'GET' });
        if (!Number.isInteger(snapshot?.revision) || !Array.isArray(snapshot.services) || !Array.isArray(snapshot.appliedServices)) throw new Error('服务配置响应不完整，请稍后重试。');
        // A quiet read can overlap a PUT. Do not consume its in-flight request
        // or replace an already acknowledged newer revision with a stale read.
        if (state.saving) return state.snapshot;
        if (snapshot.revision < (state.snapshot?.revision ?? 0)) {
          // Losing access must also invalidate an older in-memory green status.
          // Keep newer configuration/drafts; a cache is never write authority.
          if (readOnly(snapshot)) {
            state.snapshot = { ...state.snapshot, readState: { ...(snapshot.readState ?? { source: 'unavailable', readOnly: true }) }, capabilities: { ...state.snapshot.capabilities, readOnly: true },
              gateway: { phase: 'unknown', listeners: [] }, task: null };
          }
          return state.snapshot;
        }
        const previousRevision = state.snapshot?.revision;
        // A lost PUT response is resolved only by finding that exact request's task.
        const acknowledged = pendingRequest && (snapshot.task?.requestId === pendingRequest.requestId || taskId(snapshot.task) === pendingRequest.requestId);
        state.snapshot = copy(snapshot);
        if (discardDraft || (!state.dirty && !pendingRequest) || acknowledged) {
          state.draft = copy(snapshot.services); state.dirty = false; state.conflict = false;
          state.uncertain = false; pendingRequest = null;
        } else if (previousRevision !== undefined && previousRevision !== snapshot.revision && !state.uncertain) state.conflict = true;
        state.authError = false;
        if (discardDraft || !state.conflict) state.error = '';
        if (!state.dirty && state.notice && snapshot.task && !ACTIVE.has(snapshot.task.status)) state.notice = ['completed', 'applied'].includes(snapshot.task.status) && snapshot.revision === snapshot.appliedRevision && (!snapshot.gateway || snapshot.gateway.phase === 'ready') ? '服务配置已应用。' : '';
        return snapshot;
      } catch (error) {
        reportError(error);
        if (state.snapshot) state.snapshot = { ...state.snapshot,
          readState: { ...state.snapshot.readState, source: 'memory', readOnly: true, message: '当前状态无法读取，显示上次读取的配置；重新读取成功后可继续管理。' },
          capabilities: { ...state.snapshot.capabilities, readOnly: true }, gateway: { phase: 'unknown', listeners: [] }, task: null };
        return null;
      }
      finally { state.loading = false; loading = null; emit(); }
    })();
    return loading;
  }
  async function save() {
    if (!state.snapshot || state.saving || active() || state.conflict || readOnly(state.snapshot)) return false;
    if (state.snapshot.capabilities?.autoInternalPort !== true && state.draft.some(item => item.internalPort === null)) {
      state.error = '当前后台不支持自动选择中转端口。请在 Internal 高级设置中更新网关组件，或在服务高级设置中填写端口。'; emit(); return false;
    }
    pendingRequest ??= { expectedRevision: state.snapshot.revision, requestId: makeRequestId(), services: copy(state.draft) };
    state.saving = true; state.error = ''; state.notice = ''; emit();
    try {
      const result = await request(API, { method: 'PUT', body: copy(pendingRequest) });
      if (typeof result?.taskId !== 'string' || !Number.isInteger(result.revision)) throw new Error('未能确认提交结果，请重试核对同一请求。');
      state.snapshot = { ...state.snapshot, revision: result.revision, services: copy(pendingRequest.services), task: { taskId: result.taskId, requestId: pendingRequest.requestId, status: 'pending', events: [] } };
      state.draft = copy(pendingRequest.services); state.dirty = false; state.uncertain = false; state.authError = false; pendingRequest = null;
      state.notice = '更改已提交，正在等待实际应用。';
      return true;
    } catch (error) {
      reportError(error);
      if (error.status === 409) { state.conflict = true; state.uncertain = false; pendingRequest = null; }
      else if (Number.isInteger(error.status) && error.status >= 400 && error.status < 500) { state.uncertain = false; pendingRequest = null; }
      else state.uncertain = true;
      return false;
    } finally { state.saving = false; emit(); }
  }
  async function poll() {
    if (readOnly(state.snapshot)) return;
    if (!active() && !state.saving && !state.authError && state.snapshot?.capabilities?.publicHttpStatus === 'checking') { await load({ quiet: true }); return; }
    const id = taskId(state.snapshot?.task);
    if (!id || !active() || state.saving || state.authError) return;
    const revision = state.snapshot.revision;
    try {
      const result = await request(`${API}/tasks/${encodeURIComponent(id)}`, { method: 'GET' });
      const task = result?.task ?? result;
      if (taskId(task) !== id || typeof task.status !== 'string') throw new Error('任务响应不完整，请刷新核对。');
      if (state.snapshot.revision !== revision || taskId(state.snapshot.task) !== id || !active()) return;
      state.snapshot = { ...state.snapshot, task: copy(task) }; emit();
      if (!active()) await load({ quiet: true });
    } catch (error) { reportError(error); emit(); }
  }
  return { state, load, save, poll, setServices, active, dispose() { disposed = true; } };
}

export function createBrowserTransport({ fetch: fetcher = globalThis.fetch.bind(globalThis) } = {}) {
  let session = null;
  async function json(path, options) {
    const response = await fetcher(path, { ...options, credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10000) });
    let value;
    try { value = await response.json(); } catch { throw Object.assign(new Error('服务器返回了无法读取的响应。'), { status: response.status }); }
    if (!response.ok) throw Object.assign(new Error(value?.message || value?.error || '请求未能完成。'), { status: response.status, code: value?.code });
    return value;
  }
  return {
    async session() { session = await json('/auth/admin/session', { method: 'GET' }); return session; },
    async request(path, { method = 'GET', body } = {}) {
      if (!session?.authenticated || !session?.canManage) throw Object.assign(new Error('请使用具有管理权限的账号登录。'), { status: session?.authenticated ? 403 : 401 });
      return json(path, { method, headers: { 'x-mx-admin-csrf': session.csrf, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    }
  };
}

/** Inject request + session for the local shell; omit them for same-origin SSO. */
export function mountServices(root, options = {}) {
  const doc = root.ownerDocument;
  const browser = options.request ? null : createBrowserTransport();
  const request = options.request ?? browser.request;
  const sessionProvider = options.session ?? browser?.session ?? { authenticated: true, canManage: true };
  let session = null, editorId = null, editorRevision = null, editorOpen = false, domesticLinked = true, internalAutomatic = false, destroyed = false, timer = null, refreshedAt = 0;
  const expandedFailures = new Set();
  const node = (tag, className, text) => { const element = doc.createElement(tag); if (className) element.className = className; if (text !== undefined) element.textContent = String(text); return element; };
  root.innerHTML = `<section class="sv-app">
    <header class="sv-header"><h1>发布服务</h1><div class="sv-toolbar"><a class="sv-button sv-button-quiet" href="/admin/" data-role="home">管理首页</a><button class="sv-button" type="button" data-action="refresh">刷新</button><button class="sv-button sv-button-primary" type="button" data-action="add">＋ 发布服务</button></div></header>
    <div class="sv-session" data-role="session" hidden><p data-role="session-message"></p><div class="sv-actions"><a class="sv-button sv-button-primary" href="/auth/admin/login" data-role="login">登录管理账号</a><button class="sv-button" type="button" data-action="session">重新检查登录</button></div></div>
    <div class="sv-alert" role="alert" data-role="error" hidden><p data-role="error-message"></p><div class="sv-actions" data-role="conflict-actions" hidden><button class="sv-button" type="button" data-action="discard">放弃草稿并重新加载</button></div></div>
    <div class="sv-alert" role="alert" data-role="task-failure" hidden><strong data-role="task-failure-title">服务变更未完成</strong><p data-role="task-failure-message"></p><p class="sv-failure-help">请按上述原因处理后再应用；实际生效配置以“已应用版本”和当前生效记录为准。</p></div>
    <p class="sv-notice" role="status" data-role="notice" hidden></p>
    <dialog class="sv-editor-overlay" data-role="editor-dialog" aria-labelledby="sv-editor-title"><form class="sv-form" data-role="editor" hidden><div class="sv-form-heading"><h2 id="sv-editor-title" data-role="editor-title">新增服务</h2><button class="sv-button sv-button-quiet" type="button" data-action="cancel">取消</button></div>
      <div class="sv-fields sv-basic-fields">
        <label class="sv-field"><span>服务名称</span><input name="name" required maxlength="80" placeholder="例如：项目工作台" autocomplete="off"></label>
        <label class="sv-field"><span>本机业务端口</span><input name="upstreamPort" type="number" required min="1" max="65535" step="1" inputmode="numeric"></label>
        <label class="sv-field"><span>协议</span><select name="protocol"><option value="http">网页 · HTTP / HTTPS</option><option value="tcp">TCP</option><option value="udp">UDP</option></select></label>
        <label class="sv-field"><span>访问方式</span><select name="access"><option value="h2i">连接设备后访问</option><option value="public">公网地址直接访问</option></select></label>
        <label class="sv-field" data-role="domestic-port-field"><span>公网端口 · Domestic</span><input name="domesticPort" type="number" required min="1" max="65535" step="1" inputmode="numeric"><small data-role="domestic-port-hint"></small></label>
      </div>
      <div class="sv-port-conflict" role="status" data-role="port-conflict" hidden><span data-role="port-conflict-message"></span><button class="sv-button" type="button" data-action="suggest-public-port">使用建议端口</button></div>
      <p class="sv-route-preview" role="status" data-role="route-preview"></p>
      <p class="sv-port-note" data-role="auto-port-upgrade" hidden>当前后台不支持自动选择中转端口。请在 Internal 的“高级设置 → 更新网关组件”中升级；也可展开下方高级设置，手动维护端口。</p>
      <p class="sv-public-note" data-role="public-note" hidden>此服务将允许公网访问。请在云安全组和 Domestic 主机防火墙中放行配置的公网端口。请确认业务自身具有所需的登录与权限控制；网关不会代替业务登录。</p>
      <details class="sv-advanced" data-role="advanced"><summary>高级设置 · 本机中转与目标地址</summary><div class="sv-fields">
        <label class="sv-field"><span>Internal 中转端口</span><input name="internalPort" type="number" min="1" max="65535" step="1" inputmode="numeric" placeholder="自动选择空闲端口"><small data-role="auto-port-status"></small><button class="sv-button sv-button-quiet" type="button" data-action="auto-internal">自动选择</button></label>
        <label class="sv-field sv-wide"><span>本机目标地址</span><input name="upstreamHost" required autocomplete="off" spellcheck="false"><small>仅 127.0.0.1、localhost 或 ::1</small></label><label class="sv-field" data-role="scheme-field"><span>业务自身协议</span><select name="scheme"><option value="http">HTTP</option><option value="https">HTTPS</option></select><small>网页对外统一使用 HTTPS</small></label></div>
        <p class="sv-port-note" role="status" data-role="port-note" hidden>业务若监听全部地址（0.0.0.0 或 ::），请为 Internal 另选空闲端口，避免与业务占用冲突，无需修改业务。IPv4 目标仍填 127.0.0.1；Domestic 端口可单独保留。仅监听本机回环地址的业务可以使用同端口。</p>
      </details>
      <p class="sv-form-error" role="alert" data-role="form-error" hidden></p>
      <footer class="sv-form-footer"><label class="sv-check"><input name="enabled" type="checkbox">启用此服务</label><div class="sv-actions"><button class="sv-button" type="button" data-action="cancel">取消</button><button class="sv-button sv-button-primary" type="submit" data-role="form-save">保存并应用</button></div></footer>
    </form></dialog>
    <div class="sv-summary"><span><strong data-role="total">—</strong>条服务</span><span><strong data-role="enabled">—</strong>条已启用</span><span class="sv-revision" data-role="revision">正在读取配置…</span></div>
    <section class="sv-panel"><div class="sv-list-head"><h2>端口映射</h2></div><div class="sv-services" data-role="list"></div></section>
    <div class="sv-pending" data-role="pending" hidden><p data-role="pending-message"></p><div class="sv-actions"><button class="sv-button" type="button" data-action="discard">放弃更改</button><button class="sv-button sv-button-primary" type="button" data-action="save">应用更改</button></div></div>
    <details class="sv-panel sv-activity" data-role="activity"><summary><span>执行记录</span><span class="sv-activity-summary" data-role="task-summary">暂无执行记录</span></summary><div class="sv-task-detail"><p data-role="task-detail"></p><ol class="sv-log" data-role="log"></ol></div></details>
  </section>`;
  const get = role => root.querySelector(`[data-role="${role}"]`);
  const field = name => root.querySelector(`[name="${name}"]`);
  const action = name => root.querySelector(`[data-action="${name}"]`);
  get('home').hidden = Boolean(options.request) && !options.homeHref;
  if (options.homeHref) get('home').href = options.homeHref;
  get('login').hidden = Boolean(options.request) && !options.loginHref;
  if (options.loginHref) get('login').href = options.loginHref;
  const canManage = () => session?.authenticated === true && session?.canManage === true;
  const controller = createServicesController({ request, onChange: state => { render(state); options.onChange?.(state); }, makeRequestId: options.makeRequestId });
  const button = (label, handler, { disabled = false, danger = false } = {}) => { const item = node('button', `sv-button sv-button-quiet${danger ? ' sv-button-danger' : ''}`, label); item.type = 'button'; item.disabled = disabled; item.addEventListener('click', handler); return item; };
  function blocked() { const state = controller.state; return !canManage() || session.needsReauthentication === true || !state.snapshot || readOnly(state.snapshot) || state.loading || state.saving || controller.active() || state.conflict || state.uncertain || state.authError; }
  const editorOutdated = () => editorOpen && editorRevision !== controller.state.snapshot?.revision;
  function supportsAutomaticPort() { return controller.state.snapshot?.capabilities?.autoInternalPort === true; }
  function render(state) {
    if (destroyed) return;
    const snapshot = state.snapshot, task = snapshot?.task, failed = FAILED.has(task?.status);
    get('session').hidden = canManage() && !session.needsReauthentication && !state.authError;
    get('session-message').textContent = state.authError ? '登录状态或会话验证已失效，请重新验证后再试。' : session?.unavailable ? '暂时无法读取登录状态，请稍后重试。' : !session?.authenticated ? '请先登录管理账号，再管理服务端口。' : !session?.canManage ? '当前账号没有管理权限。' : '当前登录需要重新验证后才能修改服务。';
    get('login').textContent = session?.authenticated ? '重新验证身份' : '登录管理账号';
    get('login').target = session?.authenticated ? '_blank' : '_self'; get('login').rel = 'noopener noreferrer';
    get('error').hidden = !state.error && !state.conflict;
    get('error-message').textContent = state.conflict ? `${state.error || '配置已在其他窗口更新。'} 本页草稿已保留，请核对后重新编辑。` : state.error;
    get('conflict-actions').hidden = !state.conflict;
    get('task-failure').hidden = !failed;
    get('task-failure-title').textContent = taskLabel(task);
    get('task-failure-message').textContent = failed ? typeof task.error === 'string' ? task.error : typeof task.error?.message === 'string' ? task.error.message : '服务变更尚未完成，请核对下方执行记录。' : '';
    if (failed) {
      const failureId = taskId(task) ?? `${snapshot.revision}:${task.status}`;
      if (!expandedFailures.has(failureId)) { get('activity').open = true; expandedFailures.add(failureId); }
    }
    get('notice').hidden = !state.notice; get('notice').textContent = state.notice;
    get('total').textContent = snapshot ? String(state.draft.length) : '—';
    get('enabled').textContent = snapshot && !readOnly(snapshot) ? String(snapshot.appliedServices.filter(item => item.enabled).length) : '—';
    const checkedAt = Date.parse(snapshot?.readState?.checkedAt || '');
    get('revision').textContent = readOnly(snapshot) ? (snapshot.readState?.source === 'unavailable' ? '暂无可读取的记录' : '已保存记录 · 当前状态待核对') + (Number.isFinite(checkedAt) ? ` · ${new Date(checkedAt).toLocaleString()}` : '')
      : snapshot ? `已保存版本 ${snapshot.revision} · 已应用版本 ${snapshot.appliedRevision ?? '—'}` : '正在读取本机服务';
    action('add').disabled = blocked(); action('refresh').disabled = state.loading || state.saving;
    get('form-save').disabled = blocked() || editorOutdated();
    if (editorOutdated()) {
      get('form-error').hidden = false;
      get('form-error').textContent = '服务配置已更新，本页输入仍保留。请先复制需要保留的内容，取消后重新打开最新配置再保存。';
    }
    for (const input of get('editor').querySelectorAll('input,select')) input.disabled = state.saving || controller.active() || readOnly(snapshot);
    get('pending').hidden = !(state.dirty || state.uncertain || (snapshot && snapshot.revision !== snapshot.appliedRevision && FAILED.has(snapshot.task?.status)));
    get('pending-message').textContent = state.uncertain ? '提交结果尚未确认。重试将使用同一请求，不会新建重复任务。' : state.dirty ? '有尚未提交的更改；已生效的转发仍以服务器记录为准。' : '上次应用未完成，可核对执行记录后重新应用。';
    action('save').textContent = state.uncertain ? '重试同一提交' : state.dirty ? '应用更改' : '重新应用';
    action('save').disabled = !canManage() || session.needsReauthentication === true || !snapshot || readOnly(snapshot) || state.saving || controller.active() || state.conflict || state.authError;
    // Do not let a user discard a possibly accepted request and accidentally submit another.
    for (const item of root.querySelectorAll('[data-action="discard"]')) item.disabled = state.saving || state.uncertain || controller.active();
    const list = get('list'); list.replaceChildren();
    const services = [...state.draft, ...(snapshot?.appliedServices ?? []).filter(item => !state.draft.some(wanted => wanted.id === item.id))];
    if (!services.length) { const empty = node('div', 'sv-empty'); empty.append(node('strong', '', snapshot?.readState?.source === 'unavailable' ? '服务记录待核对' : snapshot ? '还没有转发服务' : '服务配置尚未加载'), node('p', '', snapshot?.readState?.source === 'unavailable' ? snapshot.readState.message : snapshot ? '添加一个本机业务端口，再选择谁可以访问。' : '正在读取本机已保存的服务。')); list.append(empty); }
    for (const service of services) {
      const removed = !state.draft.some(item => item.id === service.id), status = serviceState(service, snapshot, state.draft);
      const row = node('article', 'sv-service'); row.dataset.serviceId = service.id; row.dataset.removed = String(removed);
      const title = node('div'), titleRow = node('div', 'sv-title-row'), badge = node('span', 'sv-tag', status.label); badge.dataset.kind = status.kind;
      titleRow.append(node('h3', '', service.name), badge); title.append(titleRow, node('p', 'sv-route', `${service.protocol.toUpperCase()} · 本机业务 ${service.upstream.host}:${service.upstream.port}`));
      title.append(node('p', 'sv-route', service.access === 'public' ? `公网 :${service.domesticPort} → 本机中转 ${service.internalPort === null ? '自动分配' : ':' + service.internalPort}` : `设备连接 → 本机中转 ${service.internalPort === null ? '自动分配' : ':' + service.internalPort} · 未开放公网端口`));
      const applied = snapshot?.appliedServices.find(item => item.id === service.id);
      if (applied && serviceFingerprint(service) !== serviceFingerprint(applied)) title.append(node('p', 'sv-muted sv-applied-route', `${readOnly(snapshot) ? '上次应用' : '当前生效'}：${applied.access === 'public' ? '公网' : '设备连接'} · ${applied.enabled ? '启用' : '停用'} · ${applied.access === 'public' ? ':' + applied.domesticPort + ' → ' : ''}:${applied.internalPort} → ${applied.upstream.host}:${applied.upstream.port}`));
      const access = node('div'), scope = node('span', 'sv-tag', service.access === 'public' ? '公网访问' : '连接设备后访问'); scope.dataset.kind = service.access;
      const endpoint = serviceEndpoint(service, snapshot?.ports);
      if (endpoint && service.protocol === 'http' && service.enabled && status.kind === 'applied' && !removed) { const link = node('a', 'sv-endpoint', endpoint); link.href = endpoint; link.target = '_blank'; link.rel = 'noopener noreferrer'; access.append(link); }
      else access.append(node('span', 'sv-endpoint', endpoint || '访问地址待配置'));
      if (endpoint && service.protocol === 'http' && service.access === 'public' && snapshot?.capabilities?.publicHttp === true && service.enabled && status.kind === 'applied' && !removed) {
        const http = endpoint.replace(/^https:/, 'http:'), link = node('a', 'sv-endpoint', http); link.href = http; link.target = '_blank'; link.rel = 'noopener noreferrer'; access.append(link);
      }
      access.append(scope);
      if (!service.enabled) access.append(node('span', 'sv-tag', '关闭'));
      const actions = node('div', 'sv-service-actions');
      if (removed) actions.append(node('span', 'sv-muted', '以执行结果为准'));
      else if (options.isManagedService?.(service) && options.stopService) {
        actions.append(button('端口设置', () => openEditor(service), { disabled: blocked() }), button('停止 Demo', async () => {
          if (blocked()) return;
          controller.state.saving = true; render(controller.state);
          try { await options.stopService(service); controller.state.saving = false; await controller.load(); }
          catch (error) { controller.state.error = failureText(error); }
          finally { controller.state.saving = false; if (!destroyed) render(controller.state); }
        }, { disabled: blocked(), danger: true }));
      }
      else {
        const toggle = button(service.enabled ? '停用' : '启用', async () => { if (controller.setServices(state.draft.map(item => item.id === service.id ? { ...item, enabled: !item.enabled } : item))) await controller.save(); }, { disabled: blocked() });
        toggle.setAttribute('aria-label', `${service.enabled ? '停用' : '启用'} ${service.name}`);
        actions.append(toggle, button('编辑', () => openEditor(service), { disabled: blocked() }), button('删除', async () => {
          if (!(options.confirm ?? globalThis.confirm)(`删除“${service.name}”的转发配置？这会停止对应入口，不会卸载本机业务。`)) return;
          if (controller.setServices(state.draft.filter(item => item.id !== service.id))) await controller.save();
        }, { disabled: blocked(), danger: true }));
      }
      row.append(title, access, actions); list.append(row);
    }
    get('task-summary').textContent = taskLabel(task);
    get('task-detail').textContent = task ? [taskLabel(task), taskId(task) ? `任务 ${taskId(task)}` : '', typeof task.error === 'string' ? task.error : task.error?.message || ''].filter(Boolean).join(' · ') : '提交更改后，这里会显示实际执行过程。';
    get('log').replaceChildren();
    for (const event of (Array.isArray(task?.events) ? task.events : []).slice(-100)) {
      const row = node('li'); row.dataset.level = event.level ?? 'info';
      const meta = node('div', 'sv-log-meta'), at = event.at ?? event.timestamp;
      if (at && !Number.isNaN(Date.parse(at))) meta.append(node('time', '', new Date(at).toLocaleString('zh-CN', { hour12: false })));
      if (event.stage) meta.append(node('span', '', event.stage));
      row.append(meta, node('p', '', typeof event.message === 'string' ? event.message : '状态已更新')); get('log').append(row);
    }
    if (editorOpen) editorVisibility();
  }
  function editorPortPlan() {
    return publicPortPlan({ id: editorId, protocol: field('protocol').value, domesticPort: Number(field('domesticPort').value), access: field('access').value, enabled: field('enabled').checked },
      controller.state.draft, { appliedServices: controller.state.snapshot?.appliedServices, reserved: controller.state.snapshot?.ports?.reserved });
  }
  function editorVisibility() {
    const managed = Boolean(options.isManagedService?.({ id: editorId }));
    for (const name of ['protocol', 'upstreamHost', 'scheme', 'enabled']) {
      field(name).disabled = managed || controller.state.saving || controller.active() || readOnly(controller.state.snapshot);
    }
    get('public-note').hidden = field('access').value !== 'public';
    get('domestic-port-field').hidden = field('access').value !== 'public';
    const plan = editorPortPlan();
    get('port-conflict').hidden = !plan.message;
    get('port-conflict-message').textContent = plan.message + (plan.suggested ? ' 建议仅依据本部署记录，提交时核验服务器占用。' : '');
    action('suggest-public-port').hidden = !plan.suggested;
    action('suggest-public-port').disabled = blocked() || editorOutdated();
    action('suggest-public-port').textContent = plan.suggested ? `使用 ${plan.suggested}` : '使用建议端口';
    get('scheme-field').hidden = field('protocol').value !== 'http';
    const domestic = Number(field('domesticPort').value), transport = field('protocol').value === 'udp' ? 'UDP' : 'TCP';
    const firewallNotice = Number.isInteger(domestic) && domestic >= 1 && domestic <= 65535
      ? `请在云安全组和 Domestic 主机防火墙中放行 ${transport} ${domestic} 入站（Domestic 公网端口）。`
      : `请先填写有效的 Domestic 公网端口，再在云安全组和 Domestic 主机防火墙中放行对应 ${transport} 入站端口。`;
    get('public-note').textContent = (field('protocol').value === 'http' ? controller.state.snapshot?.capabilities?.publicHttp === true ? '网页公网入口同一端口支持 HTTP 和 HTTPS（含 WebSocket）。HTTP 为明文连接，敏感业务建议使用 HTTPS。' : '当前已确认的网页公网入口使用 HTTPS（含 WebSocket），即使本机业务使用 HTTP；HTTP 支持需更新网关组件并核对公网状态。' : '此服务将允许公网访问。')
      + firewallNotice + '请确认业务自身具有所需的登录与权限控制；网关不会代替业务登录。';
    const upstream = Number(field('upstreamPort').value), internal = Number(field('internalPort').value);
    get('port-note').hidden = internalAutomatic || !Number.isInteger(upstream) || upstream < 1 || upstream > 65535 || upstream !== internal;
    get('auto-port-upgrade').hidden = supportsAutomaticPort();
    action('auto-internal').disabled = !supportsAutomaticPort() || blocked();
    field('internalPort').required = !internalAutomatic;
    field('internalPort').placeholder = supportsAutomaticPort() ? '自动选择空闲端口' : '请手动填写可用端口';
    const assigned = controller.state.snapshot?.services.find(item => item.id === editorId)?.internalPort;
    get('auto-port-status').textContent = internalAutomatic ? '保存时自动选择可用中转端口，业务保持原样。' : assigned === internal ? '保留已分配端口；点击“自动选择”并保存才会重新选择。' : '使用指定的中转端口，保存时核验。';
    get('domestic-port-hint').textContent = domesticLinked ? '默认与业务端口相同，可修改' : '已单独指定';
    const host = field('upstreamHost').value.trim(), target = `${host.includes(':') ? '[' + host + ']' : host}:${field('upstreamPort').value || '待填写'}`;
    const publicHost = controller.state.snapshot?.ports?.publicHost || '公网地址', protocol = field('protocol').value;
    get('route-preview').textContent = (field('access').value === 'public' ? protocol === 'http' ? `公网 https://${publicHost}:${field('domesticPort').value || '待填写'}/` : `公网 ${protocol.toUpperCase()} ${publicHost}:${field('domesticPort').value || '待填写'}` : '连接设备') + ` → 本机业务 ${target}`;
  }
  function openEditor(value) {
    const service = value ? copy(value) : newService(options.makeRequestId?.(), { autoInternalPort: supportsAutomaticPort() });
    editorId = service.id; editorRevision = controller.state.snapshot?.revision; editorOpen = true; domesticLinked = service.upstream.port === service.domesticPort; internalAutomatic = service.internalPort === null && supportsAutomaticPort();
    get('editor-title').textContent = options.isManagedService?.(service) ? 'Demo 端口设置' : value ? '编辑服务' : '新增服务';
    for (const name of ['name', 'protocol', 'internalPort', 'domesticPort', 'access']) field(name).value = service[name] ?? '';
    field('upstreamPort').value = service.upstream.port; field('upstreamHost').value = service.upstream.host; field('scheme').value = service.upstream.scheme ?? 'http'; field('enabled').checked = service.enabled;
    const protocols = controller.state.snapshot?.capabilities?.protocols ?? [];
    for (const option of field('protocol').options) option.disabled = !protocols.includes(option.value);
    if (!protocols.includes(field('protocol').value) && !value && protocols.length) field('protocol').value = protocols[0];
    get('advanced').open = !supportsAutomaticPort();
    get('form-error').hidden = true; get('editor').hidden = false; get('form-save').disabled = blocked(); editorVisibility();
    if (!get('editor-dialog').open) get('editor-dialog').showModal();
    field('name').focus();
  }
  function closeEditor() { editorOpen = false; editorId = null; get('editor').hidden = true; if (get('editor-dialog').open) get('editor-dialog').close(); }
  get('editor-dialog').addEventListener('cancel', event => { event.preventDefault(); if (!controller.state.saving && !controller.active()) closeEditor(); });
  async function refreshSession() {
    try { session = typeof sessionProvider === 'function' ? await sessionProvider() : sessionProvider; }
    catch { session = { authenticated: false, canManage: false, unavailable: true }; }
    if (destroyed) return;
    render(controller.state);
    if (canManage()) await controller.load();
  }
  const onClick = async event => {
    const target = event.target.closest?.('[data-action]'); if (!target || !root.contains(target) || target.disabled) return;
    switch (target.dataset.action) {
      case 'add': openEditor(); break;
      case 'cancel': closeEditor(); break;
      case 'auto-internal': if (supportsAutomaticPort() && !blocked()) { internalAutomatic = true; field('internalPort').value = ''; editorVisibility(); } break;
      case 'suggest-public-port': {
        if (blocked() || editorOutdated()) break;
        const plan = editorPortPlan();
        if (plan.suggested) { domesticLinked = false; field('domesticPort').value = String(plan.suggested); editorVisibility(); }
        break;
      }
      case 'refresh': if (!canManage()) await refreshSession(); else await controller.load(); break;
      case 'session': await refreshSession(); break;
      case 'save': if (await controller.save()) closeEditor(); break;
      case 'discard': if ((options.confirm ?? globalThis.confirm)('放弃本页尚未提交的更改，并重新读取服务器配置？')) { closeEditor(); await controller.load({ discardDraft: true }); } break;
    }
  };
  root.addEventListener('click', onClick);
  field('internalPort').addEventListener('input', () => { internalAutomatic = field('internalPort').value === '' && supportsAutomaticPort(); editorVisibility(); });
  field('domesticPort').addEventListener('input', () => { domesticLinked = false; editorVisibility(); });
  field('upstreamPort').addEventListener('input', () => { if (domesticLinked) field('domesticPort').value = field('upstreamPort').value; editorVisibility(); });
  field('upstreamHost').addEventListener('input', editorVisibility);
  field('access').addEventListener('change', editorVisibility); field('protocol').addEventListener('change', editorVisibility);
  field('enabled').addEventListener('change', editorVisibility);
  get('editor').addEventListener('submit', async event => {
    event.preventDefault(); if (!editorOpen || blocked() || editorOutdated()) return;
    const service = { id: editorId, name: field('name').value.trim(), protocol: field('protocol').value,
      upstream: { host: field('upstreamHost').value.trim(), port: Number(field('upstreamPort').value), ...(field('protocol').value === 'http' ? { scheme: field('scheme').value } : {}) },
      internalPort: internalAutomatic ? null : Number(field('internalPort').value), domesticPort: Number(field('domesticPort').value), access: field('access').value, enabled: field('enabled').checked };
    const errors = validateService(service, controller.state.draft, { autoInternalPort: supportsAutomaticPort(), reserved: controller.state.snapshot?.ports?.reserved });
    if (!(controller.state.snapshot?.capabilities?.protocols ?? []).includes(service.protocol)) errors.push('当前运行时尚不支持所选协议。');
    get('form-error').hidden = !errors.length; get('form-error').textContent = errors.join('\n'); if (errors.length) return;
    if (options.isManagedService?.(service) && options.saveService) {
      controller.state.saving = true; render(controller.state);
      try {
        await options.saveService(service, controller.state.snapshot);
        if (destroyed) return;
        controller.state.saving = false;
        await controller.load(); closeEditor();
      } catch (error) {
        controller.state.saving = false;
        if (!destroyed) {
          if (error.status === 409) await controller.load({ quiet: true });
          get('form-error').hidden = false; get('form-error').textContent = failureText(error);
        }
      } finally { controller.state.saving = false; if (!destroyed) render(controller.state); }
      return;
    }
    const exists = controller.state.draft.some(item => item.id === service.id);
    if (controller.setServices(exists ? controller.state.draft.map(item => item.id === service.id ? service : item) : [...controller.state.draft, service]) && await controller.save()) closeEditor();
  });
  async function tick() {
    if (destroyed) return;
    if (options.refreshInterval > 0 && Date.now() - refreshedAt >= options.refreshInterval && !editorOpen && !controller.state.saving && !controller.state.dirty && !controller.state.uncertain && !controller.active()) {
      refreshedAt = Date.now(); await controller.load({ quiet: true });
    } else await controller.poll();
    if (!destroyed) timer = setTimeout(tick, options.pollInterval ?? 2000);
  }
  const ready = refreshSession().finally(() => { if (!destroyed) timer = setTimeout(tick, options.pollInterval ?? 2000); });
  return { ready, controller, refresh: () => controller.load(), edit(service) { if (destroyed || blocked() || controller.state.dirty) return false; openEditor(service); return true; }, destroy() { destroyed = true; clearTimeout(timer); controller.dispose(); root.removeEventListener('click', onClick); root.replaceChildren(); } };
}

if (typeof document !== 'undefined') {
  const root = document.querySelector('[data-services-standalone]');
  if (root) mountServices(root);
}
