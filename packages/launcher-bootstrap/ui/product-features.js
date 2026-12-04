/** Optional 1.0 tools share the console's authenticated API and saved deployment. */
export function mountProductFeatures({ api, getState, isConnected = () => true, isPairingView, readProfile, ensureElevation, openServices, showError }) {
  const $ = id => document.getElementById(id);
  let working = false, pairing = null, pairingRevision = null, expiryTimer, view = 'setup';
  let dnsGeneration = 0, domainSignature = '';
  let demoPortDirty = false, observedDemoPort, demoMessage = '';
  let pairingGeneration = 0, pairingVisible = false;
  const displayPairing = () => {
    $('pairing-result').hidden = !pairing;
    $('pairing-origin').textContent = pairing?.origin || '';
    $('pairing-code').textContent = pairing?.deviceCode?.replace(/(\d{3})(?=\d)/g, '$1 ') || '';
    $('pairing-password').textContent = pairing?.password || '';
    $('revoke-pairing').disabled = working || !isConnected() || !pairing?.active;
  };
  const clearPairing = () => { clearTimeout(expiryTimer); if (pairing) pairing.password = ''; pairing = null; pairingRevision = null; displayPairing(); };
  async function pairingAction(action) {
    if (working || !isConnected()) return;
    const generation = ++pairingGeneration;
    working = true; update(getState(), view);
    try {
      await ensureElevation({ purpose: 'administration' });
      const revision = getState()?.revision;
      const result = await api('/api/runtime/pairing', 'POST', { action, expectedRevision: revision });
      clearPairing();
      if (action === 'create' && generation === pairingGeneration && isConnected() && pairingVisible && getState()?.revision === revision) {
        pairing = result; pairingRevision = revision;
        expiryTimer = setTimeout(() => { clearPairing(); $('pairing-status').textContent = '连接码已过期，请重新生成。'; }, Math.max(0, Date.parse(result.expiresAt) - Date.now()));
      }
      if (!pairing && result.password) result.password = '';
      $('pairing-status').textContent = action !== 'create' ? '连接码已撤销。' : pairing
        ? '连接码已生成。配对只传递连接资料，内网访问仍需登录账号。'
        : '页面或连接状态已变化，本次密码不再显示。请重新生成连接码，或撤销本次连接码。';
    } catch (error) { $('pairing-status').textContent = error.message; showError(error); }
    finally { working = false; update(getState(), view); }
  }
  $('create-pairing').addEventListener('click', () => pairingAction('create'));
  $('revoke-pairing').addEventListener('click', () => pairingAction('revoke'));
  $('open-connect').addEventListener('click', () => {
    if (/Electron\//.test(navigator.userAgent)) window.open('qp-tunnel://connect');
    else showError(new Error('请在 QP Tunnel 桌面应用中选择“连接其他设备”；浏览器不能创建系统网络隧道。'));
  });
  $('setup-open-connect').addEventListener('click', () => $('open-connect').click());
  async function demoAction(action) {
    if (working || !isConnected()) return;
    const input = $('demo-port-input');
    if (action !== 'stop' && !input.reportValidity()) return;
    const body = action === 'stop' ? {} : { port: input.value === '' ? 0 : Number(input.value) };
    demoMessage = '';
    working = true; update(getState(), view);
    try {
      const demo = await api('/api/demo/' + action, 'POST', body);
      if (getState()) getState().demo = demo;
      if (demo.running) { input.value = String(demo.port); observedDemoPort = demo.port; demoPortDirty = false; }
      if (action === 'restart') demoMessage = '测试端口已应用。请点击“配置 Demo 公网端口”，更新映射的业务端口并核对 Domestic 放行规则。';
    }
    catch (error) { demoMessage = error.message; showError(error); }
    finally { working = false; update(getState(), view); }
  }
  $('demo-port-input').addEventListener('input', () => { demoPortDirty = true; demoMessage = ''; update(getState(), view); });
  $('demo-port-input').addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); demoAction(getState()?.demo?.running ? 'restart' : 'start'); }
  });
  $('demo-apply-port').addEventListener('click', () => demoAction('restart'));
  $('demo-start').addEventListener('click', () => demoAction('start'));
  $('demo-stop').addEventListener('click', () => demoAction('stop'));
  $('demo-map').addEventListener('click', async () => { try { if (isConnected() && getState()?.demo?.running) await openServices(getState().demo); } catch (error) { showError(error); } });
  $('check-domain').addEventListener('click', async () => {
    const generation = ++dnsGeneration;
    $('check-domain').disabled = true; $('domain-check-result').textContent = '正在检查 DNS…';
    try {
      const result = await api('/api/domain/check', 'POST', { profile: readProfile() });
      if (generation === dnsGeneration) $('domain-check-result').textContent = result.message + (result.addresses.length ? ' 当前解析：' + result.addresses.join('、') : '');
    } catch (error) { if (generation === dnsGeneration) { $('domain-check-result').textContent = error.message; showError(error); } }
    finally { if (generation === dnsGeneration) $('check-domain').disabled = false; }
  });
  function formChanged() {
    const profile = readProfile(); if (!profile) return;
    const signature = JSON.stringify([profile.access.publicBaseUrl, profile.network.endpoint.host, profile.domestic.ssh.host, profile.access.tls.mode]);
    if (signature !== domainSignature) { domainSignature = signature; dnsGeneration++; $('domain-check-result').textContent = ''; $('check-domain').disabled = false; }
    let host;
    try { host = new URL(profile.access.publicBaseUrl).hostname; } catch { $('domain-guidance').textContent = '填写公网入口后，可检查域名解析。'; return; }
    const normalize = value => value.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    host = normalize(host);
    const endpoint = normalize(profile.network.endpoint.host || profile.domestic.ssh.host);
    const target = endpoint === host ? normalize(profile.domestic.ssh.host) : endpoint;
    const ip = /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':');
    $('domain-guidance').textContent = ip ? '当前使用 IP 入口。自动证书需要一个指向公网服务器的域名。'
      : (target === host ? '公网入口与服务器地址使用同一域名，请先核对云服务器的公网 IP；不要设置指向自身的 CNAME。'
        : `请在 DNS 服务商设置 ${host} → ${target}（${/^\d+\.\d+\.\d+\.\d+$/.test(target) ? 'A' : target.includes(':') ? 'AAAA' : 'CNAME'} 记录），目标应为 Domestic 的公网地址。`) + (profile.access.tls.mode === 'letsencrypt' ? ' 云安全组与防火墙需开放 TCP 80，供签发及续期使用。' : '');
  }
  function update(state, nextView) {
    const connected = isConnected(), blocked = working || !connected;
    const nextPairingVisible = isPairingView ? isPairingView() : nextView === 'overview';
    if (view !== nextView || pairingVisible && !nextPairingVisible || !connected) {
      pairingGeneration++;
      if (pairing) $('pairing-status').textContent = '连接码已隐藏。如需分享请重新生成，或撤销已有连接码。';
      clearPairing();
    }
    view = nextView;
    pairingVisible = nextPairingVisible;
    if (pairing && (pairingRevision !== state?.revision || Date.parse(pairing.expiresAt) <= Date.now())) {
      clearPairing(); $('pairing-status').textContent = '连接码已过期或部署已变化，请重新生成。';
    }
    const deployed = Boolean(state?.runtime?.status?.profileRevision && state?.profile);
    $('create-pairing').disabled = blocked || !deployed || state?.profile?.access.tls.mode !== 'letsencrypt';
    $('pairing-help').textContent = state?.profile?.access.tls.mode === 'letsencrypt'
      ? '自建部署首次填写公网入口，再输入设备码和一次性数字密码；无需传递文件。配对后使用现有账号登录内网。'
      : '免文件配对需要可信公网 HTTPS 域名；IP / 私有 CA 部署请使用下方连接资料文件。';
    displayPairing();
    // Revocation remains available after the plaintext password has been cleared.
    $('revoke-pairing').disabled = blocked || !deployed;
    const demo = state?.demo;
    const portInput = $('demo-port-input');
    if (demo?.running && observedDemoPort !== demo.port) {
      if (!demoPortDirty) portInput.value = String(demo.port);
      observedDemoPort = demo.port;
    }
    const pendingPort = demo?.running && (portInput.value === '' || Number(portInput.value) !== demo.port || !portInput.validity.valid);
    portInput.disabled = blocked;
    $('demo-apply-port').hidden = !demo?.running;
    $('demo-apply-port').disabled = blocked || !pendingPort;
    $('demo-start').disabled = blocked || demo?.running === true; $('demo-stop').disabled = blocked || !demo?.running; $('demo-map').disabled = blocked || !demo?.running || !deployed;
    $('demo-map').disabled ||= Boolean(pendingPort);
    $('demo-details').hidden = !connected || !demo?.running;
    $('demo-url').textContent = demo?.url || ''; $('demo-port').textContent = demo?.port || ''; $('demo-instance').textContent = demo?.instanceId || '';
    $('demo-status').textContent = !connected ? '控制台连接中断，测试服务状态待确认。重连后可继续操作。' : demoMessage || (demo?.running
      ? pendingPort ? `端口修改尚未应用，测试服务仍在 ${demo.port} 运行。请先应用端口，再配置公网映射。` : '测试服务运行中。配置公网映射后，请从另一网络访问公网地址并核对实例标识。'
      : '尚未启动。');
    $('demo-domestic-guidance').textContent = '公网测试前，请在 Domestic 云服务器的安全组和主机防火墙放行所选公网端口（TCP）。'
      + (demo?.running ? `新建映射默认 TCP ${demo.port}；如已修改公网端口，以“服务端口”页的 Domestic 端口为准。` : '具体端口以“服务端口”页的 Domestic 端口为准。');
    const service = state?.runtime?.service?.status, phase = state?.runtime?.status;
    const running = service?.ready === true || phase?.phase === 'ready';
    $('device-summary').textContent = `${state?.device?.name || '这台电脑'}${state?.device?.id ? ' · ' + state.device.id : ''} · ${!connected ? '控制台已断开，后台状态待确认' : running ? '后台运行中' : service?.state === 'Stopped' ? '后台已停止' : '后台状态待确认'}`;
  }
  window.addEventListener('pagehide', () => { pairingGeneration++; clearPairing(); });
  return { update, formChanged };
}
