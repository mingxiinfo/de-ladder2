import { app, dialog } from 'electron';
import { clientRuntimeMode } from '../src/runtime-mode.mjs';
import { startWorkspace } from './workspace.mjs';

// Lightweight source and packaged entry: the same workspace without a publication payload.
const smokeOutput = process.argv.find(value => value.startsWith('--native-ui-smoke-output='))?.slice('--native-ui-smoke-output='.length);
try {
  const runtimeMode = clientRuntimeMode({ packaged: app.isPackaged, args: process.argv.slice(1) });
  for (const notice of runtimeMode.notices) console.log(notice);
  const workspace = await startWorkspace({ runtimeMode, initialRoute: 'connect', smokeOutput, show: !smokeOutput });
  if (workspace) void workspace.ready.catch(failed);
} catch (error) {
  void failed(error);
}
async function failed(error) {
  console.error(`QP Tunnel 启动失败：${error.message}`);
  if (!smokeOutput) { await app.whenReady(); await dialog.showMessageBox({ type: 'error', title: 'QP Tunnel', message: '无法打开工作空间', detail: error.message }); }
  app.exit(1);
}
