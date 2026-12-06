import { randomInt, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { serviceDirectory, readServiceJson, writeServiceJson, serviceError } from './service-state.mjs';
import { exportClientConnection } from './client-export.mjs';
import { nativeAdminRequest } from './admin-request.mjs';

const lifetimeMs = 10 * 60 * 1000, maxAttempts = 5;
const rejected = () => serviceError('PAIRING_REJECTED', '设备码或数字密码无效、已过期或已使用，请在目标电脑重新生成。', 403);
const hash = (password, salt) => scryptSync(password, salt, 32).toString('hex');

/** One identity process owns this store; all reads and mutations share the same queue. */
export async function createPairingManager(runtime, { now = Date.now, exportProfile = exportClientConnection, deviceRequest = nativeAdminRequest } = {}) {
  const file = join(await serviceDirectory(runtime), 'pairing.json');
  let queue = Promise.resolve();
  const serial = operation => {
    const result = queue.then(operation);
    queue = result.catch(() => {});
    return result;
  };
  async function read() {
    let state = await readServiceJson(file, { optional: true });
    if (!state) {
      state = { schemaVersion: 1, deploymentId: runtime.profile.deploymentId, deviceCode: String(randomInt(100000000, 1000000000)), invitation: null };
      await writeServiceJson(file, state);
    }
    const item = state.invitation;
    if (state.schemaVersion !== 1 || state.deploymentId !== runtime.profile.deploymentId || !/^[1-9]\d{8}$/.test(state.deviceCode)
      || item && (!Number.isSafeInteger(item.expiresAt) || !Number.isInteger(item.attempts) || item.attempts < 0 || item.attempts > maxAttempts
        || !/^[a-f0-9]{32}$/.test(item.salt) || !/^[a-f0-9]{64}$/.test(item.passwordHash) || typeof item.consumed !== 'boolean')) {
      throw serviceError('PAIRING_STATE', '连接码记录无法校验，请检查本机服务数据。', 503);
    }
    return state;
  }
  const view = state => ({ deviceCode: state.deviceCode, origin: runtime.profile.access.publicBaseUrl,
    active: !!state.invitation && !state.invitation.consumed && state.invitation.attempts < maxAttempts && state.invitation.expiresAt > now(),
    expiresAt: state.invitation ? new Date(state.invitation.expiresAt).toISOString() : null,
    remainingAttempts: state.invitation ? maxAttempts - state.invitation.attempts : 0,
    requiresAccountLogin: true, requiresTrustedHttps: true });
  async function deviceAccess(action,deviceCode,password) {
    const response=await deviceRequest(runtime,'/internal/v1/native-device/access',{method:'POST',timeoutMs:30000,
      headers:{'x-mx-ops-token':runtime.secrets.opsToken},body:{action,deploymentId:runtime.profile.deploymentId,deviceCode,...(password===undefined?{}:{password})}});
    if(response.status!==200){
      if([401,403].includes(response.status))throw serviceError('DEVICE_ACCESS_REJECTED','设备码或设备密码无效，或访问授权已被撤销。',403);
      if(response.status===429)throw serviceError('DEVICE_ACCESS_RATE_LIMITED','尝试次数过多，请稍后重试。',429);
      throw serviceError('DEVICE_ACCESS_UNAVAILABLE','设备密码访问暂不可用，请检查服务端版本和已发布端口访问策略。',503);
    }
    return response.value;
  }
  function metadata(value,deviceCode,{password=false}={}) {
    if(value?.schemaVersion!==2||value.kind!=='native-device-access'||value.deviceCode!==deviceCode
      ||typeof value.active!=='boolean'||value.accessScope!=='published-services')throw serviceError('DEVICE_ACCESS_UNAVAILABLE','设备访问状态无法校验。',503);
    const result={schemaVersion:2,kind:value.kind,deviceCode,origin:runtime.profile.access.publicBaseUrl,active:value.active,accessScope:value.accessScope,
      credentialVersion:value.credentialVersion??null,updatedAt:value.updatedAt??null,
      ...(value.peerRevocation?{peerRevocation:{status:value.peerRevocation.status==='passed'?'passed':'pending'}}:{}),
      ...(typeof value.ready==='boolean'?{ready:value.ready}:{}),requiresAccountLogin:false,requiresTrustedHttps:true};
    if(password){if(typeof value.password!=='string'||!/^\d{12}$/.test(value.password))throw serviceError('DEVICE_ACCESS_UNAVAILABLE','密码已更新但返回格式无法校验，请重新更换。',503);result.password=value.password;}
    return result;
  }
  return {
    get: () => serial(async () => {
      const state=await read();let device;
      try{device=metadata(await deviceAccess('get',state.deviceCode),state.deviceCode);}
      catch{device={available:false,active:false,code:'DEVICE_ACCESS_UNAVAILABLE',message:'设备密码访问暂不可用，请检查服务端版本和发布策略。'};}
      return {...view(state),deviceAccess:device};
    }),
    rotateDevice: () => serial(async () => {
      const state=await read();state.invitation=null;await writeServiceJson(file,state);
      return metadata(await deviceAccess('rotate',state.deviceCode),state.deviceCode,{password:true});
    }),
    revokeDevice: () => serial(async () => {
      const state=await read();state.invitation=null;await writeServiceJson(file,state);
      return metadata(await deviceAccess('revoke',state.deviceCode),state.deviceCode);
    }),
    exchangeDevice: input => serial(async () => {
      if(!input||Object.keys(input).length!==4||input.schemaVersion!==2||input.kind!=='native-device'
        ||typeof input.deviceCode!=='string'||input.deviceCode.length>64||typeof input.password!=='string'||input.password.length>128)throw rejected();
      await read();
      const result=await deviceAccess('authenticate',input.deviceCode,input.password);
      if(result?.accessScope!=='published-services'||!result.token||result.token.auth_provider!=='native-device')throw serviceError('DEVICE_ACCESS_UNAVAILABLE','设备访问会话无法校验。',503);
      return {schemaVersion:2,kind:'native-device-session',accessScope:'published-services',profile:await exportProfile(runtime),token:result.token};
    }),
    create: () => serial(async () => {
      const state = await read(), password = String(randomInt(10000000, 100000000)), salt = randomBytes(16).toString('hex');
      state.invitation = { salt, passwordHash: hash(password, salt), expiresAt: now() + lifetimeMs, attempts: 0, consumed: false };
      await writeServiceJson(file, state);
      return { ...view(state), password };
    }),
    revoke: () => serial(async () => {
      const state = await read(); state.invitation = null;
      await writeServiceJson(file, state); return view(state);
    }),
    exchange: input => serial(async () => {
      const state = await read(), item = state.invitation;
      if (!item || !view(state).active) throw rejected();
      // Count every failed request globally, including a wrong device code. A
      // reverse proxy/source address cannot reset this persistent attempt limit.
      const validInput = input && Object.keys(input).length === 2 && /^[1-9]\d{8}$/.test(input.deviceCode)
        && typeof input.password === 'string' && /^\d{8}$/.test(input.password);
      const matches = validInput && timingSafeEqual(Buffer.from(hash(input.password, item.salt), 'hex'), Buffer.from(item.passwordHash, 'hex'))
        && input.deviceCode === state.deviceCode;
      if (!matches) {
        item.attempts += 1; await writeServiceJson(file, state); throw rejected();
      }
      const profile = await exportProfile(runtime);
      item.consumed = true; await writeServiceJson(file, state);
      return profile;
    })
  };
}
