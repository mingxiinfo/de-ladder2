import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { serviceDirectory, readServiceJson, writeServiceJson, validateServicesState, emptyServicesState, serviceError } from './service-state.mjs';
import { normalizeServiceRequests, validateServiceRules, serviceGeneration, serviceReservedPorts } from './service-rules.mjs';
import { allocateInternalPorts } from './service-port-allocation.mjs';
import { buildDomesticServicesRequest, applyDomesticServices } from './domestic-services.mjs';

const active = task => ['queued','running'].includes(task?.status);
const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const now = () => new Date().toISOString();
const publicError = error => ({ code: /^SERVICE_|^GATEWAY_/.test(error?.code || '') ? error.code : 'SERVICE_APPLY_FAILED',
  message: /^SERVICE_|^GATEWAY_/.test(error?.code || '') ? error.message : '服务变更未完成，请检查隧道和安装与运行日志后重试。' });

/** The Identity process is the sole writer; the gateway consumes an owned desired-state file. */
export async function createServiceManager(runtime, dependencies = {}) {
  const io = { directory: serviceDirectory, read: readServiceJson, write: writeServiceJson, remote: applyDomesticServices, allocate: allocateInternalPorts, delay, ...dependencies };
  const directory = await io.directory(runtime), stateFile = join(directory,'services.json'), controller = new AbortController();
  let state = validateServicesState(runtime, await io.read(stateFile,{optional:true}) || emptyServicesState(runtime));
  state.domesticRevision ??= 0;
  let running, closed = false, serial = Promise.resolve(),writes=Promise.resolve();
  let capabilityProbe, capabilityCheckedAt = 0, publicHttp = false, capabilityGeneration = null;
  function refreshCapabilities() {
    if (closed || running || capabilityProbe || Date.now() - capabilityCheckedAt < 15000) return;
    publicHttp = false;
    const request = buildDomesticServicesRequest(runtime.profile, { kind: 'services.status', requestId: randomUUID() });
    capabilityProbe = Promise.resolve().then(() => io.remote(runtime, request, { signal: controller.signal })).then(snapshot => {
      if (snapshot?.status === 'status' && snapshot.capability === 'services-v1' && snapshot.revision === state.domesticRevision
          && (snapshot.revision === 0 || snapshot.generation === serviceGeneration(state.appliedServices)) && snapshot.publicHttp === true) {
        publicHttp = true; capabilityGeneration = serviceGeneration(state.appliedServices);
      }
    }, () => {}).finally(() => { capabilityCheckedAt = Date.now(); capabilityProbe = null; });
  }
  const locked = operation => { const result = serial.then(operation); serial = result.catch(()=>{}); return result; };
  const persist = () => { const snapshot=structuredClone(state),operation=writes.then(()=>io.write(stateFile,snapshot));writes=operation.catch(()=>{});return operation; };
  const event = async (task,stage,message,level='info') => { task.events.push({at:now(),stage,level,message}); task.events=task.events.slice(-100);task.updatedAt=now();await persist(); };
  async function remote(kind, task, services) {
    const request = buildDomesticServicesRequest(runtime.profile, kind === 'services.status' ? {kind,requestId:task.id} :
      {kind,requestId:task.id,expectedRevision:task.domesticRevision-1,revision:task.domesticRevision,services});
    return io.remote(runtime,request,{signal:controller.signal});
  }
  async function gateway(services, requestId) {
    const generation=serviceGeneration(services), startedAt=Date.now();
    await io.write(join(directory,'gateway-desired.json'),{schemaVersion:1,deploymentId:runtime.profile.deploymentId,services,generation,requestId});
    for(let i=0;i<100;i++) {
      controller.signal.throwIfAborted();
      const status=await io.read(join(directory,'gateway-status.json'),{optional:true});
      if(status?.deploymentId===runtime.profile.deploymentId && status.requestId===requestId && Date.parse(status.checkedAt)>=startedAt-1000) {
        if(status.phase==='ready'&&status.generation===generation)return;
        if(status.phase==='failed')throw serviceError(status.error?.code || 'GATEWAY_APPLY_FAILED',status.error?.message || '网关变更失败，请检查本机端口是否占用。');
      }
      await io.delay(200,undefined,{signal:controller.signal});
    }
    throw serviceError('GATEWAY_TIMEOUT','内置网关未及时确认变更，请查看运行日志。',504);
  }
  async function execute(task) {
    let localChanged=false, remoteAttempted=false;
    try {
      task.status='running';await event(task,'checking','核对当前生效配置');
      const snapshot=await remote('services.status',task);
      if(['unknown','rollback-failed'].includes(snapshot.status)||snapshot.task?.status==='pending')throw serviceError('SERVICE_REMOTE_UNCONFIRMED','上次公网变更结果尚未确认，网关已停止转发，请检查诊断后重试。');
      if(snapshot.status!=='status'||snapshot.capability!=='services-v1')throw serviceError('SERVICE_CONTROLLER_UNAVAILABLE','请先在本机高级管理中更新内置网关与服务控制组件。',503);
      const targetGeneration=serviceGeneration(task.services), previousGeneration=serviceGeneration(state.appliedServices);
      if(snapshot.revision===task.domesticRevision&&snapshot.generation===targetGeneration) {
        await gateway(task.services,task.id);localChanged=true;
      } else {
        if(snapshot.revision!==state.domesticRevision || (snapshot.revision>0&&snapshot.generation!==previousGeneration))throw serviceError('SERVICE_REMOTE_CONFLICT','公网服务器的生效版本与本机不一致，请导出诊断后核对。');
        if(snapshot.task?.status==='pending')throw serviceError('SERVICE_REMOTE_UNCONFIRMED','上次公网变更结果尚未确认，已暂停发布，请检查诊断。');
        await event(task,'planning','检查公网端口与已有服务');
        const plan=await remote('services.plan',task,task.services);
        if(plan.status!=='planned'&&plan.status!=='applied')throw serviceError('SERVICE_REMOTE_REJECTED','公网端口或配置检查未通过，已有服务保持不变。');
        await event(task,'gateway','更新 Internal 网关');
        await gateway(task.services,task.id);localChanged=true;
        await event(task,'domestic','更新公网转发');remoteAttempted=true;
        let receipt=await remote('services.apply',task,task.services);
        if(receipt.status!=='applied') {
          const check=await remote('services.status',task);
          if(check.status==='status'&&check.revision===task.domesticRevision&&check.generation===targetGeneration)receipt={status:'applied'};
          else if(receipt.status==='unknown'||receipt.status==='rollback-failed'||check.status!=='status'||check.task?.status==='pending')throw serviceError('SERVICE_REMOTE_UNCONFIRMED','公网变更结果尚未确认，网关已停止转发；恢复连接后重试。');
          else throw serviceError('SERVICE_REMOTE_REJECTED','公网变更失败并已回退，请检查端口占用后重试。');
        }
      }
      state.appliedServices=task.services;state.appliedRevision=task.revision;state.domesticRevision=task.domesticRevision;
      task.status='completed';task.error=null;await event(task,'completed','服务配置已生效');
    } catch(error) {
      if(controller.signal.aborted)return; // Durable running task is reconciled on the next start.
      let result=publicError(error);
      if(localChanged||remoteAttempted||error.code==='SERVICE_REMOTE_UNCONFIRMED') {
        const unconfirmed=error.code==='SERVICE_REMOTE_UNCONFIRMED';
        try { await gateway(unconfirmed ? [] : state.appliedServices,randomUUID()); }
        catch { result={code:'GATEWAY_ROLLBACK_FAILED',message:'变更失败，旧网关配置未确认恢复，请检查运行日志。'}; }
      }
      task.status='failed';task.error=result;await event(task,'failed',result.message,'error');
    }
  }
  function launch(task) { const execution=execute(task).finally(()=>{if(running===execution)running=null;});running=execution;execution.catch(()=>{}); }
  const unfinished=state.tasks.filter(task=>active(task)||task===state.tasks.at(-1)&&task.error?.code==='SERVICE_REMOTE_UNCONFIRMED');
  if(unfinished.length>1)throw serviceError('SERVICE_STATE','存在多个未完成的服务变更，未自动覆盖。');
  if(unfinished[0])launch(unfinished[0]);
  else await gatewayStartup();
  async function gatewayStartup() {
    // Boot restores only the last confirmed state. A new request starts its own transaction.
    const unconfirmed=['SERVICE_REMOTE_UNCONFIRMED','GATEWAY_ROLLBACK_FAILED'].includes(state.tasks.at(-1)?.error?.code);
    const services=unconfirmed?[]:state.appliedServices;
    await io.write(join(directory,'gateway-desired.json'),{schemaVersion:1,deploymentId:runtime.profile.deploymentId,services,generation:serviceGeneration(services),requestId:randomUUID()});
  }
  return {
    async get() {
      refreshCapabilities();
      const status=await io.read(join(directory,'gateway-status.json'),{optional:true});
      const fresh=status?.deploymentId===runtime.profile.deploymentId&&Date.now()-Date.parse(status.checkedAt)<5000;
      return {revision:state.revision,appliedRevision:state.appliedRevision,services:structuredClone(state.services),appliedServices:structuredClone(state.appliedServices),
        task:structuredClone(state.tasks.at(-1)||null),gateway:fresh?status:{phase:'unavailable',listeners:[]},
        capabilities:{protocols:['http','tcp','udp'],websocket:true,autoInternalPort:true,publicHttp:publicHttp && capabilityGeneration === serviceGeneration(state.appliedServices) && Date.now() - capabilityCheckedAt < 15000,publicHttpStatus:capabilityProbe?'checking':publicHttp?'confirmed':'unavailable',limit:32},
        ports:{internalAddress:runtime.profile.network.internalAddress,internalHost:`launcher.${runtime.profile.access.dns.zone}`,publicHost:new URL(runtime.profile.access.publicBaseUrl).hostname,reserved:serviceReservedPorts(runtime.profile)}};
    },
    task(id) { const task=state.tasks.find(item=>item.id===id);if(!task)throw serviceError('SERVICE_TASK_NOT_FOUND','任务不存在。',404);return structuredClone(task); },
    put(input) { return locked(async()=>{
      if(closed)throw serviceError('SERVICE_CLOSED','服务正在停止。',503);
      if(!input||Object.keys(input).some(key=>!['expectedRevision','requestId','services'].includes(key))||!Number.isSafeInteger(input.expectedRevision)||input.expectedRevision<0||!/^[A-Za-z0-9-]{8,80}$/.test(input.requestId||''))throw serviceError('SERVICE_REQUEST_INVALID','服务变更请求无效。',422);
      const previous=state.tasks.find(item=>item.id===input.requestId);
      let requested,requestHash;
      // Replay a pre-auto numeric request before applying the new Domestic default:
      // its business port may be reserved on Domestic while its old Internal port was legal.
      if(previous&&Array.isArray(input.services)&&input.services.every(rule=>Number.isInteger(rule?.internalPort))) {
        try {
          const services=validateServiceRules(runtime.profile,input.services.map(rule=>({...rule,domesticPort:rule.domesticPort??rule.internalPort})));
          const legacyHash=fingerprint({...input,services});
          if(previous.requestHash===legacyHash)requestHash=legacyHash;
        } catch { /* Only an exact old normalized hash can authorize legacy replay. */ }
      }
      if(requestHash===undefined) {
        requested=normalizeServiceRequests(runtime.profile,input.services);
        requestHash=fingerprint({expectedRevision:input.expectedRevision,requestId:input.requestId,services:requested});
      }
      if(previous) {
        if(previous.requestHash!==requestHash)throw serviceError('SERVICE_REQUEST_CONFLICT','请求编号已用于其他配置，请刷新后重试。');
        if(previous.error?.code==='SERVICE_REMOTE_UNCONFIRMED'&&!running){
          // 旧请求的重放也必须在写入锁内核对当前版本，不能恢复另一窗口已替换的整份服务列表。
          if(previous!==state.tasks.at(-1)||previous.revision!==state.revision||!isDeepStrictEqual(state.services,previous.services))throw serviceError('SERVICE_REVISION_CONFLICT','配置已在其他窗口修改，请刷新后核对。');
          previous.status='queued';await persist();launch(previous);
        }return {taskId:previous.id,revision:previous.revision};
      }
      if(running||state.tasks.some(active))throw serviceError('SERVICE_BUSY','上一项服务变更尚未结束，请稍后重试。');
      if(input.expectedRevision!==state.revision)throw serviceError('SERVICE_REVISION_CONFLICT','配置已在其他窗口修改，请刷新后核对。');
      const services=await io.allocate(runtime.profile,requested,{appliedServices:state.appliedServices,signal:controller.signal});
      const task={id:input.requestId,requestHash,revision:state.revision+1,domesticRevision:state.domesticRevision+1,services,status:'queued',createdAt:now(),updatedAt:now(),events:[]};
      state={...state,revision:task.revision,services,tasks:[...state.tasks.slice(-19),task]};await persist();launch(task);return {taskId:task.id,revision:task.revision};
    }); },
    async close() { closed=true;controller.abort();await serial;await running;await capabilityProbe;await writes; }
  };
}
