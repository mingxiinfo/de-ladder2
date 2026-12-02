const api=window.nativeH2i,$=id=>document.getElementById(id);let view=null,busy=false;
function render(next){view=next;const state=next.client,profile=next.profile,logged=!!state?.authenticated;
  $('origin').textContent=profile?.origin??'尚未导入';$('deployment').textContent=profile?`${profile.deploymentId} · DNS ${profile.dns.matchDomains.join(', ')} → ${profile.dns.server}`:'从 Internal 的概览或高级设置下载 .h2i.json 连接资料。';
  $('login-panel').hidden=logged;$('session-panel').hidden=!logged&&!state?.network&&!state?.leasePending;$('login-button').disabled=!profile||busy||!!state?.network||!!state?.leasePending;
  $('recover').hidden=!profile||!next.networkAvailable;$('recover').disabled=busy||!!state?.leasePending||!!state?.network;
  $('status').textContent=state?.network?.connected?'内网已就绪':state?.network?'连接检查未通过':logged?'已登录 · 未连接':'未连接';$('status').classList.toggle('ready',state?.network?.connected===true);
  $('user').textContent=state?.userId??'';$('permission').textContent=state?.access?.canManage?'管理员账号':'应用只读访问 · 按账号授权';
  $('network-reason').textContent=next.networkReason??'通过当前部署的 Domestic 中继连接内网。';
  $('connect').disabled=!next.networkAvailable||busy||!!state?.leasePending||!!state?.network;$('disconnect').hidden=!state?.leasePending&&!state?.network;
  const labels={tunnelApplied:'隧道',handshakeReady:'握手',routeReady:'路由',splitDnsReady:'域名规则',dnsReady:'域名解析',connected:'内网可用',checkedAt:'上次核验',cleanupPending:'待清理'};
  $('evidence').hidden=!state?.network;$('evidence').textContent=state?.network?Object.entries(state.network).map(([key,value])=>`${labels[key]??key}: ${key==='cleanupPending'?(value?'是':'否'):typeof value==='boolean'?(value?'通过':'未通过'):value}`).join('\n'):'';
  const apps=logged?state.access?.applications??[]:[];$('app-count').textContent=String(apps.length);$('apps').replaceChildren();$('empty').hidden=apps.length>0;
  $('empty').textContent=logged?'当前账号暂无已配置应用。管理员配置后可刷新。':'登录后显示管理员为当前账号配置的应用。';
  for(const item of apps){const button=document.createElement('button');button.className='app';button.textContent=item.name;const label=document.createElement('span');label.textContent=item.category||new URL(item.url).hostname;button.append(label);button.onclick=()=>run(()=>api.openApp(item.id));$('apps').append(button);}
}
async function run(action){if(busy)return;busy=true;$('notice').classList.remove('error');$('notice').textContent='正在处理…';document.querySelectorAll('button').forEach(button=>button.disabled=true);
  try{const result=await action();if(result?.profile!==undefined)render(result);$('notice').textContent='操作完成。';}
  catch(error){$('notice').textContent=String(error.message).replace(/^Error invoking remote method '[^']+': Error: /,'');$('notice').classList.add('error');}
  finally{busy=false;document.querySelectorAll('button').forEach(button=>button.disabled=false);if(view)render(await api.state());}}
$('import').onclick=()=>run(()=>api.importProfile());$('login').onsubmit=event=>{event.preventDefault();const password=$('password').value;$('password').value='';void run(()=>api.login($('account').value,password));};
$('recover').onclick=()=>run(()=>api.recoverNetwork());
for(const id of ['refresh','logout','connect','disconnect'])$(id).onclick=()=>run(()=>api[id]());
$('devices').onclick=()=>run(async()=>{const result=await api.devices();$('device-list').hidden=false;$('device-list').replaceChildren();for(const item of result.devices){const row=document.createElement('div');row.textContent=`${item.deviceLabel||item.deviceId||'设备'} · ${item.platform||'未知平台'}`;$('device-list').append(row);}if(!result.devices.length)$('device-list').textContent='暂无已登记设备。';});
if(api){void api.state().then(result=>{render(result);$('notice').textContent='请从 QP Tunnel Internal 导出连接资料并导入。';});}else{$('notice').textContent='请通过 QP Tunnel Connect 应用打开此界面。';$('notice').classList.add('error');}
if(api)setInterval(()=>{if(!busy)void api.state().then(render).catch(()=>{});},5000);
