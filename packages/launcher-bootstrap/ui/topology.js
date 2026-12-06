const endpoint = (host, port) => `${host?.includes(':') && !host.startsWith('[') ? `[${host}]` : host || '待配置'}:${port ?? '自动分配'}`;
const sameRule = (a, b) => a && b && ['name', 'protocol', 'access', 'enabled', 'internalPort', 'domesticPort'].every(key => a[key] === b[key])
  && ['host', 'port', 'scheme'].every(key => a.upstream?.[key] === b.upstream?.[key]);

/** Configuration evidence only: an applied rule does not prove public reachability. */
export function topologyModel(profile, snapshot, { error = '', connected = true } = {}) {
  let publicHost = '';
  try { publicHost = new URL(profile?.access?.publicBaseUrl).hostname; } catch { /* Not configured. */ }
  const read = snapshot?.readState;
  const live = connected && !error && read?.source === 'live' && !read.readOnly && !snapshot?.capabilities?.readOnly;
  const known = snapshot && read?.source !== 'unavailable';
  const applied = known ? snapshot.appliedServices || [] : [], saved = known ? snapshot.services || [] : [];
  const failed = ['failed', 'error', 'blocked', 'interrupted'].includes(snapshot?.task?.status);
  const pending = snapshot?.task?.status === 'unknown' ? '结果待核对' : failed ? '应用失败' : '待应用';
  const removal = snapshot?.task?.status === 'unknown' ? '移除结果待核对' : failed ? '移除失败' : '待移除';
  const rows = [];
  const add = (rule, state) => rows.push({ id: rule.id, name: rule.name, state, protocol: rule.protocol.toUpperCase(),
    public: rule.access === 'public' ? endpoint(publicHost, rule.domesticPort) : '仅设备连接',
    tunnel: endpoint(profile?.network?.internalAddress, rule.internalPort),
    target: endpoint(rule.upstream?.host, rule.upstream?.port) });
  for (const rule of applied) {
    add(rule, rule.enabled ? live ? '已应用配置' : '上次应用记录' : live ? '已停用' : '上次记录 · 停用');
    if (!saved.some(item => item.id === rule.id)) rows.at(-1).state += ` · ${removal}`;
  }
  for (const rule of saved) {
    if (!sameRule(rule, applied.find(item => item.id === rule.id))) add(rule, rule.enabled ? pending : `${pending} · 停用`);
  }
  return { publicHost: publicHost || '待填写公网地址', internalName: profile?.internal?.name || profile?.internal?.id || '这台电脑',
    internalAddress: profile?.network?.internalAddress || '部署后分配隧道地址',
    ssh: profile?.domestic?.ssh?.host ? endpoint(profile.domestic.ssh.host, profile.domestic.ssh.port) : '待填写 SSH 地址',
    source: !profile ? '尚未配置公网入口' : !known ? error || read?.message || '服务记录尚未读取' : live ? '当前配置 · 不代表公网已连通' : '历史配置 · 当前状态待核对',
    checkedAt: read?.checkedAt || '', rows };
}

export function renderTopology(root, profile, snapshot, options) {
  const model = topologyModel(profile, snapshot, options);
  for (const key of ['publicHost', 'internalName', 'internalAddress', 'ssh', 'source']) root.querySelector(`[data-topology="${key}"]`).textContent = model[key];
  const checked = Date.parse(model.checkedAt);
  root.querySelector('[data-topology="checkedAt"]').textContent = Number.isFinite(checked) ? `记录时间：${new Date(checked).toLocaleString()}` : '';
  const body = root.querySelector('tbody');
  body.replaceChildren(...model.rows.map(row => {
    const tr = document.createElement('tr');
    for (const key of ['name', 'protocol', 'public', 'tunnel', 'target', 'state']) {
      const td = document.createElement('td'); td.textContent = row[key]; tr.append(td);
    }
    return tr;
  }));
  root.querySelector('[data-topology="empty"]').hidden = model.rows.length > 0;
  root.querySelector('.topology-table-scroll').hidden = model.rows.length === 0;
}
