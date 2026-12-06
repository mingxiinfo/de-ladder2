import { app, BrowserWindow, WebContentsView, dialog, ipcMain, session } from 'electron';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { loadClientEngine } from '../src/development-engine.mjs';
import { registerNativeH2iBridge } from '../src/electron.mjs';
import { installElectronProfileTrust, applicationTrustOrigin } from '../src/transport.mjs';
import { createWindowsNetworkHost } from '../src/windows-host.mjs';
import { createMacNetworkHost } from '../src/macos-host.mjs';
import { createConnectionStore } from '../src/connection-store.mjs';
import { clearOwnedApplicationSessions } from '../src/application-sessions.mjs';
import { trustedWorkspaceFrame } from './workspace-policy.mjs';

const directory = dirname(fileURLToPath(import.meta.url));

/** One retained connection controller; navigation never changes its resource owner. */
export async function createConnectController({ ownerWindow, userDataDir, runtimeMode }) {
  const { core, wireguard, wireguardCore } = await loadClientEngine({ sourceRoot: runtimeMode.sourceRoot, packaged: runtimeMode.packaged });
  const pageUrl = new URL('../ui/index.html', import.meta.url).href;
  const browserSession = session.fromPartition(`qp-connect-ui-${randomUUID()}`);
  browserSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  browserSession.setPermissionCheckHandler(() => false);
  const uiRoot = new URL('../ui/', import.meta.url).href;
  browserSession.webRequest.onBeforeRequest((details, callback) => {
    let allowed = false;
    try { const value = new URL(details.url); allowed = value.protocol === 'file:' && value.href.startsWith(uiRoot); } catch {}
    callback({ cancel: !allowed });
  });
  const view = new WebContentsView({ webPreferences: { session: browserSession, preload: join(directory, 'preload.cjs'),
    contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, webviewTag: false } });
  view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  view.webContents.on('will-navigate', event => event.preventDefault());
  view.webContents.on('will-redirect', event => event.preventDefault());
  view.webContents.on('will-attach-webview', event => event.preventDefault());
  const applicationWindows = new Set(), trustedSessions = new Map();
  let applicationEpoch = 0;
  async function onConnectionChanged() { applicationEpoch++; await clearOwnedApplicationSessions(applicationWindows, trustedSessions); }
  async function openApplication(application, imported) {
    const url = new URL(application.url);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('不支持的应用地址。');
    const key = createHash('sha256').update(`${applicationEpoch}|${imported.profileId}|${url.origin}`).digest('hex');
    let appSession = trustedSessions.get(key);
    if (!appSession) {
      appSession = session.fromPartition(`native-h2i-${key}`);
      const approvedApplicationOrigin = applicationTrustOrigin(imported, url.href);
      if (approvedApplicationOrigin) installElectronProfileTrust(appSession, imported, { dedicatedSession: true, approvedApplicationOrigin });
      appSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      appSession.setPermissionCheckHandler(() => false);
      trustedSessions.set(key, appSession);
    }
    const child = new BrowserWindow({ width: 1120, height: 800, parent: ownerWindow, title: application.name,
      webPreferences: { session: appSession, contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false } });
    child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    const navigation = (event, next) => { try { if (new URL(next).origin !== url.origin) event.preventDefault(); } catch { event.preventDefault(); } };
    child.webContents.on('will-navigate', navigation); child.webContents.on('will-redirect', navigation);
    applicationWindows.add(child); child.on('closed', () => applicationWindows.delete(child));
    await child.loadURL(url.href);
  }
  const target = `darwin-${process.arch}`;
  const bundledToolsDirectory = app.isPackaged ? join(process.resourcesPath, 'wireguard', target)
    : join(directory, '../../..', '.state/client-network-resources', target, 'electron-plugin/packages/wireguard-engines', target, 'resources/wireguard', target);
  const networkHost = process.platform === 'darwin'
    ? createMacNetworkHost({ core, userDataDir: join(userDataDir, 'native-network'), bundledToolsDirectory, arch: process.arch })
    : createWindowsNetworkHost({ core, wireguard, wireguardCore });
  let accepting = true;
  const bridge = registerNativeH2iBridge({ ipcMain, ownerWindow, webContents: view.webContents, dialog, pageUrl, core, wireguard,
    networkHost, openApplication, connectionStore: createConnectionStore({ directory: userDataDir }), onConnectionChanged, acceptOperations: () => accepting });
  let loaded = false, loading;
  const controller = { view, pageUrl, bridge, core,
    load() {
      if (loaded) return Promise.resolve();
      loading ??= view.webContents.loadURL(pageUrl).then(() => { loaded = true; }).finally(() => { loading = null; });
      return loading;
    },
    owns: event => trustedWorkspaceFrame(event, view.webContents, pageUrl),
    lifecycle: () => bridge.lifecycle(),
    suspend() { accepting = false; }, resume() { accepting = true; },
    async close(options) { const result = await bridge.close(options); await onConnectionChanged(); return result; },
    dispose() { bridge.dispose(); },
    destroy() { if (!view.webContents.isDestroyed()) view.webContents.close(); }
  };
  return controller;
}
