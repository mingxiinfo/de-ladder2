import { app, dialog } from 'electron';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { desktopMode } from '../src/mode.mjs';
import { parseDesktopArguments } from '../src/policy.mjs';
import { createInternalController } from './internal.mjs';
import { startWorkspace } from '../../h2i-client-adapter/electron/workspace.mjs';
import { clientRuntimeMode } from '../../h2i-client-adapter/src/runtime-mode.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
try {
  const offset = app.isPackaged ? 1 : 2, selected = desktopMode(process.argv.slice(offset));
  const args = selected.args.filter(value => !value.startsWith('--native-ui-smoke-output='));
  const nativeSmoke = selected.args.find(value => value.startsWith('--native-ui-smoke-output='))?.slice('--native-ui-smoke-output='.length);
  const options = parseDesktopArguments(args, { root, stateDir: join(app.getPath('appData'), 'QPJoy', 'InternalDesktop'), port: 0, show: true });
  const smokeOutput = options.smokeOutput ?? nativeSmoke;
  if (smokeOutput && !args.includes('--state-dir')) options.stateDir = join(smokeOutput, 'publish-state');
  options.desktopRoot = fileURLToPath(new URL('../', import.meta.url));
  options.node ??= join(options.root, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
  if (!options.developmentMode) options.bundleFile ??= join(options.root, 'runtime-bundle.json');
  if (app.isPackaged) {
    const { verifyRuntimeBundle } = await import('../../launcher-bootstrap/scripts/verify-runtime-bundle.mjs');
    await verifyRuntimeBundle(join(root, 'runtime-bundle.json'));
  } else {
    const { buildClientEngines } = await import('../../h2i-client-adapter/scripts/build-engines.mjs');
    await buildClientEngines();
    if (process.platform === 'darwin') { const { prepareMacClientResources } = await import('../../h2i-client-adapter/scripts/mac-resources.mjs'); await prepareMacClientResources(); }
  }
  const workspace = await startWorkspace({ runtimeMode: clientRuntimeMode({ packaged: app.isPackaged, args: [] }),
    initialRoute: 'connect', show: options.show, smokeOutput,
    userDataDir: options.userDataDir, createPublishController: settings => createInternalController({ ...settings, options }) });
  if (workspace) void workspace.ready.catch(failed);
} catch (error) {
  void failed(error);
}
async function failed(error) {
  console.error(`QP Tunnel 启动失败：${error.message}`);
  if (!process.argv.some(value => value.startsWith('--native-ui-smoke-output=') || value === '--smoke-output')) {
    await app.whenReady(); await dialog.showMessageBox({ type: 'error', title: 'QP Tunnel', message: '无法打开 QP Tunnel', detail: error.message });
  }
  app.exit(1);
}
