import { app, BrowserWindow, Menu, Tray, nativeImage, dialog, shell, session } from 'electron';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { parseDesktopArguments, consoleLink, isConsoleRequest, isConsoleUrl, quitDecision, resolveDesktopExternalUrl } from '../src/policy.mjs';
import { launchBackend } from '../src/backend-client.mjs';
import { launchConnect, isConnectLaunchLink } from '../src/mode.mjs';

const desktopRoot = fileURLToPath(new URL('../', import.meta.url));
const packageRoot = fileURLToPath(new URL('../../../', import.meta.url));
app.setName('QP Tunnel');
const argumentsOffset = app.isPackaged ? 1 : 2;
const options = parseDesktopArguments(process.argv.slice(argumentsOffset), {
  root: packageRoot, stateDir: join(app.getPath('appData'), 'QPJoy', 'InternalDesktop'), port: 0, show: true
});
options.desktopRoot = desktopRoot;
options.node ??= join(options.root, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
if (!options.developmentMode) options.bundleFile ??= join(options.root, 'runtime-bundle.json');
app.setPath('userData', options.userDataDir ?? join(options.stateDir, 'desktop'));
if (options.smokeOutput && !options.show) app.disableHardwareAcceleration();
if (!app.requestSingleInstanceLock()) { console.log('已通知正在运行的 QP Tunnel 显示窗口。'); app.quit(); }
else {
  let window, tray, backend, origin, launchUrl, quitting = false, quitPending = false;
  const show = () => { if (window && !window.isDestroyed()) { window.show(); if (window.isMinimized()) window.restore(); window.focus(); } };
  const report = error => dialog.showMessageBox(window && !window.isDestroyed() ? window : undefined,
    { type: 'error', title: 'QP Tunnel', message: '操作未完成', detail: error.message });
  const openWeb = () => { if (launchUrl) void shell.openExternal(launchUrl).catch(report); };
  const openConnect = () => {
    const child = launchConnect({ packaged: app.isPackaged, executable: process.execPath, entry: join(desktopRoot, 'electron', 'main.mjs') });
    child.once('error', report);
  };
  const requestQuit = async () => {
    if (quitPending || quitting) return;
    quitPending = true;
    try {
      if (backend && !backend.finished) {
        const status = (await backend.request('status')).status, decision = quitDecision(status);
        if (decision === 'busy') {
          show(); await dialog.showMessageBox(window, { type: 'info', title: '安装仍在继续',
            message: '请等待当前任务结束后退出。', detail: '可以关闭窗口，QP Tunnel 会留在托盘继续执行。' }); return;
        }
        let confirmTemporary = false;
        if (decision === 'temporary-runtime') {
          const answer = await dialog.showMessageBox(window, { type: 'question', buttons: ['继续运行', '停止临时服务并退出'],
            defaultId: 0, cancelId: 0, title: '退出 QP Tunnel', message: '这台电脑正在运行尚未交接的临时服务。',
            detail: '退出会停止这些临时服务。已经安装为系统服务的后台不受影响。' });
          if (answer.response !== 1) return; confirmTemporary = true;
        }
        const result = await backend.request('quit', { confirmTemporary });
        if (result.decision !== 'closed') { show(); await dialog.showMessageBox(window, { type: 'info', message: '后台有新任务，请稍后再退出。' }); return; }
      }
      quitting = true; tray?.destroy(); window?.destroy(); app.quit();
    } catch (error) { await report(error); }
    finally { quitPending = false; }
  };
  app.on('second-instance', show);
  app.on('activate', show);
  app.on('window-all-closed', () => {});
  app.on('before-quit', event => { if (!quitting) { event.preventDefault(); void requestQuit(); } });
  void app.whenReady().then(async () => {
    await stat(options.node);
    console.log('正在启动本机后台并校验安装包…');
    backend = launchBackend(options);
    const ready = await backend.ready;
    origin = ready.url; launchUrl = consoleLink(origin, ready.token);
    console.log('本机后台已就绪，正在载入界面…');
    // This partition is memory-only. Tokens and passwords never enter Electron's disk session.
    const browserSession = session.fromPartition(`qpjoy-internal-${ready.instance.instanceId}`);
    browserSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    browserSession.setPermissionCheckHandler(() => false);
    browserSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !isConsoleRequest(details.url, origin) }));
    const iconRoot = join(packageRoot, 'console', 'brand');
    const image = nativeImage.createFromPath(join(iconRoot, 'qpjoy-icon.png'));
    window = new BrowserWindow({ title: 'QP Tunnel · Internal', width: 1240, height: 840, minWidth: 920, minHeight: 640,
      show: false, backgroundColor: '#f5f6fa', icon: image,
      webPreferences: { session: browserSession, contextIsolation: true, sandbox: true, nodeIntegration: false,
        webSecurity: true, allowRunningInsecureContent: false, webviewTag: false } });
    window.webContents.setWindowOpenHandler(({ url }) => {
      if (isConnectLaunchLink(url)) { openConnect(); return { action: 'deny' }; }
      // Resolve against authenticated, current management and applied-service
      // state; a renderer cannot authorize another host, path or port.
      void (async () => {
        const target = await resolveDesktopExternalUrl(url, { read: async path => {
          try {
            const response = await fetch(`${origin}${path}`, { headers: { Authorization: `Bearer ${ready.token}` }, redirect: 'error', signal: AbortSignal.timeout(10000) });
            if (!response.ok) throw new Error();
            return await response.json();
          } catch { throw new Error('无法核对已保存的入口或当前生效服务，请刷新本机连接和服务状态后重试。'); }
        } });
        await shell.openExternal(target);
      })().catch(report);
      return { action: 'deny' };
    });
    window.webContents.on('will-navigate', (event, url) => { if (!isConsoleUrl(url, origin, { document: true })) event.preventDefault(); });
    window.webContents.on('will-redirect', (event, url) => { if (!isConsoleUrl(url, origin, { document: true })) event.preventDefault(); });
    window.webContents.on('will-attach-webview', event => event.preventDefault());
    window.on('close', event => { if (!quitting) { event.preventDefault(); window.hide(); } });
    const menu = [{ label: 'QP Tunnel', submenu: [
      { label: '发布本机服务', click: show }, { label: '连接其他设备', click: openConnect }, { label: '在浏览器打开', click: openWeb }, { type: 'separator' },
      { label: '退出 QP Tunnel', click: () => { void requestQuit(); } }
    ] }, { label: '编辑', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
      { label: '视图', submenu: [{ role: 'reload' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }] }];
    Menu.setApplicationMenu(Menu.buildFromTemplate(menu));
    tray = new Tray(image.resize({ width: 24, height: 24 })); tray.setToolTip('QP Tunnel · Internal');
    tray.setContextMenu(Menu.buildFromTemplate(menu[0].submenu)); tray.on('click', show);
    let loadingDeadline;
    try {
      await Promise.race([
        window.loadURL(launchUrl).catch(() => { throw new Error('QP Tunnel 界面加载失败，请从原启动窗口查看后台状态后重试。'); }),
        new Promise((_, reject) => { loadingDeadline = setTimeout(() => reject(new Error('QP Tunnel 界面加载超过 30 秒，请检查本机环境后重试。')), 30000); })
      ]);
    } finally { clearTimeout(loadingDeadline); }
    if (options.show) {
      show();
      console.log(`QP Tunnel 窗口已显示（PID ${process.pid}）。终端会保持运行；请从应用菜单退出。`);
    }
    if (options.smokeOutput) {
      await mkdir(options.smokeOutput, { recursive: true });
      let result;
      for (let attempt = 0; attempt < 100; attempt++) {
        result = await window.webContents.executeJavaScript(`({title:document.title,nodeRequire:typeof require,connection:document.getElementById('connection-label')?.textContent,viewport:innerWidth,scrollWidth:document.documentElement.scrollWidth,steps:document.querySelectorAll('[data-step]').length,hasOverview:!!document.querySelector('button[data-view="overview"]'),hasAdvanced:!!document.querySelector('button[data-view="advanced"]'),bodyText:document.body.innerText.slice(0,400)})`);
        if (result.connection === '本机已连接') break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      if (result.nodeRequire !== 'undefined' || result.connection !== '本机已连接' || result.scrollWidth > result.viewport || !result.title.includes('QP Tunnel')
          || result.steps !== 3 || !result.hasOverview || !result.hasAdvanced) throw new Error('桌面界面加载或沙箱检查未通过。');
      result.visibleStartup = options.show;
      result.firstShowVisible = window.isVisible();
      result.hardwareAccelerationDisabledForTest = !options.show;
      if (options.show && !result.firstShowVisible) throw new Error('界面已加载，但正常启动未显示窗口。');
      const screenshot = await window.webContents.capturePage();
      window.close();
      const afterHide = await fetch(`${origin}/api/instance`).then(response => response.json());
      result.closeHidesWindow = !window.isVisible(); result.backendSurvivesWindowClose = afterHide.instance.instanceId === ready.instance.instanceId;
      if (!result.closeHidesWindow || !result.backendSurvivesWindowClose) throw new Error('关闭窗口影响了后台。');
      await writeFile(join(options.smokeOutput, 'desktop.png'), screenshot.toPNG());
      await writeFile(join(options.smokeOutput, 'result.json'), JSON.stringify({ ...result, instance: ready.instance,
        electronVersion: process.versions.electron, backendUsesNode: true, installationExecuted: false }, null, 2) + '\n');
      await requestQuit();
    }
  }).catch(async error => {
    console.error(`QP Tunnel 启动失败：${error.message}`);
    if (options.smokeOutput) { await mkdir(options.smokeOutput, { recursive: true }).catch(() => {});
      await writeFile(join(options.smokeOutput, 'error.json'), JSON.stringify({ error: error.message }) + '\n').catch(() => {}); }
    else await report(error);
    if (backend && !backend.finished) try { await backend.request('quit'); } catch { /* Never force-terminate a running backend. */ }
    quitting = true; app.exit(1);
  });
}
