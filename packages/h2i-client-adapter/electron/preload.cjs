const {contextBridge,ipcRenderer}=require('electron');
const channel='launcher-native-h2i';
contextBridge.exposeInMainWorld('nativeH2i',Object.freeze({
  state:()=>ipcRenderer.invoke(channel,'state'),importProfile:()=>ipcRenderer.invoke(channel,'import'),
  pair:(origin,deviceCode,password)=>ipcRenderer.invoke(channel,'pair',{origin,deviceCode,password}),
  selectConnection:id=>ipcRenderer.invoke(channel,'select-connection',{id}),forgetConnection:id=>ipcRenderer.invoke(channel,'forget-connection',{id}),
  login:(account,password)=>ipcRenderer.invoke(channel,'login',{account,password}),
  refresh:()=>ipcRenderer.invoke(channel,'refresh'),devices:()=>ipcRenderer.invoke(channel,'devices'),
  connect:()=>ipcRenderer.invoke(channel,'connect'),disconnect:()=>ipcRenderer.invoke(channel,'disconnect'),
  logout:()=>ipcRenderer.invoke(channel,'logout'),openApp:id=>ipcRenderer.invoke(channel,'open-app',{id}),
  recoverNetwork:()=>ipcRenderer.invoke(channel,'recover-network')
}));
