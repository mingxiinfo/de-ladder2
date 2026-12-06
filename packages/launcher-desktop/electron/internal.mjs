import { WebContentsView, session, shell } from 'electron';
import { stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { consoleLink, isConsoleRequest, isConsoleUrl, resolveDesktopExternalUrl } from '../src/policy.mjs';
import { launchBackend } from '../src/backend-client.mjs';
import { isConnectLaunchLink } from '../src/mode.mjs';

/** A retained publication view backed by real Node; no app/window lifecycle side effects. */
export async function createInternalController({ options, preload, navigate, report }) {
  try {
    await stat(options.node);
    if (options.developmentMode === 'source') {
      const require = createRequire(join(options.root, 'packages/launcher-runtime/package.json'));
      for (const name of ['@peculiar/x509', 'reflect-metadata', 'ssh2']) require.resolve(name);
    }
  } catch { throw new Error('本机发布组件尚未准备。源码用户请先运行 npm run setup，再启动 npm run desktop:dev。完整安装还需当前平台的运行组件；连接其他设备不受影响。'); }
  const backend = launchBackend(options);
  let origin, launchUrl;
  const browserSession = session.fromPartition(`qpjoy-internal-${randomUUID()}`);
  browserSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  browserSession.setPermissionCheckHandler(() => false);
  browserSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !origin || !isConsoleRequest(details.url, origin) }));
  const view = new WebContentsView({ webPreferences: { session: browserSession, preload, contextIsolation: true, sandbox: true,
    nodeIntegration: false, webSecurity: true, allowRunningInsecureContent: false, webviewTag: false } });
  view.webContents.setWindowOpenHandler(({ url }) => {
    if (isConnectLaunchLink(url)) { void navigate('connect').catch(report); return { action: 'deny' }; }
    void (async () => {
      const ready = await backend.ready;
      const target = await resolveDesktopExternalUrl(url, { read: async path => {
        try {
          const response = await fetch(`${origin}${path}`, { headers: { Authorization: `Bearer ${ready.token}` }, redirect: 'error', signal: AbortSignal.timeout(10000) });
          if (!response.ok) throw new Error(); return await response.json();
        } catch { throw new Error('无法核对已保存的入口或当前生效服务，请刷新本机连接和服务状态后重试。'); }
      } });
      await shell.openExternal(target);
    })().catch(report);
    return { action: 'deny' };
  });
  const guard = (event, url) => { if (!origin || !isConsoleUrl(url, origin, { document: true })) event.preventDefault(); };
  view.webContents.on('will-navigate', guard); view.webContents.on('will-redirect', guard);
  view.webContents.on('will-attach-webview', event => event.preventDefault());
  let loading;
  return { view, backend,
    owns: event => Boolean(origin && event.sender === view.webContents && event.senderFrame === view.webContents.mainFrame
      && isConsoleUrl(event.senderFrame.url, origin, { document: true })),
    load() {
      loading ??= (async () => { const ready = await backend.ready; origin = ready.url; launchUrl = consoleLink(origin, ready.token);
        await view.webContents.loadURL(launchUrl); })();
      return loading;
    },
    async status() { return backend.finished ? { busy: false, managedHere: false } : (await backend.request('status')).status; },
    close: extra => backend.request('quit', extra),
    openWeb: () => launchUrl ? shell.openExternal(launchUrl) : Promise.reject(new Error('本机控制台尚未就绪。')),
    destroy() { if (!view.webContents.isDestroyed()) view.webContents.close(); }
  };
}
