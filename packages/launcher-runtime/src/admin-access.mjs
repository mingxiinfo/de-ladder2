import { timingSafeEqual } from 'node:crypto';
import { nativeAdminRequest, NativeAdminError } from './admin-request.mjs';

const same = (a, b) => typeof a === 'string' && typeof b === 'string'
  && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const denied = (status, code, message) => new NativeAdminError(status, code, message);

/** Reuses v1 BFF's live account, role, password and browser-session revocation checks. */
export async function authorizeNativeAdmin(req, runtime, { signal, request = nativeAdminRequest } = {}) {
  const origin = new URL(runtime.profile.access.publicBaseUrl), method = req.method || 'GET';
  const headers = req.headers || {};
  if (headers.host !== origin.host || (headers.origin && headers.origin !== origin.origin)
      || headers['sec-fetch-site'] === 'cross-site' || headers['x-mx-ops-token'] || headers.authorization) {
    throw denied(403, 'ADMIN_ORIGIN_REJECTED', '请从配置的管理入口访问。');
  }
  if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw denied(405, 'ADMIN_METHOD_REJECTED', '不支持此操作。');
  if (!['GET', 'HEAD'].includes(method) && headers.origin !== origin.origin) throw denied(403, 'ADMIN_ORIGIN_REJECTED', '请刷新管理页面后重试。');
  const result = await request(runtime, '/auth/admin/session', { signal,
    headers: { ...(typeof headers.cookie === 'string' ? { Cookie: headers.cookie } : {}) } });
  const session = result.value;
  if (result.status !== 200 || session?.enabled !== true) throw denied(503, 'ADMIN_UNAVAILABLE', '登录服务暂不可用，请稍后重试。');
  if (session.authenticated !== true || session.bindingRequired || session.authMethod === 'ops-token'
      || typeof session.user?.userId !== 'string' || !session.user.userId || session.user.userId.startsWith('usr_demo_')) {
    throw denied(401, 'ADMIN_SESSION_REQUIRED', '请先登录管理账号。');
  }
  if (session.canManage !== true) throw denied(403, 'ADMIN_FORBIDDEN', '此账号没有管理权限。');
  if (!same(headers['x-mx-admin-csrf'], session.csrf)) throw denied(403, 'ADMIN_CSRF_REJECTED', '会话验证失败，请刷新管理页面。');
  if (!['GET', 'HEAD'].includes(method) && session.needsReauthentication !== false) {
    throw denied(401, 'ADMIN_REAUTH_REQUIRED', '请重新登录验证身份后再修改设置。');
  }
  return { userId: session.user.userId, account: session.user.account, displayName: session.user.displayName };
}
