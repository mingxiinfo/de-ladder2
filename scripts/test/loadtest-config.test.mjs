import test from 'node:test';
import assert from 'node:assert/strict';
import { loadtestSettings } from '../loadtest/config.js';
test('load test requires explicit bounded target, rate and duration without embedded credentials', () => {
  const valid = { TARGET: 'http://127.0.0.1:18080/healthz', RATE: '1', DURATION: '10s' };
  assert.equal(loadtestSettings(valid).seconds, 10);
  for (const key of Object.keys(valid)) { const input = { ...valid }; delete input[key]; assert.throws(() => loadtestSettings(input)); }
  for (const override of [{ RATE: '0' }, { RATE: '10001' }, { RATE: '2x' }, { DURATION: '1h' }, { DURATION: '10m1s' }, { TARGET: 'https://user:password@example.test/' }, { TARGET: 'https://example.test/?token=secret' }, { HOST: 'example.test\r\nx-header: value' }]) assert.throws(() => loadtestSettings({ ...valid, ...override }));
});
