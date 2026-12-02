import test from 'node:test';import assert from 'node:assert/strict';import {registerNativeH2iBridge} from '../src/electron.mjs';
test('bridge rejects foreign renderer and subframes; profile selection stays in main process',async()=>{let handler,selected,closed=false;const frame={url:'file:///trusted.html'},contents={mainFrame:frame},window={webContents:contents};const bridge=registerNativeH2iBridge({ipcMain:{handle(_channel,value){handler=value;},removeHandler(){}},window,pageUrl:frame.url,
  dialog:{showOpenDialog:async()=>({canceled:false,filePaths:['C:/chosen/profile.json']}),showMessageBox:async()=>({response:1})},
  importer:async path=>{selected=path;return {profile:{deploymentId:'test',config:{bootstrapApiBaseUrl:'https://gateway.invalid'},dns:{},trust:{caFingerprint:'pin'}}};},clientFactory:()=>({state:()=>({authenticated:false}),close:async()=>{closed=true;}})});
  await assert.rejects(handler({sender:{},senderFrame:frame},'state'),/not trusted/);await assert.rejects(handler({sender:contents,senderFrame:{url:frame.url}},'state'),/not trusted/);
  const event={sender:contents,senderFrame:frame},view=await handler(event,'import',{path:'C:/renderer/ignored.json'});assert.equal(selected,'C:/chosen/profile.json');assert.equal(view.networkAvailable,false);await assert.rejects(handler(event,'connect'),/网络服务/);await bridge.close();assert.equal(closed,true);
});
