import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

const source=await readFile(new URL('../ui/app.js',import.meta.url),'utf8');
const html=await readFile(new URL('../ui/index.html',import.meta.url),'utf8');
const flush=()=>new Promise(resolve=>setImmediate(resolve));
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};
function snapshot(id='first',{logged=true,connected=false}={}){
  return {profile:{origin:`https://${id}.invalid`,deploymentId:id,dns:{matchDomains:['test.internal'],server:'10.203.0.1'}},networkAvailable:true,
    client:{authenticated:logged,userId:logged?'user-1':null,access:logged?{applications:[{id:'wiki',name:`${id} Wiki`,url:'https://wiki.internal'}]}:null,network:connected?{connected:true,checkedAt:new Date().toISOString()}:null,leasePending:connected,busy:false}};
}
function setup(api,workspace){
  class Element{
    constructor(tag){this.tagName=tag;this.children=[];this.hidden=false;this.disabled=false;this.value='';this.content='';this.dataset={};this.attributes={};const classes=new Set();this.classList={toggle(name,enabled){if(enabled)classes.add(name);else classes.delete(name);},remove(name){classes.delete(name);},contains:name=>classes.has(name)};}
    setAttribute(name,value){this.attributes[name]=value;}
    set textContent(value){this.content=value;this.children=[];}
    get textContent(){return this.content+this.children.map(child=>child.textContent).join('');}
    replaceChildren(...children){this.content='';this.children=children;}
    append(...children){this.children.push(...children);}
  }
  const elements=new Map([...html.matchAll(/<([a-z]+)[^>]*\bid="([^"]+)"[^>]*>/g)].map(([,tag,id])=>[id,new Element(tag)]));
  let poll;const descendants=element=>[element,...element.children.flatMap(descendants)];
  const document={documentElement:{dataset:{}},getElementById:id=>elements.get(id),createElement:tag=>new Element(tag),querySelectorAll:()=>[...elements.values()].flatMap(descendants).filter(element=>element.tagName==='button')};
  vm.runInNewContext(source,{window:{nativeH2i:api,qpWorkspace:workspace},document,URL,setInterval(callback){poll=callback;}},{filename:'ui/app.js'});
  return {$:id=>elements.get(id),poll:()=>poll(),buttons:()=>document.querySelectorAll('button')};
}

test('explicit device form verifies the password before requesting the existing connection authorization, and cancellation stays unconnected',async()=>{
  let current=snapshot('device',{logged:false});current.profile.deviceCode='123456789';let submitted,connects=0;
  const pending=deferred(),ui=setup({state:async()=>current,pairDevice:async(...args)=>{submitted=args;await pending.promise;current=snapshot('device');current.client.authKind='device';return current;},connect:async()=>{connects++;return current;}});
  await flush();assert.equal(ui.$('pair-origin').value,current.profile.origin);assert.equal(ui.$('pair-code').value,'123456789');assert.equal(ui.$('pair-panel').hidden,false);
  ui.$('pair-password').value='123456789012';ui.$('pair').onsubmit({preventDefault(){}});await flush();
  assert.deepEqual(submitted,['https://device.invalid','123456789','123456789012']);assert.equal(ui.$('pair-password').value,'');assert.equal(ui.$('pair-button').disabled,true);
  assert.equal(connects,0);
  pending.resolve();await flush();await flush();
  assert.equal(connects,1);assert.equal(ui.$('status').textContent,'已授权 · 未连接');assert.equal(ui.$('status').classList.contains('ready'),false);
  assert.equal(ui.$('connection-step-network').attributes['aria-current'],'step');assert.equal(ui.$('connection-step-services').attributes['aria-current'],'false');
  assert.equal(ui.$('devices').hidden,true);assert.equal(ui.$('login-panel').hidden,true);assert.equal(ui.$('connect').disabled,false);assert.match(ui.$('notice').textContent,/设备授权已验证.*连接尚未建立/);assert.equal(ui.$('connect').textContent,'连接服务');
  assert.match(html,/<details id="login-panel"/);assert.match(html,/id="pair-password"[^>]*pattern="\[0-9\]\{12\}"/);
});

test('a connection failure after device verification retains its authenticated state and the actionable error',async()=>{
  let current=snapshot('device',{logged:false}),connects=0;
  const ui=setup({state:async()=>current,pairDevice:async()=>{current=snapshot('device');current.client.authKind='device';return current;},connect:async()=>{connects++;throw new Error('系统授权未完成，请重试。');}});
  await flush();ui.$('pair-password').value='123456789012';ui.$('pair').onsubmit({preventDefault(){}});await flush();await flush();
  assert.equal(connects,1);assert.equal(ui.$('status').textContent,'已授权 · 未连接');assert.equal(ui.$('connect').disabled,false);assert.equal(ui.$('pair-password').value,'');assert.match(ui.$('notice').textContent,/系统授权未完成/);
});

test('workspace deactivation clears both passwords without forgetting the device or public entry',async()=>{
  let deactivate;const current=snapshot('device',{logged:false});current.profile.deviceCode='123456789';
  const ui=setup({state:async()=>current},{embedded:true,onDeactivate:callback=>{deactivate=callback;}});
  await flush();ui.$('password').value='account-secret';ui.$('pair-password').value='123456789012';deactivate();
  assert.equal(ui.$('password').value,'');assert.equal(ui.$('pair-password').value,'');assert.equal(ui.$('pair-code').value,'123456789');assert.equal(ui.$('pair-origin').value,current.profile.origin);
});

test('initial state failure has a usable retry and does not leave enabled setup buttons or an endless spinner',async()=>{
  let fail=true;const ui=setup({state:async()=>{if(fail)throw new Error('IPC unavailable');return {profile:null,client:null,networkAvailable:false};}});
  await flush();assert.match(ui.$('notice').textContent,/无法读取客户端状态/);assert.equal(ui.$('retry-state').hidden,false);assert.equal(ui.$('retry-state').disabled,false);assert.equal(ui.$('pair-button').disabled,true);assert.equal(ui.$('import').disabled,true);
  fail=false;await ui.$('retry-state').onclick();assert.equal(ui.$('retry-state').hidden,true);assert.equal(ui.$('pair-button').disabled,false);assert.equal(ui.$('import').disabled,false);assert.equal(ui.$('login-button').disabled,true);assert.match(ui.$('notice').textContent,/已恢复/);
});

test('a late poll cannot replace a completed import, and rebuilt application buttons stay locked until confirmation',async()=>{
  const old=snapshot('old'),next=snapshot('new'),poll=deferred(),confirmation=deferred();let reads=0;
  const ui=setup({state:()=>++reads===1?Promise.resolve(old):reads===2?poll.promise:confirmation.promise,importProfile:async()=>next});
  await flush();ui.poll();const action=ui.$('import').onclick();await flush();
  assert.equal(ui.$('origin').textContent,next.profile.origin);assert.equal(ui.$('apps').children[0].disabled,true);assert.equal(ui.$('logout').disabled,true);
  poll.resolve(old);await flush();assert.equal(ui.$('origin').textContent,next.profile.origin);
  confirmation.resolve(next);await action;assert.equal(ui.$('apps').children[0].disabled,false);assert.equal(ui.$('logout').disabled,false);
});

test('post-action and periodic state failures are handled and cannot preserve a false ready badge',async()=>{
  const connected=snapshot('first',{connected:true}),disconnected=snapshot('first');let fail=false,current=connected;
  const ui=setup({state:async()=>{if(fail)throw new Error('IPC unavailable');return current;},disconnect:async()=>{current=disconnected;fail=true;return current;}});
  await flush();assert.equal(ui.$('status').classList.contains('ready'),true);
  await ui.$('disconnect').onclick();assert.equal(ui.$('status').textContent,'状态待确认');assert.equal(ui.$('status').classList.contains('ready'),false);assert.equal(ui.$('connect').disabled,true);assert.equal(ui.$('apps').children[0].disabled,true);assert.equal(ui.$('retry-state').disabled,false);
  fail=false;ui.poll();await flush();assert.equal(ui.$('status').textContent,'已登录 · 未连接');assert.equal(ui.$('connect').disabled,false);
  fail=true;ui.poll();await flush();assert.equal(ui.$('status').textContent,'状态待确认');assert.equal(ui.$('logout').disabled,true);
});

test('logout removes the old account device list and a revoked session removes applications with a clear login notice',async()=>{
  let current=snapshot();const ui=setup({state:async()=>current,devices:async()=>({devices:[{deviceLabel:'First account computer',platform:'win32'}]}),logout:async()=>{current=snapshot('first',{logged:false});return current;}});
  await flush();await ui.$('devices').onclick();assert.match(ui.$('device-list').textContent,/First account/);assert.equal(ui.$('device-list').hidden,false);
  await ui.$('logout').onclick();assert.equal(ui.$('device-list').textContent,'');assert.equal(ui.$('device-list').hidden,true);assert.equal(ui.$('apps').children.length,0);assert.equal(ui.$('login-button').disabled,false);assert.equal(ui.$('connect').disabled,true);
  current.client.sessionError='当前账号的 H2I 访问权限已失效，请联系管理员后重新登录。';ui.poll();await flush();assert.match(ui.$('notice').textContent,/权限已失效/);assert.equal(ui.$('status').textContent,'访问授权已失效');
});

test('background network checks keep action and application buttons disabled until the client becomes idle',async()=>{
  let current=snapshot();current.client.busy=true;const ui=setup({state:async()=>current});await flush();
  assert.equal(ui.$('apps').children[0].disabled,true);assert.equal(ui.$('refresh').disabled,true);assert.equal(ui.$('connect').disabled,true);
  current.client.busy=false;ui.poll();await flush();assert.equal(ui.$('apps').children[0].disabled,false);assert.equal(ui.$('refresh').disabled,false);
});

const connection=(id,current=false,available=true)=>({id,name:'电脑 '+id,deploymentId:id,origin:`https://${id}.example`,lastUsedAt:new Date().toISOString(),current,available,...(!available?{problem:'公开证书已过期，请重新添加。'}:{})});
const recentButton=(ui,id,action)=>ui.buttons().find(button=>button.dataset.connectionId===id&&button.dataset.action===action);

test('saved connections render as history, switching clears account inputs and failed stores stay visible',async()=>{
  let current=snapshot('first',{logged:false}),selected=[];current.profile.id='first';current.connections=[connection('first',true),connection('second')];
  const ui=setup({state:async()=>current,selectConnection:async id=>{selected.push(id);current=snapshot(id,{logged:false});current.profile.id=id;current.connections=[connection(id,true),connection('first')];return current;}});
  await flush();assert.equal(ui.$('recent-connections').hidden,false);assert.match(ui.$('connection-list').textContent,/已保存 · 未检查/);assert.doesNotMatch(ui.$('connection-list').textContent,/在线|已验证/);
  ui.$('account').value='old-account';ui.$('password').value='never-keep-password';
  await recentButton(ui,'second','select-connection').onclick();assert.deepEqual(selected,['second']);assert.match(ui.$('origin').textContent,/second/);assert.equal(ui.$('account').value,'');assert.equal(ui.$('password').value,'');assert.equal(ui.$('status').classList.contains('ready'),false);
  current.connectionStoreError='连接记录未能保存；原文件已保留。';ui.poll();await flush();assert.equal(ui.$('connection-store-warning').hidden,false);assert.match(ui.$('connection-store-warning').textContent,/未能保存/);
  current.connections[0].lastUsedAt=null;current.client.diagnostics={checkedAt:null,state:'not-connected',steps:[]};ui.poll();await flush();assert.match(ui.$('connection-list').textContent,/未知时间/);assert.match(ui.$('diagnostics-time').textContent,/尚未检查/);assert.doesNotMatch(ui.$('diagnostics-time').textContent,/1970/);
});

test('active or pending cleanup blocks switching and forgetting current while invalid entries can be forgotten',async()=>{
  let current=snapshot('first',{connected:true}),forgot=[];current.profile.id='first';current.connections=[connection('first',true),connection('expired',false,false)];
  const ui=setup({state:async()=>current,forgetConnection:async id=>{forgot.push(id);current.connections=current.connections.filter(item=>item.id!==id);return current;}});
  await flush();assert.equal(recentButton(ui,'first','forget-connection').disabled,true);assert.equal(recentButton(ui,'expired','select-connection').disabled,true);assert.equal(recentButton(ui,'expired','forget-connection').disabled,false);
  await recentButton(ui,'expired','forget-connection').onclick();assert.deepEqual(forgot,['expired']);
  current.client.network={connected:false,cleanupPending:true,checkedAt:new Date().toISOString()};ui.poll();await flush();assert.equal(ui.$('status').textContent,'清理未完成');assert.equal(recentButton(ui,'first','forget-connection').disabled,true);
  current.client.network=null;current.client.leasePending=true;current.connections.push(connection('second'));ui.poll();await flush();assert.equal(recentButton(ui,'second','select-connection').disabled,true);
});

test('diagnostics show the failed layer and next action, and stale or unreadable evidence loses the ready badge',async()=>{
  const checkedAt=new Date().toISOString();let current=snapshot('first',{connected:true}),fail=false,refreshes=0;
  current.client.diagnostics={state:'connected',checkedAt,summary:'内网检查通过；应用需单独验证。',steps:[{id:'handshake',label:'隧道握手',status:'passed',message:'已收到握手。',action:'',checkedAt},{id:'application',label:'应用页面',status:'unknown',message:'尚未打开应用。',action:'选择下方已授权应用进行验证。',checkedAt:null}]};
  const ui=setup({state:async()=>{if(fail)throw new Error('IPC');return current;},refresh:async()=>{refreshes++;return current;}});
  await flush();assert.equal(ui.$('status').classList.contains('ready'),true);assert.match(ui.$('diagnostic-steps').textContent,/尚未打开应用.*下一步/);assert.equal(ui.$('diagnostic-steps').children[1].dataset.status,'unknown');
  assert.equal(ui.$('connection-step-services').attributes['aria-current'],'step');
  current.client.network.connected=false;current.client.diagnostics={...current.client.diagnostics,state:'degraded',summary:'域名解析未通过。',steps:[{id:'dns',label:'内网域名解析',status:'failed',message:'未解析到已配置的内网地址。',action:'检查站点 DNS 和分流规则。',checkedAt}]};ui.poll();await flush();assert.equal(ui.$('status').classList.contains('ready'),false);assert.match(ui.$('diagnostic-steps').textContent,/域名解析.*失败.*检查站点 DNS/);
  await ui.$('diagnose').onclick();assert.equal(refreshes,1);
  current.client.network={connected:true,checkedAt:new Date(Date.now()-60000).toISOString()};current.client.diagnostics.state='unknown';ui.poll();await flush();assert.equal(ui.$('status').textContent,'状态待确认');assert.equal(ui.$('status').classList.contains('ready'),false);
  assert.equal(ui.$('connection-step-network').attributes['aria-current'],'step');assert.equal(ui.$('connection-step-services').attributes['aria-current'],'false');
  assert.match(ui.$('diagnostics-message').textContent,/域名解析/);assert.match(ui.$('diagnostics-action').textContent,/检查站点 DNS/);
  fail=true;ui.poll();await flush();assert.equal(ui.$('diagnostic-steps').children[0].dataset.status,'unknown');assert.match(ui.$('diagnostics-summary').textContent,/无法读取/);assert.equal(ui.$('diagnose').disabled,false);assert.equal(ui.$('diagnose').textContent,'重新读取状态');
  fail=false;await ui.$('diagnose').onclick();assert.equal(ui.$('retry-state').hidden,true);
});
