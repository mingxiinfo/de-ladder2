import { randomInt, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { serviceDirectory, readServiceJson, writeServiceJson, serviceError } from './service-state.mjs';
import { exportClientConnection } from './client-export.mjs';

const lifetimeMs = 10 * 60 * 1000, maxAttempts = 5;
const rejected = () => serviceError('PAIRING_REJECTED', '设备码或数字密码无效、已过期或已使用，请在目标电脑重新生成。', 403);
const hash = (password, salt) => scryptSync(password, salt, 32).toString('hex');

/** One identity process owns this store; all reads and mutations share the same queue. */
export async function createPairingManager(runtime, { now = Date.now, exportProfile = exportClientConnection } = {}) {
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
  return {
    get: () => serial(async () => view(await read())),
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
