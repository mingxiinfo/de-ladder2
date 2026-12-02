// 从 prod 80c3a6b 迁入。手动 k6 入口，目标/负载/持续时间必须显式给出；不由常规检查执行。
// 固定到达速率：不管响应快慢，每秒都发 RATE 个请求。后端跟不上时请求会被丢弃（dropped_iterations），算作没扛住。
import http from 'k6/http';
import { check } from 'k6';
import { loadtestSettings } from './config.js';

const settings = loadtestSettings(__ENV);
const { target: TARGET, host: HOST, rate: RATE, duration: DURATION, p95: P95, p99: P99, requestId: RID } = settings;
// 允许丢掉 1% 的请求（达到目标速率的 99% 算扛住）
const DROP_LIMIT = Math.ceil(RATE * settings.seconds * 0.01);

export const options = {
  discardResponseBodies: true,
  summaryTrendStats: ['avg', 'min', 'med', 'p(95)', 'p(99)', 'max'],
  scenarios: {
    steady: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: Math.max(50, Math.ceil(RATE / 5)),
      maxVUs: Math.max(200, RATE * 2),
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.001'],            // 错误率低于 0.1%
    http_req_duration: [`p(95)<${P95}`, `p(99)<${P99}`],
    dropped_iterations: [`count<${DROP_LIMIT}`],
  },
};

const params = { headers: { 'X-Request-Id': RID }, timeout: '10s', redirects: 0 };
if (HOST) params.headers.Host = HOST;

export default function () {
  const res = http.get(TARGET, params);
  check(res, { 'status 200': (r) => r.status === 200 });
}

// 只输出一行机器可读的结果，保留原摘要格式。是否通过以 k6 的退出码为准。
export function handleSummary(data) {
  const m = data.metrics;
  const v = (name) => (m[name] ? m[name].values : {});
  const d = v('http_req_duration');
  const out = {
    target: TARGET, host: HOST, rate: RATE, duration: DURATION, p95_limit: Number(P95), p99_limit: Number(P99),
    reqs: v('http_reqs').count || 0,
    achieved: v('http_reqs').rate || 0,
    p50: d.med, p95: d['p(95)'], p99: d['p(99)'], max: d.max,
    failed: v('http_req_failed').rate === undefined ? null : v('http_req_failed').rate,
    dropped: v('dropped_iterations').count || 0,
  };
  return { stdout: 'LADDER2_SUMMARY ' + JSON.stringify(out) + '\n' };
}
