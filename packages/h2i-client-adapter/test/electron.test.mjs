import test from 'node:test';import assert from 'node:assert/strict';import {registerNativeH2iBridge} from '../src/electron.mjs';
import {readFile,writeFile} from 'node:fs/promises';import {join} from 'node:path';
import {createConnectionStore,connectionId} from '../src/connection-store.mjs';import {importClientProfile} from '../src/profile.mjs';import {fixture,setOrigin} from './helpers.mjs';
import {runInNewContext} from 'node:vm';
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

function savedBridge(directory,{networkHost,confirm=()=>1,clientFactory,pairer,devicePairer,importer,onConnectionChanged,acceptOperations}={}){
  let handler;const frame={url:'file:///trusted.html'},contents={mainFrame:frame},event={sender:contents,senderFrame:frame},calls=[];
  const bridge=registerNativeH2iBridge({ipcMain:{handle(_channel,value){handler=value;},removeHandler(){}},window:{webContents:contents},pageUrl:frame.url,
    connectionStore:createConnectionStore({directory}),networkHost,onConnectionChanged,acceptOperations,
    dialog:{showMessageBox:async(_window,options)=>({response:confirm(options)}),showOpenDialog:async()=>({canceled:false,filePaths:['fixture.json']})},
    pairer,devicePairer,importer,clientFactory:clientFactory??(()=>({state:()=>({authenticated:false}),close:async()=>{calls.push('close');},login:async()=>{calls.push('login');},connect:async()=>{calls.push('connect');}}))});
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

const pending=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};
const bridgeProfile=()=>({profile:{deploymentId:'test',config:{bootstrapApiBaseUrl:'https://gateway.invalid'},dns:{matchDomains:['lab.internal'],server:'10.1.0.1'},trust:{caFingerprint:'pin'}}});

test('embedded bridge trusts only its own main frame and parents all dialogs to the owner window',async()=>{
  let handler,removed=0;const frame={url:'file:///connect.html'},contents={mainFrame:frame},shell={webContents:{mainFrame:{url:'file:///shell.html'}}},owners=[];
  const bridge=registerNativeH2iBridge({ipcMain:{handle(_channel,value){handler=value;},removeHandler(){removed++;}},window:shell,webContents:contents,ownerWindow:shell,pageUrl:frame.url,
    dialog:{showOpenDialog:async owner=>{owners.push(owner);return {canceled:false,filePaths:['fixture.json']};},showMessageBox:async owner=>{owners.push(owner);return {response:1};}},
    importer:async()=>bridgeProfile(),clientFactory:()=>({state:()=>({authenticated:false}),close:async()=>{}})});
  await assert.rejects(handler({sender:shell.webContents,senderFrame:shell.webContents.mainFrame},'state'),/not trusted/);
  await assert.rejects(handler({sender:contents,senderFrame:{url:frame.url}},'state'),/not trusted/);
  await handler({sender:contents,senderFrame:frame},'import');assert.deepEqual(owners,[shell,shell]);
  frame.url='https://untrusted.invalid/';await assert.rejects(handler({sender:contents,senderFrame:frame},'state'),/not trusted/);
  await bridge.close();assert.equal(removed,1);assert.equal(bridge.lifecycle().ready,false);
});

test('initial restoration and in-flight pairing, import or preparation prevent close without removing IPC',async()=>{
  for(const action of ['startup','pair','import','connect']){
    let handler,removed=0,closed=0;const hold=pending(),started=pending(),frame={url:'file:///trusted.html'},contents={mainFrame:frame},event={sender:contents,senderFrame:frame};
    const wait=()=>{started.resolve();return hold.promise;};
    const bridge=registerNativeH2iBridge({ipcMain:{handle(_channel,value){handler=value;},removeHandler(){removed++;}},window:{webContents:contents},pageUrl:frame.url,
      networkHost:{status:action==='startup'?wait:async()=>({available:true}),prepare:action==='connect'?wait:async()=>({})},
      pairer:action==='pair'?wait:async()=>bridgeProfile(),importer:async()=>bridgeProfile(),
      dialog:{showOpenDialog:action==='import'?wait:async()=>({canceled:true,filePaths:[]}),showMessageBox:async()=>({response:1})},
      clientFactory:()=>({state:()=>({authenticated:false}),connect:async()=>{},close:async()=>{closed++;}})});
    let operation;
    if(action==='startup')operation=handler(event,'state');
    else {await handler(event,'state');if(action==='connect')await handler(event,'pair');operation=handler(event,action);}
    await started.promise;
    assert.equal(bridge.lifecycle().ready,action!=='startup');assert.equal(bridge.lifecycle().busy,action!=='startup');
    await assert.rejects(bridge.close({dispose:false}),/等待/);assert.throws(()=>bridge.dispose(),/等待/);assert.equal(removed,0);assert.equal(closed,0);
    hold.resolve(action==='startup'?{available:true}:action==='import'?{canceled:true,filePaths:[]}:action==='pair'?bridgeProfile():{});
    await operation;assert.equal(bridge.lifecycle().busy,false);await bridge.close();assert.equal(removed,1);
  }
});

test('soft close serializes cleanup, preserves the bridge on failure, and creates a fresh client for resumed login',async()=>{
  let handler,removed=0,generation=0,failed=true;const hold=pending(),started=pending(),logins=[],frame={url:'file:///trusted.html'},contents={mainFrame:frame},event={sender:contents,senderFrame:frame};
  const bridge=registerNativeH2iBridge({ipcMain:{handle(_channel,value){handler=value;},removeHandler(){removed++;}},window:{webContents:contents},pageUrl:frame.url,pairer:async()=>bridgeProfile(),
    clientFactory:()=>{const id=++generation;return {state:()=>({authenticated:false}),login:async()=>{logins.push(id);},close:async()=>{if(failed){started.resolve();await hold.promise;throw new Error('cleanup pending');}return {closed:true};}};}});
  await handler(event,'pair');const closing=bridge.close({dispose:false});await started.promise;
  assert.equal(bridge.lifecycle().closing,true);await assert.rejects(handler(event,'login',{account:'a',password:'b'}),/关闭/);await assert.rejects(bridge.close(),/等待/);
  hold.resolve();await assert.rejects(closing,/cleanup pending/);assert.equal(removed,0);assert.equal(bridge.lifecycle().closing,false);assert.equal(generation,1);
  failed=false;await bridge.close({dispose:false});assert.equal(generation,2);assert.equal(removed,0);assert.equal(bridge.lifecycle().ready,true);
  await handler(event,'login',{account:'a',password:'b'});assert.deepEqual(logins,[2]);bridge.dispose();bridge.dispose();assert.equal(removed,1);
  await assert.rejects(handler(event,'state'),/关闭/);
});

test('workspace preload exposes only allowlisted navigation and strips Electron events from callbacks',async()=>{
  const exposed={},listeners=new Map(),calls=[];
  const source=await readFile(new URL('../electron/preload.cjs',import.meta.url),'utf8');
  runInNewContext(source,{require:()=>({contextBridge:{exposeInMainWorld:(name,api)=>{exposed[name]=api;}},ipcRenderer:{invoke:(...args)=>{calls.push(args);return Promise.resolve();},on:(name,listener)=>listeners.set(name,listener),removeListener:(name,listener)=>{if(listeners.get(name)===listener)listeners.delete(name);}}})});
  const workspace=exposed.qpWorkspace;assert.equal(workspace.embedded,true);const seen=[];
  const unsubscribe=workspace.onNavigate((...args)=>seen.push(args));listeners.get('qp-workspace:navigate')({secret:'event'},'connect');listeners.get('qp-workspace:navigate')({},'arbitrary');
  assert.deepEqual(seen,[['connect']]);unsubscribe();assert.equal(listeners.has('qp-workspace:navigate'),false);
  const deactivate=workspace.onDeactivate((...args)=>seen.push(args));listeners.get('qp-workspace:deactivate')({secret:'event'},'ignored');assert.deepEqual(seen,[['connect'],[]]);deactivate();
  await workspace.navigate('services');await assert.rejects(workspace.navigate('arbitrary'),/Unsupported/);assert.deepEqual(calls,[['qp-workspace:navigate','services']]);
});

test('suspended workspace accepts status but cannot start new work after a soft close',async t=>{
  const f=await fixture(t);let accepting=true,logins=0;
  const setup=savedBridge(f.dir,{acceptOperations:()=>accepting,pairer:async()=>importClientProfile(f.profile),clientFactory:()=>({state:()=>({authenticated:false}),close:async()=>{},login:async()=>{logins++;}})});
  await setup.invoke('pair');accepting=false;await setup.bridge.close({dispose:false});assert.equal((await setup.invoke('state')).client.authenticated,false);
  await assert.rejects(setup.invoke('login',{account:'a',password:'b'}),/正在退出/);await assert.rejects(setup.invoke('pair'),/正在退出/);assert.equal(logins,0);
  accepting=true;await setup.invoke('login',{account:'a',password:'b'});assert.equal(logins,1);await setup.bridge.close();
});

test('device pairing authenticates privately after profile replacement and persists only public connection data',async t=>{
  const f=await fixture(t),imported=importClientProfile(f.profile);let accepted,authenticated=false;
  const token={access_token:'device-session-must-not-persist'},result={imported,token};
  const setup=savedBridge(f.dir,{devicePairer:async()=>result,clientFactory:()=>({state:()=>({authenticated,authKind:authenticated?'device':null}),close:async()=>{},authenticateDeviceSession:async value=>{accepted=value;authenticated=true;}})});
  const view=await setup.invoke('device-pair',{origin:f.profile.config.bootstrapApiBaseUrl,deviceCode:'123456789',password:'123456789012'});
  assert.equal(accepted,token);assert.equal(view.client.authKind,'device');assert.equal(view.client.authenticated,true);assert.equal(result.token,null);
  const saved=await readFile(join(f.dir,'connections.json'),'utf8');assert.equal(saved.includes(token.access_token),false);assert.equal(saved.includes('123456789012'),false);assert.equal(JSON.stringify(view).includes(token.access_token),false);await setup.bridge.close();
});
