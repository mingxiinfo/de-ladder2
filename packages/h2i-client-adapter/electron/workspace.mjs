import { app, BrowserWindow, Menu, Tray, nativeImage, dialog, ipcMain, session } from 'electron';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { prepareClientUserData } from '../src/runtime-mode.mjs';
import { createConnectController } from './connect-controller.mjs';
import { workspaceRoute, trustedWorkspaceFrame, closeWorkspace } from './workspace-policy.mjs';

const directory = dirname(fileURLToPath(import.meta.url));
const shellUrl = new URL('../ui/workspace/index.html', import.meta.url).href;

/** Both launch commands enter this one shell. Publishing is an optional, lazy capability. */
export async function startWorkspace({ runtimeMode, createPublishController, createConnectionController = createConnectController, initialRoute = 'connect', show = true, smokeOutput, userDataDir, smoke } = {}) {
  app.setName('QP Tunnel');
  if (process.platform === 'win32') app.setAppUserModelId('com.qpjoy.connect');
  const clientData = await prepareClientUserData({ appData: app.getPath('appData'), ...(smokeOutput ? { smokeOutput } : {}) });
  app.setPath('userData', userDataDir ?? clientData);
  if (smokeOutput && !show) app.disableHardwareAcceleration();
  if (!app.requestSingleInstanceLock({ route: initialRoute })) { app.quit(); return; }
  let window, tray, connect, publish, active, route = workspaceRoute(initialRoute) ?? 'connect', quitting = false, quittingPending = false;
  let navigation = Promise.resolve();
  const showWindow = () => { if (window && !window.isDestroyed()) { window.show(); if (window.isMinimized()) window.restore(); window.focus(); } };
  const report = error => dialog.showMessageBox(window && !window.isDestroyed() ? window : undefined, { type: 'error', title: 'QP Tunnel', message: '操作未完成', detail: error.message });
  const bounds = () => { const [width, height] = window.getContentSize(); for (const item of [connect, publish]) item?.view.setBounds({ x: 220, y: 0, width: Math.max(1, width - 220), height }); };
  const status = (phase, message = '') => window.webContents.send('qp-workspace:status', { route, phase, message });
  async function navigate(next) {
    if (!workspaceRoute(next)) throw new Error('不支持的工作空间页面。');
    if (quittingPending || quitting) throw new Error('正在核对退出状态，请稍候。');
    route = next;
    if (active) { active.view.webContents.send('qp-workspace:deactivate'); active.view.setVisible(false); active = null; }
    status('loading', '正在读取本机状态…');
    try {
      let controller;
      if (next === 'connect') {
        if (!connect) { connect = await createConnectionController({ ownerWindow: window, userDataDir: app.getPath('userData'), runtimeMode }); connect.view.setVisible(false); window.contentView.addChildView(connect.view); }
        await connect.load();
        controller = connect;
      } else {
        if (!createPublishController) { status('unavailable', '发布本机服务需要完整桌面版。\n请在目标内网电脑打开完整桌面版，选择“部署公网入口”。'); return; }
        if (!publish) { publish = await createPublishController({ ownerWindow: window, navigate: scheduleNavigation,
          preload: join(directory, 'workspace-preload.cjs'), report }); publish.view.setVisible(false); window.contentView.addChildView(publish.view); }
        await publish.load?.();
        controller = publish;
      }
      bounds(); active = controller; controller.view.setVisible(true);
      controller.view.webContents.send('qp-workspace:navigate', next);
      controller.view.webContents.focus(); status('ready');
    } catch (error) { status('failed', error.message); }
  }
  function scheduleNavigation(next) {
    if (!workspaceRoute(next)) return Promise.reject(new Error('不支持的工作空间页面。'));
    const result = navigation.then(() => navigate(next)); navigation = result.catch(() => {}); return result;
  }
  async function requestQuit() {
    if (quitting || quittingPending) return;
    quittingPending = true;
    try {
      await navigation;
      connect?.suspend();
      const result = await closeWorkspace({ connect, publish, confirmTemporary: async () => (await dialog.showMessageBox(window, {
        type: 'question', title: '退出 QP Tunnel', buttons: ['继续运行', '停止临时服务并退出'], defaultId: 0, cancelId: 0,
        message: '这台电脑正在运行尚未交接的临时服务。', detail: '退出会停止这些临时服务和当前设备连接。已经安装为系统服务的后台不受影响。' })).response === 1 });
      if (result.decision !== 'closed') {
        if (result.decision !== 'cancelled') { showWindow(); await dialog.showMessageBox(window, { type: 'info', message: '当前操作仍在继续，请稍后再退出。', detail: '关闭窗口可以保留后台任务和设备连接。' }); }
        return result;
      }
      if (result.remoteReleasePending) await dialog.showMessageBox(window, { type: 'info', message: '本机隧道与 DNS 已清理', detail: '远端暂不可达，租约释放尚未确认；服务端仍按原授权和有效期管理。' });
      quitting = true; ipcMain.removeHandler('qp-workspace:navigate'); tray?.destroy();
      connect?.destroy(); publish?.destroy(); window.destroy(); app.quit(); return result;
    } catch (error) { showWindow(); await report(error); return { decision: 'failed' }; }
    finally { if (!quitting) connect?.resume(); quittingPending = false; }
  }
  app.on('second-instance', (_event, _args, _directory, data) => { showWindow(); if (workspaceRoute(data?.route)) { if (window) void scheduleNavigation(data.route).catch(report); else route = data.route; } });
  app.on('activate', showWindow); app.on('window-all-closed', () => {});
  app.on('before-quit', event => { if (!quitting) { event.preventDefault(); void requestQuit(); } });
  // Finish entry-module evaluation before awaiting Electron readiness.
  const ready = app.whenReady().then(async () => {
  const browserSession = session.fromPartition(`qp-workspace-${randomUUID()}`);
  browserSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  browserSession.setPermissionCheckHandler(() => false);
  const uiRoot = new URL('../ui/', import.meta.url).href;
  browserSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith(uiRoot) }));
  const icon = nativeImage.createFromPath(join(directory, '../ui/assets/qpjoy-icon.png'));
  window = new BrowserWindow({ title: 'QP Tunnel', width: 1240, height: 840, minWidth: 920, minHeight: 640, show: false, icon, backgroundColor: '#f7f8fd',
    webPreferences: { session: browserSession, preload: join(directory, 'workspace-preload.cjs'), contextIsolation: true,
      nodeIntegration: false, sandbox: true, webSecurity: true, webviewTag: false } });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault()); window.webContents.on('will-redirect', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.on('resize', bounds); window.on('close', event => { if (!quitting) { event.preventDefault(); active?.view.webContents.send('qp-workspace:deactivate'); window.hide(); } });
  ipcMain.handle('qp-workspace:navigate', (event, next) => {
    if (!trustedWorkspaceFrame(event, window.webContents, shellUrl) && !connect?.owns(event) && !publish?.owns(event)) throw new Error('Workspace IPC sender is not trusted');
    return scheduleNavigation(next);
  });
  const routeItem = (label, route) => ({ label, click: () => { showWindow(); void scheduleNavigation(route).catch(report); } });
  const items = [routeItem('连接设备', 'connect'),
    { label: '内网穿透', submenu: [routeItem('部署公网入口', 'setup'), routeItem('本机设备', 'device'), routeItem('发布服务', 'services'), routeItem('设备拓扑', 'topology')] },
    { label: '设置', click: () => { showWindow(); void scheduleNavigation('settings').catch(report); } }, { type: 'separator' },
    { label: '退出 QP Tunnel', accelerator: 'CmdOrCtrl+Q', click: () => { void requestQuit(); } }];
  Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: 'QP Tunnel', submenu: items },
    { label: '编辑', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] }]));
  tray = new Tray(icon.resize({ width: 24, height: 24 })); tray.setToolTip('QP Tunnel'); tray.setContextMenu(Menu.buildFromTemplate(items)); tray.on('click', showWindow);
  await window.loadURL(shellUrl); await scheduleNavigation(route);
  if (show) showWindow();
  const context = { window, navigate: scheduleNavigation, requestQuit, get connect() { return connect; }, get publish() { return publish; }, get route() { return route; } };
  if (smokeOutput) {
    try {
      await mkdir(smokeOutput, { recursive: true });
      const result = smoke ? await smoke(context) : await defaultWorkspaceSmoke(context, smokeOutput);
      await writeFile(join(smokeOutput, 'result.json'), JSON.stringify({ ...result, unifiedWindow: true, electronVersion: process.versions.electron }, null, 2) + '\n');
      const quit = await requestQuit(); if (quit?.decision !== 'closed') throw new Error('隔离工作空间未能正常清理退出。');
    } catch (error) { await writeFile(join(smokeOutput, 'error.json'), JSON.stringify({ error: error.message }) + '\n'); throw error; }
  }
  return context;
  });
  return { ready };
}

async function defaultWorkspaceSmoke(context, output) {
  const shell = await context.window.webContents.executeJavaScript(`({title:document.title,nodeRequire:typeof require,routes:[...document.querySelectorAll('[data-route]')].map(x=>x.dataset.route),nativeBridge:typeof window.nativeH2i})`);
  if (shell.title !== 'QP Tunnel' || shell.nodeRequire !== 'undefined' || shell.nativeBridge !== 'undefined' || shell.routes.join(',') !== 'connect,setup,device,services,topology,settings') throw new Error('工作空间导航或隔离检查失败。');
  await context.navigate('connect'); const original = context.connect;
  let connection;
  for (let attempt = 0; attempt < 100; attempt++) {
    connection = await original.view.webContents.executeJavaScript(`(async()=>{const state=await window.nativeH2i.state();return {title:document.title,state,bridge:typeof window.nativeH2i.login,nodeRequire:typeof require,embedded:window.qpWorkspace?.embedded};})()`);
    if (original.lifecycle().ready) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (connection.bridge !== 'function' || connection.nodeRequire !== 'undefined' || !connection.embedded) throw new Error('连接页 IPC 或隔离检查失败。');
  await context.navigate('device'); await context.navigate('connect');
  if (context.connect !== original) throw new Error('导航重建了连接控制器。');
  context.window.showInactive(); await new Promise(resolve => setTimeout(resolve, 150));
  await writeFile(join(output, 'workspace.png'), (await context.window.webContents.capturePage()).toPNG());
  await writeFile(join(output, 'connection.png'), (await original.view.webContents.capturePage()).toPNG());
  context.window.close(); const closeHidesWindow = !context.window.isVisible();
  if (!closeHidesWindow || original.view.webContents.isDestroyed()) throw new Error('关闭窗口销毁了设备连接。');
  return { shell, connection, closeHidesWindow, retainsConnectionOnNavigation: true, installationExecuted: false };
}
