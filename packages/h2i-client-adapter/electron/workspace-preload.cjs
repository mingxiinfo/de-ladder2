const { contextBridge, ipcRenderer } = require('electron');
const routes = ['connect', 'setup', 'device', 'services', 'topology', 'settings'];
contextBridge.exposeInMainWorld('qpWorkspace', Object.freeze({
  embedded: true,
  navigate: route => ipcRenderer.invoke('qp-workspace:navigate', route),
  onNavigate(callback) {
    const listener = (_event, route) => { if (routes.includes(route)) callback(route); };
    ipcRenderer.on('qp-workspace:navigate', listener);
    return () => ipcRenderer.removeListener('qp-workspace:navigate', listener);
  },
  onDeactivate(callback) {
    const listener = () => callback();
    ipcRenderer.on('qp-workspace:deactivate', listener);
    return () => ipcRenderer.removeListener('qp-workspace:deactivate', listener);
  },
  onStatus(callback) {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('qp-workspace:status', listener);
    return () => ipcRenderer.removeListener('qp-workspace:status', listener);
  }
}));
