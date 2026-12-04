import { app, dialog } from 'electron';
import { fileURLToPath } from 'node:url';
import { desktopMode } from '../src/mode.mjs';

// One application, two existing privilege and lifecycle boundaries.
try {
  const offset = app.isPackaged ? 1 : 2;
  const selection = desktopMode(process.argv.slice(offset));
  process.argv.splice(offset, process.argv.length - offset, ...selection.args);
  if (selection.mode === 'connect') {
    if (app.isPackaged) {
      const { verifyRuntimeBundle } = await import('../../launcher-bootstrap/scripts/verify-runtime-bundle.mjs');
      await verifyRuntimeBundle(fileURLToPath(new URL('../../../runtime-bundle.json', import.meta.url)));
    } else {
      const { buildClientEngines } = await import('../../h2i-client-adapter/scripts/build-engines.mjs');
      await buildClientEngines();
      if (process.platform === 'darwin') {
        const { prepareMacClientResources } = await import('../../h2i-client-adapter/scripts/mac-resources.mjs');
        await prepareMacClientResources();
      }
    }
    await import('../../h2i-client-adapter/electron/main.mjs');
  } else await import('./internal.mjs');
} catch (error) {
  console.error(`QP Tunnel 启动失败：${error.message}`);
  if (!process.argv.some(value => value.startsWith('--native-ui-smoke-output='))) {
    await app.whenReady(); await dialog.showMessageBox({ type: 'error', title: 'QP Tunnel', message: '无法打开 QP Tunnel', detail: error.message });
  }
  app.exit(1);
}
