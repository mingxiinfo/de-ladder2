export const networkEvidenceMaxAgeMs=30000;
const definitions=[
  ['profile','连接资料','已核对连接资料的结构、部署范围和证书信任。','如入口已迁移，请重新配对或向管理员取得新的连接资料。'],
  ['identity','公网身份入口','尚未请求公网身份入口。','登录时会检查已配置的 HTTPS 入口。'],
  ['account','设备与访问授权','尚未验证设备或访问权限。','输入设备码与设备密码，或使用兼容账号登录。'],
  ['preparation','本机网络组件','尚未准备本机网络组件。','登录后点击连接，并完成系统授权。'],
  ['lease','网络租约','尚未取得有效网络租约。','先登录并连接此部署。'],
  ['domestic','Domestic 同步','尚未确认公网服务器已应用本设备的连接配置。','先完成租约申请，再同步 Domestic。'],
  ['tunnel','本机隧道','尚未检查本机隧道。','连接后检查本机 WireGuard 服务。'],
  ['handshake','隧道握手','尚未确认与 Domestic 的近期握手。','连接后检查公网服务器与隧道 UDP 端口。'],
  ['route','内网路由','尚未检查内网流量是否经过本部署隧道。','连接后检查本部署的路由归属。'],
  ['splitDns','分域 DNS 配置','尚未检查本机分域 DNS 规则。','连接后检查本部署的 DNS 规则。'],
  ['dns','实际 DNS 查询','尚未验证内网 DNS 与系统解析结果。','连接后查询本部署固定的 launcher 内网名称。'],
  ['application','应用入口','尚未实际访问应用，应用列表不代表服务在线。','连接后打开已授权应用，确认页面和业务服务可用。'],
];
const liveSteps=new Set(['identity','account','tunnel','handshake','route','splitDns','dns']);
export const networkStepIds=['tunnel','handshake','route','splitDns','dns'];
export function diagnosticStep(id,status,message,action,checkedAt=null){
  const definition=definitions.find(value=>value[0]===id);
  return {id,label:definition[1],status,message:message??definition[2],action:action??definition[3],checkedAt};
}
export function diagnosticFailure(error,id){
  const code=error?.code??error?.cause?.code,status=error?.status;
  if(['CERT_HAS_EXPIRED','CERT_NOT_YET_VALID','DEPTH_ZERO_SELF_SIGNED_CERT','SELF_SIGNED_CERT_IN_CHAIN','UNABLE_TO_VERIFY_LEAF_SIGNATURE','UNABLE_TO_GET_ISSUER_CERT_LOCALLY','ERR_TLS_CERT_ALTNAME_INVALID'].includes(code))return {
    message:'HTTPS 证书校验失败，未信任此次连接。',action:'核对电脑时间、入口域名与证书；私有 CA 部署请向管理员重新取得可信连接资料。不要关闭证书校验。'};
  if(status===401)return {message:'访问验证失败或会话已过期。',action:'重新输入目标设备的连接密码；使用兼容登录时核对账号密码。无需提供 SSH 密码或运维 Token。'};
  if(status===403)return {message:'当前操作没有获得服务器授权。',action:'请目标电脑的管理员核对设备密码是否已更换或关闭，以及服务访问授权。'};
  if(['ETIMEDOUT','ETIMEOUT','ECONNREFUSED','ECONNRESET','ENETUNREACH','EHOSTUNREACH','ENOTFOUND','EAI_AGAIN'].includes(code)||['TimeoutError','AbortError'].includes(error?.name))return {
    message:id==='identity'?'无法完成公网身份入口连接。':'本阶段的网络请求未完成，无法确认当前结果。',action:'检查本机网络、入口域名解析及 Domestic 公网端口；网络恢复后重新检查。'};
  if(Number.isInteger(status)&&status>=500)return {message:'服务器暂时无法完成本阶段请求。',action:'稍后重试；持续失败时请管理员检查 Domestic 回源、站点隧道和身份服务。'};
  if(id==='preparation')return {message:'本机网络组件未准备就绪。',action:'完成系统管理员授权，核对 WireGuard 组件；如上次异常退出，请先清理本部署的旧连接。'};
  if(id==='lease')return {message:'网络租约未通过校验或续期。',action:'断开后重新连接；持续失败时请管理员检查账号授权与客户端地址池。'};
  if(id==='domestic')return {message:'未确认 Domestic 已应用本设备的连接配置。',action:'请管理员检查 Domestic 同步任务和站点连接，再重试连接。'};
  if(id==='account')return {message:'访问授权响应未通过校验。',action:'请核对入口属于目标部署，并让管理员检查设备连接与服务访问授权。'};
  return {message:'本阶段检查未完成，当前状态不能确认。',action:definitions.find(value=>value[0]===id)?.[3]??'重新检查；持续失败时请联系管理员。'};
}
export function freshNetworkEvidence(evidence,now){
  const checked=Date.parse(evidence?.checkedAt);
  return Number.isFinite(checked)&&now>=checked&&now-checked<=networkEvidenceMaxAgeMs;
}
export function createDiagnosticTracker(now){
  const records=new Map(definitions.map(([id])=>[id,diagnosticStep(id,id==='profile'?'passed':id==='application'||id==='identity'?'unknown':'blocked')]));
  let checkedAt=null;
  const set=(id,status,message,action,at=new Date(now()).toISOString())=>{records.set(id,diagnosticStep(id,status,message,action,at));if(at&&(!checkedAt||Date.parse(at)>Date.parse(checkedAt)))checkedAt=at;};
  return {
    set,
    fail(id,error){const failure=diagnosticFailure(error,id);set(id,'failed',failure.message,failure.action);},
    resetNetwork({keepPreparation=false}={}){for(const id of [...(keepPreparation?[]:['preparation']),'lease','domestic',...networkStepIds])records.set(id,diagnosticStep(id,'blocked'));},
    resetAccount(){for(const id of ['identity','account','application'])records.set(id,diagnosticStep(id,id==='account'?'blocked':'unknown'));},
    evidence(value){for(const item of value?.steps??[])if(networkStepIds.includes(item.id))set(item.id,item.status,item.message,item.action,item.checkedAt??value.checkedAt);},
    snapshot({network,busy,authenticated}){
      const stale=!!network&&!freshNetworkEvidence(network,now());
      const steps=[...records.values()].map(value=>{
        if(value.status==='passed'&&liveSteps.has(value.id)&&value.checkedAt&&now()-Date.parse(value.checkedAt)>networkEvidenceMaxAgeMs)return {...value,status:'unknown',message:'最近检查结果已超过 30 秒，当前状态待确认。',action:'点击重新检查；检查完成前不要把历史连接当作在线。'};
        return {...value};
      });
      const failed=steps.find(value=>value.status==='failed');
      const connected=authenticated&&network?.connected===true&&!stale&&!failed;
      const state=busy?'checking':connected?'connected':network?.cleanupPending?'degraded':stale?'unknown':failed||network?'degraded':'not-connected';
      const summary=state==='checking'?'正在检查连接链路。':state==='connected'?'近期隧道、握手、路由和 DNS 检查通过；应用服务仍需单独验证。'
        :network?.cleanupPending?'本机连接清理尚未确认，请完成清理后再连接或切换设备。':state==='unknown'?'检查结果已过期，当前连接状态待确认。'
        :failed?`${failed.label}需要处理。`:network?'内网连接尚未全部通过，请查看分项结果。':'尚未连接内网；登录成功不代表隧道已连接。';
      return {checkedAt,state,summary,steps};
    },
  };
}
