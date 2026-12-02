import { nativeAdminRequest, NativeAdminError } from './admin-request.mjs';

export function nativeAdminAccount(runtime) {
  const { adminUserId, adminAccount } = runtime?.secrets || {};
  if (typeof adminUserId !== 'string' || !/^[A-Za-z0-9_-]{3,128}$/.test(adminUserId) || adminUserId.startsWith('usr_demo_')
      || typeof adminAccount !== 'string' || !adminAccount.trim()) throw new NativeAdminError(409, 'ADMIN_IDENTITY_INVALID', '无法确认本机管理员账号。');
  return { userId: adminUserId, account: adminAccount };
}

/** Explicit local disclosure only; callers must first verify the owned protected runtime. */
export function nativeAdminToken(runtime) {
  const token = runtime?.secrets?.opsToken, port = runtime?.profile?.internal?.ports?.api;
  if (typeof token !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(token)
      || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new NativeAdminError(409, 'ADMIN_TOKEN_INVALID', '无法确认本机管理令牌与 API 地址。');
  }
  return { token, apiBaseUrl: `http://127.0.0.1:${port}` };
}

/** Local authorized maintenance only; never register this operation on public HTTP. */
export async function resetNativeAdminPassword(runtime, input, { signal, request = nativeAdminRequest } = {}) {
  const admin = nativeAdminAccount(runtime);
  if (!input || Object.keys(input).some(key => !['password', 'requestId'].includes(key))
      || typeof input.password !== 'string' || input.password.length < 8 || input.password.length > 128
      || input.password !== input.password.trim() || !/^[A-Za-z0-9-]{8,80}$/.test(input.requestId || '')) {
    throw new NativeAdminError(422, 'ADMIN_PASSWORD_INVALID', '请设置 8–128 位新密码，首尾不要留空格。');
  }
  if (typeof runtime.secrets.opsToken !== 'string' || !runtime.secrets.opsToken) throw new NativeAdminError(409, 'ADMIN_IDENTITY_INVALID', '无法确认本机管理授权。');
  let result;
  const body = { password: input.password, requestId: input.requestId, requestedBy: 'qp-tunnel-local-recovery' };
  try {
    result = await request(runtime, `/internal/v1/user-center/users/${encodeURIComponent(admin.userId)}/password`, {
      method: 'POST', headers: { 'X-MX-Ops-Token': runtime.secrets.opsToken }, body, signal, timeoutMs: 10000 });
  } catch {
    throw new NativeAdminError(503, 'ADMIN_PASSWORD_RESET_UNCONFIRMED', '密码重置结果未确认，请使用新密码尝试登录后再决定是否重试。');
  } finally { body.password = ''; }
  const changed = result?.value?.password;
  if (![200, 201].includes(result?.status) || changed?.user?.userId !== admin.userId || changed.user.account !== admin.account
      || typeof changed.updatedAt !== 'string' || !Number.isFinite(Date.parse(changed.updatedAt))
      || changed.user.webSessionsInvalidBefore !== changed.updatedAt || !Number.isInteger(changed.tokensRevoked) || changed.tokensRevoked < 0) {
    throw new NativeAdminError(503, 'ADMIN_PASSWORD_RESET_UNCONFIRMED', '密码重置结果未确认，请使用新密码尝试登录后再决定是否重试。');
  }
  return { status: 'completed', account: admin.account, updatedAt: changed.updatedAt, sessionsRevoked: true, tokensRevoked: changed.tokensRevoked };
}
