import { createHash, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { preserveMethodMetadata } from './method-metadata.mjs';
import { checkPublishedServiceAccess, assertPublishedServicesAccess } from './domestic-service-access.mjs';
import { reconcileH2iPeers, readAppliedH2iPeers } from './h2i-peers.mjs';

const digest = value => createHash('sha256').update(value).digest();
const fail = (message, statusCode = 503) => Object.assign(new Error(message), { statusCode });
const marker = Symbol.for('qpjoy.launcher.nativeDeviceAccess');

export function installNativeDevicePolicy({ SdkGatewayController, runtime, domain,
  checkAccess = checkPublishedServiceAccess, assertAccess = assertPublishedServicesAccess,
  reconcile = reconcileH2iPeers, readApplied = readAppliedH2iPeers, pause = delay, now = Date.now, revocationTimeoutMs = 12_000 }) {
  const prototype = SdkGatewayController?.prototype, original = prototype?.nativeDeviceAccess;
  if (typeof original !== 'function' || prototype[marker] || !runtime?.secrets?.opsToken) throw new Error('Native device policy hook is unavailable');
  async function settlePeers(store) {
    const deadline = now() + revocationTimeoutMs;
    let stopped = false, timer;
    const pending = { status: 'pending' };
    const operation = (async () => { try {
      // A reconciliation already running before the transaction may see the old generation.
      await reconcile(store, runtime, { domain });
      do {
        if (stopped) return pending;
        const desired = await reconcile(store, runtime, { domain });
        if (stopped) return pending;
        const applied = await readApplied(runtime, desired);
        if (stopped) return pending;
        if (applied.ready) return { status: 'passed', checkedAt: applied.checkedAt };
        if (now() >= deadline) break;
        await pause(250);
      } while (true);
    } catch {}
    return pending;
    })();
    // A slow database/file operation must not lose an already committed password
    // by holding the HTTP response until its upstream timeout. Never replay rotation.
    try { return await Promise.race([operation, new Promise(resolve => { timer = setTimeout(() => { stopped = true; resolve(pending); }, revocationTimeoutMs); })]); }
    finally { stopped = true; clearTimeout(timer); }
  }
  prototype.nativeDeviceAccess = async function nativeDeviceAccess(body, opsToken) {
    // This fixed loopback endpoint never accepts an admin browser-session substitution.
    if (typeof opsToken !== 'string' || opsToken.length > 4096 || !timingSafeEqual(digest(opsToken), digest(runtime.secrets.opsToken)))
      throw fail('设备访问管理需要本机授权。', 401);
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some(key => !['action', 'deploymentId', 'deviceCode', 'password'].includes(key))
      || !['get', 'rotate', 'revoke', 'authenticate'].includes(body.action)
      || body.deploymentId !== runtime.profile.deploymentId || typeof body.deviceCode !== 'string' || !/^\d{9}$/.test(body.deviceCode)
      || (body.action === 'authenticate' ? typeof body.password !== 'string' || body.password.length > 128 : body.password !== undefined)) throw fail('设备访问请求无效。', 400);
    let capability;
    if (body.action === 'authenticate') {
      // Spend a persistent attempt before starting SSH/kernel verification. The
      // credential transaction keeps its own guess budget and generation lock.
      const attempts = await this.store.consumeAuthenticationRateLimits([{ bucketKey: 'native-device-preflight:' + runtime.profile.deploymentId,
        limit: 20, windowSeconds: 300 }]);
      if (attempts.length !== 1 || attempts[0]?.allowed !== true) throw fail('尝试过于频繁，请 5 分钟后重试。', 429);
    }
    if (['rotate', 'authenticate'].includes(body.action)) capability = await assertAccess(runtime);
    const result = await this.store.nativeDeviceAccess(body);
    if ('error' in result) throw fail(result.error === 'NATIVE_DEVICE_RATE_LIMITED' ? '尝试过于频繁，请 5 分钟后重试。' : '设备码或设备密码不正确，或设备连接已关闭。', result.error === 'NATIVE_DEVICE_RATE_LIMITED' ? 429 : 401);
    if ('issued' in result) {
      const { issued } = result, auth = await this.store.introspectToken({ token: issued.token, audience: 'mx-sdk' });
      if (!auth.active || auth.authProvider !== 'native-device') throw fail('设备授权已变化，请重新连接。', 401);
      return { accessScope: 'published-services', token: { access_token: issued.token, token_type: 'Bearer',
        issued_token_type: 'urn:ietf:params:oauth:token-type:jwt', expires_in: Math.max(0, Math.floor((Date.parse(issued.record.expiresAt) - now()) / 1000)),
        scope: 'auth.read', issuer: issued.record.issuer, audience: 'mx-sdk', subject: auth.subject, principal: auth.principal,
        auth_provider: 'native-device', expires_at: issued.record.expiresAt } };
    }
    capability ??= await checkAccess(runtime).catch(() => ({ ready: false, serviceAccess: null, code: 'SERVICE_ACCESS_UNCONFIRMED' }));
    return { ...result, ready: capability.ready, serviceAccess: capability.serviceAccess, capabilityCode: capability.code ?? null,
      peerRevocation: await settlePeers(this.store) };
  };
  preserveMethodMetadata(original, prototype.nativeDeviceAccess);
  Object.defineProperty(prototype, marker, { value: true });
  return { deviceAccess: 'published-services', passwordRotation: 'manual' };
}
