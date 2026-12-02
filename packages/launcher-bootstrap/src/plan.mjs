import { createHash } from 'node:crypto';
import { validateProfile } from './profile.mjs';

/** Generate a deterministic plan only. This does not execute checks or installation. */
export function createPlan(input) {
  const result = validateProfile(input);
  if (!result.valid) {
    const error = new Error('部署 profile 无效，无法生成计划。');
    error.code = 'INVALID_PROFILE';
    error.errors = result.errors;
    throw error;
  }
  const profile = result.profile;
  const profileDigest = createHash('sha256').update(canonicalJson(profile)).digest('hex');
  const available = (id, title, target, dependsOn) => ({ id, title, target, dependsOn, status: 'available' });
  // This pure graph is not an executor. Packaged runtime actions have their own
  // capability checks and durable tasks; a profile alone cannot authorize them.
  const blocked = (id, title, target, dependsOn) => ({ id, title, target, dependsOn, status: 'blocked', reason: 'requires-runtime-action' });
  return {
    schemaVersion: 1,
    planId: `plan-${profileDigest}`,
    profileDigest,
    deploymentId: profile.deploymentId,
    steps: [
      available('profile.validate', '校验部署配置', 'local', []),
      available('internal.preflight', '检查本机 Internal 环境（未执行）', 'internal', ['profile.validate']),
      available('domestic.ssh-preflight', '检查 Domestic SSH（未执行）', 'domestic', ['profile.validate', 'internal.preflight']),
      blocked('artifact.prepare', '获取并校验运行时和部署制品', 'internal', ['internal.preflight', 'domestic.ssh-preflight']),
      blocked('internal.runtime-install', '安装本机运行时、系统服务和受限执行器', 'internal', ['artifact.prepare']),
      blocked('internal.database-init', '初始化 PostgreSQL 与持久状态', 'internal', ['internal.runtime-install']),
      blocked('internal.core-install', '安装 API、Identity 和本机管理入口', 'internal', ['internal.database-init']),
      blocked('domestic.install', '推送并安装 Domestic Nginx 与 WireGuard', 'domestic', ['artifact.prepare']),
      blocked('network.site-link', '建立站点隧道并验证回程', 'both', ['internal.core-install', 'domestic.install']),
      blocked('dns.apply', '应用 DNS authority 与内网入口', 'internal', ['network.site-link']),
      blocked('identity.initialize', '初始化身份、管理员与可信 HTTPS 入口', 'both', ['internal.core-install', 'network.site-link']),
      blocked('network.h2i-relay', '配置 H2I 用户 relay、授权与回程', 'both', ['dns.apply', 'identity.initialize']),
      blocked('client.profile-export', '导出受信任客户端连接资料和 DNS 策略', 'internal', ['network.h2i-relay']),
      blocked('verify.end-to-end', '验证外部登录、本机应用与 LAN 访问', 'both', ['client.profile-export']),
      blocked('bootstrap.handoff', '交接引导任务记录并确认常驻运行', 'internal', ['verify.end-to-end'])
    ],
    readyToInstall: false
  };
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
