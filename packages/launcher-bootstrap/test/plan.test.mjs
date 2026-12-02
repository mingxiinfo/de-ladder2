import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPlan } from '../src/plan.mjs';

const example = JSON.parse(readFileSync(new URL('../examples/windows-internal.example.json', import.meta.url), 'utf8'));

test('plan generation is deterministic and does not mutate its input', () => {
  const input = structuredClone(example);
  const before = structuredClone(input);
  const first = createPlan(input);
  assert.deepEqual(createPlan(input), first);
  assert.deepEqual(input, before);
  assert.match(first.profileDigest, /^[0-9a-f]{64}$/);
  assert.equal(first.planId, `plan-${first.profileDigest}`);
  assert.equal(first.deploymentId, input.deploymentId);
  assert.equal(first.schemaVersion, 1);
});

test('property insertion order and equivalent normalized values do not change the digest', () => {
  function reverse(value) {
    if (Array.isArray(value)) return value.map(reverse);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reverse(item)]));
    return value;
  }
  const changed = reverse(example);
  changed.internal.dataDir = changed.internal.dataDir.replaceAll('\\', '/') + '/';
  changed.access.publicBaseUrl += '/';
  changed.access.issuer += '/';
  assert.equal(createPlan(changed).profileDigest, createPlan(example).profileDigest);
  const withLans = structuredClone(example);
  withLans.network.lanCidrs = ['192.168.2.0/24', '192.168.1.0/24'];
  const digest = createPlan(withLans).profileDigest;
  withLans.network.lanCidrs.reverse();
  assert.equal(createPlan(withLans).profileDigest, digest);
});

test('a changed deployment target yields a different plan, without connecting to it', () => {
  const input = structuredClone(example);
  input.domestic.ssh.host = '192.0.2.44';
  assert.notEqual(createPlan(input).profileDigest, createPlan(example).profileDigest);
});

test('plans distinguish checks from separately guarded runtime actions and never claim completion', () => {
  const plan = createPlan(example);
  assert.equal(plan.readyToInstall, false);
  assert.deepEqual(plan.steps.filter(step => step.status === 'available').map(step => step.id), [
    'profile.validate', 'internal.preflight', 'domestic.ssh-preflight'
  ]);
  const installs = plan.steps.filter(step => step.status !== 'available');
  assert.ok(installs.length > 8);
  assert.ok(installs.every(step => step.status === 'blocked' && step.reason === 'requires-runtime-action'));
  assert.ok(plan.steps.every(step => !['passed', 'done', 'succeeded', 'installed'].includes(step.status)));
  for (const required of ['internal.database-init', 'domestic.install', 'network.site-link', 'dns.apply', 'identity.initialize', 'network.h2i-relay', 'verify.end-to-end', 'bootstrap.handoff']) assert.ok(installs.some(step => step.id === required));
});

test('step dependencies form an ordered acyclic graph with explicit execution targets', () => {
  const seen = new Set();
  for (const step of createPlan(example).steps) {
    assert.equal(seen.has(step.id), false);
    assert.ok(['local', 'internal', 'domestic', 'both'].includes(step.target));
    assert.ok(step.dependsOn.every(id => seen.has(id)), step.id);
    seen.add(step.id);
  }
});

test('invalid or secret-bearing input cannot become an install plan', () => {
  const input = structuredClone(example);
  input.domestic.ssh.password = 'not-for-errors';
  assert.throws(() => createPlan(input), error => {
    assert.equal(error.code, 'INVALID_PROFILE');
    assert.ok(error.errors.some(item => item.path === 'domestic.ssh.password'));
    assert.equal(JSON.stringify(error).includes('not-for-errors'), false);
    return true;
  });
});
