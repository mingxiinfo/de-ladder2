const {contextBridge,ipcRenderer}=require('electron');
const channel='launcher-native-h2i';
contextBridge.exposeInMainWorld('nativeH2i',Object.freeze({
  state:()=>ipcRenderer.invoke(channel,'state'),importProfile:()=>ipcRenderer.invoke(channel,'import'),
  pair:(origin,deviceCode,password)=>ipcRenderer.invoke(channel,'pair',{origin,deviceCode,password}),
  pairDevice:(origin,deviceCode,password)=>ipcRenderer.invoke(channel,'device-pair',{origin,deviceCode,password}),
  selectConnection:id=>ipcRenderer.invoke(channel,'select-connection',{id}),forgetConnection:id=>ipcRenderer.invoke(channel,'forget-connection',{id}),
  login:(account,password)=>ipcRenderer.invoke(channel,'login',{account,password}),
  refresh:()=>ipcRenderer.invoke(channel,'refresh'),devices:()=>ipcRenderer.invoke(channel,'devices'),
  connect:()=>ipcRenderer.invoke(channel,'connect'),disconnect:()=>ipcRenderer.invoke(channel,'disconnect'),
  logout:()=>ipcRenderer.invoke(channel,'logout'),openApp:id=>ipcRenderer.invoke(channel,'open-app',{id}),
  recoverNetwork:()=>ipcRenderer.invoke(channel,'recover-network')
}));
const workspaceRoutes=new Set(['connect','setup','device','services','topology','settings']);
contextBridge.exposeInMainWorld('qpWorkspace',Object.freeze({
  embedded:true,
  onNavigate:callback=>{
    if(typeof callback!=='function')throw new TypeError('A navigation callback is required');
    const listener=(_event,route)=>{if(workspaceRoutes.has(route))callback(route);};
    ipcRenderer.on('qp-workspace:navigate',listener);
    return ()=>ipcRenderer.removeListener('qp-workspace:navigate',listener);
  },
  onDeactivate:callback=>{
    if(typeof callback!=='function')throw new TypeError('A deactivation callback is required');
    const listener=()=>callback();ipcRenderer.on('qp-workspace:deactivate',listener);
    return ()=>ipcRenderer.removeListener('qp-workspace:deactivate',listener);
  },
  navigate:route=>{if(!workspaceRoutes.has(route))return Promise.reject(new Error('Unsupported workspace route'));return ipcRenderer.invoke('qp-workspace:navigate',route);}
}));
