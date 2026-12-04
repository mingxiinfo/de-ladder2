import test from 'node:test';import assert from 'node:assert/strict';import {registerNativeH2iBridge} from '../src/electron.mjs';
import {readFile,writeFile} from 'node:fs/promises';import {join} from 'node:path';
import {createConnectionStore,connectionId} from '../src/connection-store.mjs';import {importClientProfile} from '../src/profile.mjs';import {fixture,setOrigin} from './helpers.mjs';
test('bridge rejects foreign renderer and subframes; profile selection stays in main process',async()=>{let handler,selected,closed=false;const frame={url:'file:///trusted.html'},contents={mainFrame:frame},window={webContents:contents};const bridge=registerNativeH2iBridge({ipcMain:{handle(_channel,value){handler=value;},removeHandler(){}},window,pageUrl:frame.url,
  dialog:{showOpenDialog:async()=>({canceled:false,filePaths:['C:/chosen/profile.json']}),showMessageBox:async()=>({response:1})},
  importer:async path=>{selected=path;return {profile:{deploymentId:'test',config:{bootstrapApiBaseUrl:'https://gateway.invalid'},dns:{},trust:{caFingerprint:'pin'}}};},clientFactory:()=>({state:()=>({authenticated:false}),close:async()=>{closed=true;}})});
  await assert.rejects(handler({sender:{},senderFrame:frame},'state'),/not trusted/);await assert.rejects(handler({sender:contents,senderFrame:{url:frame.url}},'state'),/not trusted/);
  const event={sender:contents,senderFrame:frame},view=await handler(event,'import',{path:'C:/renderer/ignored.json'});assert.equal(selected,'C:/chosen/profile.json');assert.equal(view.networkAvailable,false);await assert.rejects(handler(event,'connect'),/网络服务/);await bridge.close();assert.equal(closed,true);
});

test('pairing uses the trusted bridge, replaces configuration and does not expose its one-time password in state',async()=>{
  let handler,submitted,closed=false;
  const frame={url:'file:///trusted.html'},contents={mainFrame:frame},window={webContents:contents};
  const candidate={profile:{deploymentId:'paired',config:{bootstrapApiBaseUrl:'https://pair.example.com'},dns:{},trust:{caFingerprint:'pin',publicTls:'system'}}};
  const bridge=registerNativeH2iBridge({ipcMain:{handle(_channel,value){handler=value;},removeHandler(){}},window,pageUrl:frame.url,
    pairer:async input=>{submitted=input;return candidate;},clientFactory:()=>({state:()=>({authenticated:false}),close:async()=>{closed=true;}})});
  const input={origin:'https://pair.example.com',deviceCode:'123456789',password:'12345678'};
  await assert.rejects(handler({sender:{},senderFrame:frame},'pair',input),/not trusted/);assert.equal(submitted,undefined);
  const view=await handler({sender:contents,senderFrame:frame},'pair',input);
  assert.deepEqual(submitted,input);assert.equal(view.profile.deploymentId,'paired');assert.ok(!JSON.stringify(view).includes(input.password));
  assert.equal(view.client.authenticated,false);await bridge.close();assert.equal(closed,true);
});

test('a failed network component check does not disable profile import and account login',async()=>{
  for(const status of [()=>{throw new Error('fixture private path');},async()=>{throw new Error('fixture private path');}]){
    let handler,logged=false;const frame={url:'file:///trusted.html'},contents={mainFrame:frame},event={sender:contents,senderFrame:frame};
    const bridge=registerNativeH2iBridge({ipcMain:{handle(_channel,value){handler=value;},removeHandler(){}},window:{webContents:contents},pageUrl:frame.url,networkHost:{status},
      dialog:{showOpenDialog:async()=>({canceled:false,filePaths:['C:/chosen/profile.json']}),showMessageBox:async()=>({response:1})},
      importer:async()=>({profile:{deploymentId:'test',config:{bootstrapApiBaseUrl:'https://gateway.invalid'},dns:{},trust:{caFingerprint:'pin'}}}),
      clientFactory:()=>({state:()=>({authenticated:logged}),login:async()=>{logged=true;},close:async()=>{}})});
    const initial=await handler(event,'state');assert.equal(initial.networkAvailable,false);assert.match(initial.networkReason,/仍可添加电脑、登录/);assert.ok(!JSON.stringify(initial).includes('private path'));
    await handler(event,'import');assert.equal((await handler(event,'login',{account:'user',password:'fixture'})).client.authenticated,true);
    await assert.rejects(handler(event,'connect'),/网络组件/);await bridge.close();
  }
});

test('manual refresh uses network refresh so revoked account checks cannot skip local cleanup',async()=>{
  let handler,connected=true;const calls=[],frame={url:'file:///trusted.html'},contents={mainFrame:frame},event={sender:contents,senderFrame:frame};
  const bridge=registerNativeH2iBridge({ipcMain:{handle(_channel,value){handler=value;},removeHandler(){}},window:{webContents:contents},pageUrl:frame.url,
    pairer:async()=>({profile:{deploymentId:'test',config:{bootstrapApiBaseUrl:'https://gateway.invalid'},dns:{},trust:{caFingerprint:'pin'}}}),
    clientFactory:()=>({state:()=>({authenticated:true,network:connected?{connected:true}:null}),refreshAccess:async()=>{calls.push('access');},refreshNetwork:async()=>{calls.push('network');connected=false;throw Object.assign(new Error('session revoked'),{status:403});},close:async()=>{}})});
  await handler(event,'pair');await assert.rejects(handler(event,'refresh'),{status:403});assert.deepEqual(calls,['network']);assert.equal((await handler(event,'state')).client.network,null);
  await handler(event,'refresh');assert.deepEqual(calls,['network','access']);await bridge.close();
});

function savedBridge(directory,{networkHost,confirm=()=>1,clientFactory,pairer,importer,onConnectionChanged}={}){
  let handler;const frame={url:'file:///trusted.html'},contents={mainFrame:frame},event={sender:contents,senderFrame:frame},calls=[];
  const bridge=registerNativeH2iBridge({ipcMain:{handle(_channel,value){handler=value;},removeHandler(){}},window:{webContents:contents},pageUrl:frame.url,
    connectionStore:createConnectionStore({directory}),networkHost,onConnectionChanged,
    dialog:{showMessageBox:async(_window,options)=>({response:confirm(options)}),showOpenDialog:async()=>({canceled:false,filePaths:['fixture.json']})},
    pairer,importer,clientFactory:clientFactory??(()=>({state:()=>({authenticated:false}),close:async()=>{calls.push('close');},login:async()=>{calls.push('login');},connect:async()=>{calls.push('connect');}}))});
  return {bridge,calls,invoke:(action,input)=>handler(event,action,input)};
}

test('startup restores only the saved profile despite network probe failure, without login or connection',async t=>{
  const f=await fixture(t),profile=importClientProfile(f.profile),store=createConnectionStore({directory:f.dir});await store.load();await store.save(profile);
  const setup=savedBridge(f.dir,{networkHost:{status:async()=>{throw new Error('probe failed');}}});const view=await setup.invoke('state');
  assert.equal(view.profile.id,connectionId(profile));assert.equal(view.profile.name,f.profile.deploymentId);assert.equal(view.connections.length,1);assert.equal(view.connections[0].current,true);assert.equal(view.connections[0].available,true);assert.equal(view.networkAvailable,false);assert.equal(view.client.authenticated,false);assert.deepEqual(setup.calls,[]);await setup.bridge.close();
});

test('confirmed import and successful pairing persist, while cancelled import does not alter recent connections',async t=>{
  const f=await fixture(t),first=importClientProfile(f.profile),changed=structuredClone(f.profile);changed.deploymentId='second';setOrigin(changed,'https://second.invalid');const second=importClientProfile(changed);let approval=0;
  const setup=savedBridge(f.dir,{confirm:()=>approval,importer:async()=>first,pairer:async()=>second});
  assert.equal((await setup.invoke('import')).connections.length,0);approval=1;const imported=await setup.invoke('import');assert.equal(imported.connections.length,1);
  const paired=await setup.invoke('pair',{password:'fixture-otp'});assert.equal(paired.connections.length,2);assert.equal(paired.profile.id,connectionId(second));assert.equal((await readFile(join(f.dir,'connections.json'),'utf8')).includes('fixture-otp'),false);
  await setup.bridge.close();const restarted=savedBridge(f.dir);assert.equal((await restarted.invoke('state')).profile.deploymentId,'second');assert.deepEqual(restarted.calls,[]);await restarted.bridge.close();
});

test('switching and forgetting the current connection are blocked by busy or owned network state, and failed cleanup preserves the old selection',async t=>{
  const f=await fixture(t),first=importClientProfile(f.profile),value=structuredClone(f.profile);value.deploymentId='other';const second=importClientProfile(value),store=createConnectionStore({directory:f.dir});await store.load();await store.save(first);await store.save(second);
  let state={authenticated:false},closeFails=false,approvals=0;
  const setup=savedBridge(f.dir,{confirm:()=>{approvals++;return 1;},clientFactory:()=>({state:()=>state,close:async()=>{if(closeFails)throw new Error('cleanup failed');}})});await setup.invoke('state');
  for(const locked of [{busy:true},{network:{cleanupPending:true}},{leasePending:true}]){state=locked;await assert.rejects(setup.invoke('select-connection',{id:connectionId(first)}),/断开/);await assert.rejects(setup.invoke('forget-connection',{id:connectionId(second)}),/断开/);await assert.rejects(setup.invoke('import'),/断开/);assert.equal((await setup.invoke('state')).profile.id,connectionId(second));}
  assert.equal(approvals,0);state={authenticated:false};closeFails=true;await assert.rejects(setup.invoke('select-connection',{id:connectionId(first)}),/cleanup failed/);assert.equal((await setup.invoke('state')).profile.id,connectionId(second));
  closeFails=false;const switched=await setup.invoke('select-connection',{id:connectionId(first)});assert.equal(switched.profile.id,connectionId(first));assert.equal(switched.client.authenticated,false);
  const forgotten=await setup.invoke('forget-connection',{id:connectionId(first)});assert.equal(forgotten.profile,null);assert.equal(forgotten.connections.length,1);assert.equal(approvals,1);await setup.bridge.close();
});

test('forget cancellation leaves the active client and persisted file untouched, and an invalid saved current never falls back automatically',async t=>{
  const f=await fixture(t),first=importClientProfile(f.profile),value=structuredClone(f.profile);value.deploymentId='other';const second=importClientProfile(value),store=createConnectionStore({directory:f.dir});await store.load();await store.save(first);await store.save(second);
  const setup=savedBridge(f.dir,{confirm:()=>0});await setup.invoke('state');const before=await readFile(join(f.dir,'connections.json'),'utf8');await setup.invoke('forget-connection',{id:connectionId(second)});assert.deepEqual(setup.calls,[]);assert.equal(await readFile(join(f.dir,'connections.json'),'utf8'),before);await setup.bridge.close();
  const damaged=JSON.parse(before);damaged.entries[0].caPem='invalid';await writeFile(join(f.dir,'connections.json'),JSON.stringify(damaged));const restarted=savedBridge(f.dir),view=await restarted.invoke('state');assert.equal(view.profile,null);assert.equal(view.client,null);assert.equal(view.connections.filter(item=>item.available).length,1);assert.match(view.connectionStoreError,/失效或损坏/);assert.deepEqual(restarted.calls,[]);await restarted.bridge.close();
});

test('refresh rechecks repaired network availability without attempting an unauthenticated session',async t=>{
  const f=await fixture(t),store=createConnectionStore({directory:f.dir});await store.load();await store.save(importClientProfile(f.profile));let available=false,probes=0,access=0;
  const setup=savedBridge(f.dir,{networkHost:{status:async()=>{probes++;return {available,reason:available?null:'fixture unavailable'};}},clientFactory:()=>({state:()=>({authenticated:false}),refreshAccess:async()=>{access++;},close:async()=>{}})});
  assert.equal((await setup.invoke('state')).networkAvailable,false);available=true;assert.equal((await setup.invoke('refresh')).networkAvailable,true);assert.equal(probes,2);assert.equal(access,0);await setup.bridge.close();
});

test('confirmed same-profile replacement, selection, login, logout and forgetting current end owned application sessions',async t=>{
  const f=await fixture(t),profile=importClientProfile(f.profile),store=createConnectionStore({directory:f.dir});await store.load();await store.save(profile);
  const calls=[];let confirm=1;const setup=savedBridge(f.dir,{onConnectionChanged:async()=>{calls.push('applications');},confirm:()=>confirm,importer:async()=>profile,pairer:async()=>profile,
    clientFactory:()=>({state:()=>({authenticated:false}),close:async()=>{calls.push('close');},login:async()=>{calls.push('login');},logout:async()=>{calls.push('logout');}})});
  await setup.invoke('state');assert.deepEqual(calls,[]);
  confirm=0;await setup.invoke('import');await setup.invoke('forget-connection',{id:connectionId(profile)});assert.deepEqual(calls,[]);
  confirm=1;await setup.invoke('import');assert.deepEqual(calls.splice(0),['applications','close']);
  await setup.invoke('pair');assert.deepEqual(calls.splice(0),['applications','close']);
  await setup.invoke('select-connection',{id:connectionId(profile)});assert.deepEqual(calls.splice(0),['applications','close']);
  await setup.invoke('login',{account:'fixture',password:'fixture'});assert.deepEqual(calls.splice(0),['applications','login']);
  await setup.invoke('logout');assert.deepEqual(calls.splice(0),['logout','applications']);
  await setup.invoke('forget-connection',{id:connectionId(profile)});assert.deepEqual(calls.splice(0),['applications','close']);assert.equal((await setup.invoke('state')).profile,null);await setup.bridge.close();
});

test('application cleanup failure blocks switching and forgetting without changing saved selection or exposing internal errors',async t=>{
  const f=await fixture(t),profile=importClientProfile(f.profile),value=structuredClone(f.profile);value.deploymentId='other';const other=importClientProfile(value),store=createConnectionStore({directory:f.dir});await store.load();await store.save(other);await store.save(profile);
  const before=await readFile(join(f.dir,'connections.json'),'utf8'),calls=[];let fail=true;
  const setup=savedBridge(f.dir,{onConnectionChanged:async()=>{calls.push('applications');if(fail)throw new Error('fixture private session data');},clientFactory:()=>({state:()=>({authenticated:false}),close:async()=>{calls.push('close');},login:async()=>{calls.push('login');}})});await setup.invoke('state');
  for(const [action,input] of [['select-connection',{id:connectionId(other)}],['forget-connection',{id:connectionId(profile)}],['login',{account:'fixture',password:'fixture'}]]){
    await assert.rejects(setup.invoke(action,input),error=>error.code==='APPLICATION_SESSION_CLEANUP_FAILED'&&error.message.includes('旧应用')&&!error.message.includes('private'));
    assert.equal((await setup.invoke('state')).profile.id,connectionId(profile));assert.equal(await readFile(join(f.dir,'connections.json'),'utf8'),before);
  }
  assert.deepEqual(calls,['applications','applications','applications']);fail=false;await setup.invoke('select-connection',{id:connectionId(other)});assert.equal((await setup.invoke('state')).profile.id,connectionId(other));await setup.bridge.close();
});

test('logout closes application sessions even when network cleanup fails, retaining the original network failure',async t=>{
  const f=await fixture(t),store=createConnectionStore({directory:f.dir});await store.load();await store.save(importClientProfile(f.profile));let applications=0;
  const networkError=Object.assign(new Error('fixture owned network cleanup pending'),{code:'NETWORK_CLEANUP_PENDING'});
  const setup=savedBridge(f.dir,{onConnectionChanged:async()=>{applications++;throw new Error('fixture application cleanup error');},clientFactory:()=>({state:()=>({authenticated:false,network:{cleanupPending:true}}),logout:async()=>{throw networkError;},close:async()=>{}})});
  await assert.rejects(setup.invoke('logout'),error=>error===networkError);assert.equal(applications,1);assert.equal((await setup.invoke('state')).client.network.cleanupPending,true);await setup.bridge.close();
});
