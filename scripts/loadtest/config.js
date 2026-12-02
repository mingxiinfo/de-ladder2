/** Pure configuration shared with the k6 entry; no target or load is implicit. */
export function loadtestSettings(env) {
  // k6 does not provide Node's URL API; keep this module runtime independent.
  const target = /^(https?):\/\/([a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\])(?::([1-9]\d{0,4}))?(\/[^\s\\?#]*)?$/.exec(env.TARGET ?? '');
  if (!target || (target[3] && Number(target[3]) > 65535) || /[\x00-\x20\x7f]/.test(env.TARGET)) throw new Error('必须显式设置 TARGET 完整 HTTP/HTTPS 地址，不接受凭据、查询或片段。');
  if (!/^[1-9]\d{0,4}$/.test(env.RATE ?? '') || Number(env.RATE) > 10000) throw new Error('必须显式设置 RATE，范围 1–10000。');
  const match = /^(\d+)(s|m)$/.exec(env.DURATION ?? '');
  const seconds = match ? Number(match[1]) * (match[2] === 'm' ? 60 : 1) : 0;
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 600) throw new Error('必须显式设置 DURATION，范围 1s–10m。');
  const host = env.HOST || '', requestId = env.RID || 'qp-loadtest';
  if (host && !/^(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\])(?::[1-9]\d{0,4})?$/.test(host)) throw new Error('HOST 必须是单个主机名或地址。');
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(requestId)) throw new Error('RID 格式无效。');
  const thresholds = ['P95', 'P99'].map((key, i) => Number(env[key] ?? [50, 100][i]));
  if (thresholds.some(value => !Number.isFinite(value) || value <= 0) || thresholds[1] < thresholds[0]) throw new Error('P95/P99 必须是有效毫秒阈值。');
  return { target: env.TARGET + (target[4] ? '' : '/'), host, rate: Number(env.RATE), duration: `${seconds}s`, seconds, p95: thresholds[0], p99: thresholds[1], requestId };
}
