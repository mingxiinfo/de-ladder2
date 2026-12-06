const api=window.nativeH2i,$=id=>document.getElementById(id);let view=null,busy=false,pairingOpen=false,stateUnavailable=true,generation=0,stateRead=0,deviceScope=null,profileScope=null,diagnosticScope=null;
const workspace=window.qpWorkspace;
if(workspace?.embedded){document.documentElement.dataset.workspaceEmbedded='true';workspace.onDeactivate(()=>{$('password').value='';$('pair-password').value='';});}
function notice(message,error=false){$('notice').textContent=message;$('notice').classList.toggle('error',error);}
const node=(tag,text,className)=>{const element=document.createElement(tag);if(text!==undefined)element.textContent=text;if(className)element.className=className;return element;};
const timeLabel=(value,unknown='尚未检查')=>{if(typeof value!=='string'||!value)return unknown;const date=new Date(value);return Number.isFinite(date.getTime())?date.toLocaleString('zh-CN',{hour12:false}):unknown;};
const fresh=value=>{const age=Date.now()-Date.parse(value);return Number.isFinite(age)&&age>=0&&age<=30000;};
function renderConnections(next,locked){
  const connections=next.connections??[],active=!!next.client?.network||!!next.client?.leasePending;
  $('recent-connections').hidden=connections.length===0;$('connection-list').replaceChildren();
  $('connection-store-warning').hidden=!next.connectionStoreError;$('connection-store-warning').textContent=next.connectionStoreError??'';
  for(const item of connections){
    const row=node('article',undefined,'connection-item'+(item.current?' current':''));row.dataset.connectionId=item.id;
    row.append(node('strong',item.name||item.deploymentId),node('span',item.available===false?'需要重新添加':item.current?'当前入口':'已保存 · 未检查','badge'),node('code',item.origin||'入口资料不可用'),node('small','最近选择：'+timeLabel(item.lastUsedAt,'未知时间')));
    if(item.problem)row.append(node('p',item.problem));
    const actions=node('div',undefined,'actions'),select=node('button',item.current?'已选择':'选择设备','secondary'),forget=node('button','忘记','secondary');
    select.dataset.action='select-connection';forget.dataset.action='forget-connection';select.dataset.connectionId=forget.dataset.connectionId=item.id;
    select.disabled=locked||active||item.current||item.available===false;forget.disabled=locked||item.current&&active;
    select.setAttribute('aria-label','选择 '+(item.name||item.deploymentId));forget.setAttribute('aria-label','忘记 '+(item.name||item.deploymentId));
    select.onclick=()=>run(()=>api.selectConnection(item.id));forget.onclick=()=>run(()=>api.forgetConnection(item.id));
    actions.append(select,forget);row.append(actions);$('connection-list').append(row);
  }
}
function renderDiagnostics(next){
  const state=next.client,diagnostics=state?.diagnostics,logged=!!state?.authenticated;
  const failures=(diagnostics?.steps??[]).filter(step=>step.status==='failed').map(step=>step.id),scope=JSON.stringify([next.profile?.id,next.profile?.origin,stateUnavailable,diagnostics?.state,failures]);
  if(scope!==diagnosticScope){diagnosticScope=scope;$('diagnostics-details').open=stateUnavailable||failures.length>0||['checking','unknown'].includes(diagnostics?.state);}
  $('diagnostics-panel').hidden=!next.profile;
  $('diagnose').disabled=busy||!!state?.busy;$('diagnose').textContent=stateUnavailable?'重新读取状态':logged?'重新检查':'检查本机组件';
  $('diagnostics-summary').textContent=stateUnavailable?'无法读取客户端状态，当前连接是否可用尚未确认。请先重新读取状态。':diagnostics?.summary??'登录后检查公网入口与账号；连接后检查隧道、路由和 DNS。';
  $('diagnostics-component').textContent=stateUnavailable?'本机组件状态待确认。':next.networkAvailable?'本机网络组件可用。':next.networkReason??'本机网络组件不可用，请检查系统权限与安装状态。';
  $('diagnostics-time').textContent='最近检查：'+timeLabel(diagnostics?.checkedAt);
  const issue=(diagnostics?.steps??[]).find(step=>step.status==='failed')??(diagnostics?.state==='unknown'?(diagnostics.steps??[]).find(step=>step.status==='unknown'):null);
  $('diagnostics-next-step').hidden=!stateUnavailable&&!issue;
  $('diagnostics-message').textContent=stateUnavailable?'当前检查结果不可读取，不能据此判断设备在线。':issue?`${issue.label}：${issue.message}`:'';
  $('diagnostics-action').textContent=stateUnavailable?'下一步：点击“重新读取状态”。恢复后重新检查连接。':issue?.action?'下一步：'+issue.action:'';
  $('diagnostic-steps').replaceChildren();
  const labels={passed:'通过',failed:'失败',pending:'检查中',unknown:'待确认',blocked:'等待前置步骤'};
  for(const step of diagnostics?.steps??[]){
    const status=stateUnavailable?'unknown':step.status,row=node('li',undefined,'diagnostic-step'),heading=node('div'),detail=node('div');
    row.dataset.stepId=step.id;row.dataset.status=status;
    heading.append(node('strong',step.label),node('span',labels[status]??'待确认','badge'));
    detail.append(node('p',stateUnavailable?'客户端状态不可读取；上次记录不能证明当前连接可用。':step.message));
    if(step.action)detail.append(node('small','下一步：'+step.action));
    if(step.checkedAt)detail.append(node('small','检查时间：'+timeLabel(step.checkedAt)));
    row.append(heading,detail);$('diagnostic-steps').append(row);
  }
}
function render(next){view=next;const state=next.client,profile=next.profile,logged=!!state?.authenticated,locked=busy||stateUnavailable||!!state?.busy;
  const selected=JSON.stringify([profile?.id,profile?.origin,profile?.deploymentId]);
  if(selected!==profileScope){profileScope=selected;$('account').value='';$('password').value='';$('pair-password').value='';$('pair-code').value=profile?.deviceCode??'';if(profile?.origin)$('pair-origin').value=profile.origin;}
  const scope=JSON.stringify([profile?.origin,profile?.deploymentId,logged?state.userId:null]);
  if(scope!==deviceScope){deviceScope=scope;$('device-list').hidden=true;$('device-list').replaceChildren();}
  document.querySelectorAll('button').forEach(button=>button.disabled=locked);
  renderConnections(next,locked);renderDiagnostics(next);
  $('retry-state').hidden=!stateUnavailable;$('retry-state').disabled=busy;
  $('import').disabled=locked||!!state?.network||!!state?.leasePending;
  $('pair-panel').hidden=logged&&!pairingOpen;$('pair-button').disabled=locked||!!state?.network||!!state?.leasePending;
  $('show-pair').hidden=!profile;$('show-pair').disabled=locked||!!state?.network||!!state?.leasePending;
  $('connection-name').textContent=profile?.name?'当前入口 · '+profile.name:'当前入口';
  $('connection-summary').hidden=!profile;
  $('origin').textContent=profile?.origin??'尚未添加';$('deployment').textContent=profile?`${profile.deploymentId} · DNS ${profile.dns.matchDomains.join(', ')} → ${profile.dns.server}`:'';
  $('login-panel').hidden=logged;$('session-panel').hidden=!logged&&!state?.network&&!state?.leasePending;$('login-button').disabled=!profile||locked||!!state?.network||!!state?.leasePending;
  $('recover').hidden=!profile||!next.networkAvailable;$('recover').disabled=locked||!!state?.leasePending||!!state?.network;
  const verified=logged&&state?.network?.connected===true&&fresh(state.network.checkedAt)&&(!state.diagnostics||state.diagnostics.state==='connected');
  const step=!logged||pairingOpen?'details':verified&&!stateUnavailable?'services':'network';
  for(const name of ['details','network','services'])$('connection-step-'+name).setAttribute('aria-current',step===name?'step':'false');
  $('status').textContent=stateUnavailable?'状态待确认':state?.sessionError?'访问授权已失效':state?.network?.cleanupPending?'清理未完成':verified?'内网已验证':state?.diagnostics?.state==='checking'?'正在检查':state?.network?state.diagnostics?.state==='unknown'||!fresh(state.network.checkedAt)?'状态待确认':'连接检查未通过':logged?state.authKind==='device'?'已授权 · 未连接':'已登录 · 未连接':'未连接';$('status').classList.toggle('ready',!stateUnavailable&&verified);
  $('user').textContent=state?.authKind==='device'?'设备授权已验证':state?.userId??'';$('permission').textContent=state?.authKind==='device'?'可访问目标设备已发布的服务。':state?.access?.canManage?'管理员账号':'已授权服务';
  $('devices').hidden=state?.authKind==='device';$('logout').textContent=state?.authKind==='device'?'退出设备授权':'退出账号';
  $('connect').textContent=state?.authKind==='device'?'连接服务':'连接内网';
  $('network-reason').textContent=state?.sessionError??next.networkReason??(verified&&!stateUnavailable?'可以打开下方服务。':'请完成本机授权，连接目标设备。');
  $('connect').disabled=!logged||!next.networkAvailable||locked||!!state?.leasePending||!!state?.network;$('disconnect').hidden=!state?.leasePending&&!state?.network;
  const labels={tunnelApplied:'隧道',handshakeReady:'握手',routeReady:'路由',splitDnsReady:'域名规则',dnsReady:'域名解析',connected:'内网可用',checkedAt:'上次核验',cleanupPending:'待清理'};
  $('evidence').hidden=!state?.network;$('evidence').textContent=state?.network?Object.entries(state.network).filter(([key])=>key!=='steps').map(([key,value])=>`${labels[key]??key}: ${key==='cleanupPending'?(value?'是':'否'):typeof value==='boolean'?(value?'通过':'未通过'):value}`).join('\n'):'';
  const apps=logged?state.access?.applications??[]:[];$('services-section').hidden=!logged;$('app-count').textContent=String(apps.length);$('apps').replaceChildren();$('empty').hidden=apps.length>0;
  $('empty').textContent=logged?(state.authKind==='device'?'目标电脑暂未发布可打开的网页服务。发布后可刷新。':'当前账号暂无已配置应用。管理员配置后可刷新。'):'验证目标设备后，显示它已发布的网页服务。';
  for(const item of apps){const button=document.createElement('button');button.className='app';button.disabled=locked;button.textContent=item.name;const label=document.createElement('span');label.textContent=item.category||new URL(item.url).hostname;button.append(label);button.onclick=()=>run(()=>api.openApp(item.id));$('apps').append(button);}
}
async function readState({initial=false}={}){
  const actionGeneration=generation,request=++stateRead;$('retry-state').disabled=true;
  try{const result=await api.state();if(actionGeneration!==generation||request!==stateRead||busy)return;
    const recovered=stateUnavailable;stateUnavailable=false;render(result);
    if(result.client?.sessionError)notice(result.client.sessionError,true);
    else if(initial)notice('');
    else if(recovered)notice('客户端状态已恢复。');
  }catch{if(actionGeneration!==generation||request!==stateRead||busy)return;
    stateUnavailable=true;if(view)render(view);else document.querySelectorAll('button').forEach(button=>button.disabled=true);
    $('status').textContent='状态待确认';$('status').classList.remove('ready');$('retry-state').hidden=false;$('retry-state').disabled=false;
    notice('无法读取客户端状态，请重试。当前连接状态尚未确认。',true);
  }
}
async function run(action,success='操作完成。'){if(busy||stateUnavailable||view?.client?.busy)return;busy=true;generation++;stateRead++;notice('正在处理…');if(view)render(view);
  try{const result=await action();if(result?.profile!==undefined){pairingOpen=false;render(result);}notice(typeof success==='function'?success(result):success);}
  catch(error){notice(String(error.message).replace(/^Error invoking remote method '[^']+': Error: /,''),true);}
  finally{busy=false;await readState();}}
$('import').onclick=()=>run(()=>api.importProfile());$('login').onsubmit=event=>{event.preventDefault();const password=$('password').value;$('password').value='';void run(()=>api.login($('account').value,password));};
$('pair').onsubmit=event=>{event.preventDefault();const password=$('pair-password').value,origin=$('pair-origin').value.trim(),code=$('pair-code').value;$('pair-password').value='';void run(async()=>{const verified=await api.pairDevice(origin,code,password);pairingOpen=false;render(verified);return api.connect();},result=>result?.client?.network?.connected?'连接检查已通过，请打开已发布的服务进行验证。':'设备授权已验证，连接尚未建立。可点击“连接服务”继续。');};
$('show-pair').onclick=()=>{pairingOpen=!pairingOpen;$('pair-password').value='';if(view)render(view);};
$('retry-state').onclick=()=>readState();
$('diagnose').onclick=()=>stateUnavailable?readState():run(()=>api.refresh());
$('recover').onclick=()=>run(()=>api.recoverNetwork());
for(const id of ['refresh','logout','connect','disconnect'])$(id).onclick=()=>run(()=>api[id]());
$('devices').onclick=()=>run(async()=>{const result=await api.devices();$('device-list').hidden=false;$('device-list').replaceChildren(node('p','这是账号登记记录，未检查这些设备是否在线。'));for(const item of result.devices){const row=document.createElement('div');row.textContent=`${item.deviceLabel||item.deviceId||'设备'} · ${item.platform||'未知平台'}`;$('device-list').append(row);}if(!result.devices.length)$('device-list').textContent='暂无已登记设备。';});
document.querySelectorAll('button').forEach(button=>button.disabled=true);
if(api){void readState({initial:true});setInterval(()=>{if(!busy)void readState();},5000);}else notice('请通过 QP Tunnel 应用打开此界面。',true);
