/** Optional 1.0 tools share the console's authenticated API and saved deployment. */
export function mountProductFeatures({ api, getState, isConnected = () => true, isPairingView, readProfile, ensureElevation, openServices, publishDemo, showError }) {
  const $ = id => document.getElementById(id);
  let working = false, pairing = null, pairingRevision = null, view = 'setup';
  let dnsGeneration = 0, domainSignature = '';
  let demoPortDirty = false, observedDemoPort, demoMessage = '';
  let pairingGeneration = 0, pairingVisible = false;
  const displayPairing = () => {
    $('pairing-result').hidden = !pairing;
    $('pairing-origin').textContent = pairing?.origin || '';
    $('pairing-code').textContent = pairing?.deviceCode?.replace(/(\d{3})(?=\d)/g, '$1 ') || '';
    $('pairing-password').textContent = pairing?.password || '';
    $('pairing-password-state').textContent = pairing?.password ? '请保存此密码；关闭显示不会更换密码。' : pairing?.active ? '密码已设置。不会自动更换；忘记时请手动更换。' : '尚未开启设备密码连接。';
    $('create-pairing').textContent = pairing?.active ? '手动更换密码' : '开启设备密码连接';
    $('revoke-pairing').disabled = working || !isConnected() || !pairing?.active;
  };
  const clearPassword = () => { if (pairing) pairing.password = ''; displayPairing(); };
  const clearPairing = () => { clearPassword(); pairing = null; pairingRevision = null; displayPairing(); };
  async function pairingAction(action) {
    if (working || !isConnected()) return;
    const generation = ++pairingGeneration;
    working = true; update(getState(), view);
    try {
      await ensureElevation({ purpose: 'administration' });
      const revision = getState()?.revision;
      const result = await api('/api/runtime/pairing', 'POST', { action: 'device-' + action, expectedRevision: revision }, { timeoutMs: 45_000 });
      clearPairing();
      if (generation === pairingGeneration && isConnected() && pairingVisible && getState()?.revision === revision) {
        pairing = result; pairingRevision = revision;
      }
      if (!pairing && result.password) result.password = '';
      $('pairing-status').textContent = !pairing ? '页面或连接状态已变化，密码显示已清除。密码不会自动更换；请重新查看设备状态。'
        : result.peerRevocation?.status === 'pending' ? '密码设置已保存；旧连接断开尚待确认，请点击“刷新状态”重试确认。'
        : action === 'revoke' ? '设备密码连接已关闭，旧连接授权已撤销。已发布的公网服务仍可按原地址访问。'
        : action === 'rotate' ? '设备密码已设置。其他电脑凭设备码和此密码，只能连接本机明确发布的服务端口。'
        : result.ready === false || result.available === false ? '需先升级公网服务组件，确认发布端口隔离已生效，才能开启设备密码连接。'
        : result.active ? '设备密码连接已开启。密码仅在手动更换时改变。' : '设备密码连接未开启。';
    } catch (error) { $('pairing-status').textContent = error.message; showError(error); }
    finally { working = false; update(getState(), view); }
  }
  $('create-pairing').addEventListener('click', () => pairingAction('rotate'));
  $('revoke-pairing').addEventListener('click', () => pairingAction('revoke'));
  $('refresh-pairing').addEventListener('click', () => pairingAction('status'));
  $('open-connect').addEventListener('click', () => {
    if (/Electron\//.test(navigator.userAgent)) window.open('qp-tunnel://connect');
    else showError(new Error('请在 QP Tunnel 桌面应用中选择“连接其他设备”；浏览器不能创建系统网络隧道。'));
  });
  $('setup-open-connect').addEventListener('click', () => $('open-connect').click());
  async function demoAction(action) {
    if (working || !isConnected()) return;
    if (action === 'start' && publishDemo && !(getState()?.profile && getState()?.runtime?.status?.profileRevision)) {
      showError(new Error('请先完成本机与公网服务器部署，再启动公网测试。')); return;
    }
    const input = $('demo-port-input');
    if (action !== 'stop' && !input.reportValidity()) return;
    const body = action === 'stop' || action === 'start' && input.value === '' ? {} : { port: input.value === '' ? 0 : Number(input.value) };
    demoMessage = action === 'start' ? '正在准备测试服务，必要时请确认系统授权窗口…' : action === 'restart' ? '正在更新测试端口和公网映射…' : '正在关闭测试服务及其映射…';
    working = true; update(getState(), view);
    try {
      if (getState()?.profile && getState()?.runtime?.status?.profileRevision) await ensureElevation({ purpose: 'administration' });
      let demo = await api('/api/demo/' + action, 'POST', body, { timeoutMs: 120_000 });
      if (getState()) getState().demo = demo;
      if (publishDemo && (action === 'start' || action === 'restart' && demo.publication?.state !== 'published')) {
        demoMessage = '正在应用 Demo 公网映射…'; update(getState(), view);
        demo = await publishDemo(demo);
        if (getState()) getState().demo = demo;
      }
      if (demo.running) { input.value = String(demo.port); observedDemoPort = demo.port; demoPortDirty = false; }
      demoMessage = '';
    }
    catch (error) {
      demoMessage = error.message; showError(error);
      if (action === 'start' && error.code === 'DEMO_PORT_IN_USE') {
        try { await openServices({ ...getState().demo, port: body.port || getState().demo?.savedPort }); }
        catch (configurationError) { showError(configurationError); }
      }
    }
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
    const connected = isConnected(), blocked = working || !connected || state?.demo?.publication?.busy === true;
    const nextPairingVisible = isPairingView ? isPairingView() : nextView === 'overview';
    if (view !== nextView || pairingVisible && !nextPairingVisible || !connected) {
      pairingGeneration++;
      if (pairing?.password) $('pairing-status').textContent = '密码显示已隐藏，原密码仍有效；只会在你手动更换时改变。';
      clearPassword();
    }
    view = nextView;
    pairingVisible = nextPairingVisible;
    if (pairing && pairingRevision !== state?.revision) {
      clearPairing(); $('pairing-status').textContent = '部署已变化，请重新读取设备信息。';
    }
    const deployed = Boolean(state?.runtime?.status?.profileRevision && state?.profile);
    $('create-pairing').disabled = blocked || !deployed;
    $('refresh-pairing').disabled = blocked || !deployed;
    $('pairing-help').textContent = state?.profile?.access.tls.mode === 'letsencrypt'
      ? '另一台电脑首次填写公网入口，再输入本机设备码和设备密码。无需注册账号；仅可访问你明确发布的服务。'
      : 'IP / 私有证书入口：另一台电脑首次导入下方连接资料，确认服务器身份；之后使用设备码和设备密码连接。';
    displayPairing();
    // Revocation remains available after the plaintext password has been cleared.
    $('revoke-pairing').disabled = blocked || !deployed;
    const demo = state?.demo;
    const portInput = $('demo-port-input');
    const selectedPort = demo?.running ? demo.port : demo?.savedPort;
    if (selectedPort && observedDemoPort !== selectedPort) {
      if (!demoPortDirty) portInput.value = String(selectedPort);
      observedDemoPort = selectedPort;
    }
    const pendingPort = demo?.running && (portInput.value === '' || Number(portInput.value) !== demo.port || !portInput.validity.valid);
    portInput.disabled = blocked;
    $('demo-apply-port').hidden = !demo?.running;
    $('demo-apply-port').disabled = blocked || !pendingPort;
    $('demo-start').textContent = demo?.running && demo?.publication?.state !== 'published' ? '重新发布 Demo' : '启动并发布 Demo';
    $('demo-start').disabled = blocked || demo?.running === true && demo?.publication?.state === 'published'; $('demo-stop').disabled = blocked || !demo?.running; $('demo-map').disabled = blocked || !demo?.running || !deployed;
    $('demo-map').disabled ||= Boolean(pendingPort);
    $('demo-details').hidden = !connected || !demo?.running;
    $('demo-url').textContent = demo?.url || ''; $('demo-port').textContent = demo?.port || ''; $('demo-instance').textContent = demo?.instanceId || '';
    const publication = demo?.publication;
    $('demo-status').textContent = !connected ? '控制台连接中断，测试服务状态待确认。重连后可继续操作。' : demoMessage || (demo?.running
      ? pendingPort ? `修改尚未应用，测试服务仍在 ${demo.port} 运行。应用端口后会同步更新映射。`
        : publication?.state === 'published' ? publication.applied?.access === 'h2i' ? '映射已应用，仅允许已连接设备访问。可在端口设置中改为公网访问。' : '公网映射已应用，请通过下方地址从另一网络验证。'
        : publication?.error?.message || '本机测试服务运行中，公网映射尚未确认。可打开端口设置处理后重试发布。'
      : '尚未启动。');
    $('demo-public-details').hidden = !connected || !demo?.running || !publication?.publicUrl || publication.state !== 'published';
    $('demo-public-url').textContent = publication?.publicUrl || '';
    try {
      const url = new URL(publication?.publicUrl);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error();
      $('demo-public-url').href = url.href;
    } catch { $('demo-public-url').removeAttribute('href'); }
    $('demo-domestic-guidance').textContent = publication?.state === 'published' && publication.applied?.access === 'h2i' ? '此 Demo 未开放公网入口，访问范围以端口设置为准。' : '公网测试前，请在 Domestic 云服务器的安全组和主机防火墙放行所选公网端口（TCP）。'
      + (demo?.running ? `本次使用 TCP ${publication?.service?.domesticPort ?? demo.port}。` : '具体端口以“发布服务”中的公网端口为准。');
    const service = state?.runtime?.service?.status, phase = state?.runtime?.status;
    const running = service?.ready === true || phase?.phase === 'ready';
    $('device-summary').textContent = `${state?.device?.name || '这台电脑'}${state?.device?.id ? ' · ' + state.device.id : ''} · ${!connected ? '控制台已断开，后台状态待确认' : running ? '后台运行中' : service?.state === 'Stopped' ? '后台已停止' : '后台状态待确认'}`;
  }
  const hidePassword = () => { pairingGeneration++; clearPassword(); };
  window.addEventListener('pagehide', hidePassword);
  window.qpWorkspace?.onDeactivate?.(hidePassword);
  return { update, formChanged };
}
