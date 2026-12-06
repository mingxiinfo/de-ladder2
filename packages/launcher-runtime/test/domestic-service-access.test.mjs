import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { validateProfile } from '../../launcher-bootstrap/src/profile.mjs';
import { checkPublishedServiceAccess, assertPublishedServicesAccess } from '../src/domestic-service-access.mjs';
import { serviceGeneration } from '../src/service-rules.mjs';
const profile = validateProfile(JSON.parse(await readFile(new URL('../../launcher-bootstrap/examples/windows-internal.example.json', import.meta.url)))).profile;
const state = { deploymentId: profile.deploymentId, revision: 20, appliedRevision: 20, domesticRevision: 17, appliedServices: [], tasks: [{ status: 'completed' }] };
const receipt = { status: 'status', capability: 'services-v1', serviceAccess: 'published-services', rendererVersion: 3, revision: 17, generation: serviceGeneration([]) };
const runtime = { profile };
function dependencies(changes = {}) { return { directory: async () => '/owned-services', read: async () => structuredClone(state), remote: async (_runtime, request) => { assert.equal(request.kind, 'services.status'); return structuredClone(receipt); }, now: () => 0, ...changes }; }
test('service access capability uses fresh remote status and independent Domestic revision', async () => {
  const result = await checkPublishedServiceAccess(runtime, dependencies());
  assert.equal(result.ready, true); assert.equal(result.revision, 17); assert.equal(result.checkedAt, '1970-01-01T00:00:00.000Z');
  let calls = 0; const deps = dependencies({ remote: async () => { calls++; return receipt; } });
  await assertPublishedServicesAccess(runtime, deps); await assertPublishedServicesAccess(runtime, deps); assert.equal(calls, 2);
});
test('old controllers, mismatched generations, pending work and transport failures cannot authorize device connections', async () => {
  for (const patch of [{ serviceAccess: undefined }, { rendererVersion: 2 }, { revision: 20 }, { generation: 'a'.repeat(64) }, { status: 'unknown' }, { task: { status: 'pending' } }]) {
    const deps = dependencies({ remote: async () => ({ ...receipt, ...patch }) });
    assert.equal((await checkPublishedServiceAccess(runtime, deps)).ready, false);
    await assert.rejects(assertPublishedServicesAccess(runtime, deps), { statusCode: 503 });
  }
  assert.equal((await checkPublishedServiceAccess(runtime, dependencies({ read: async () => ({ ...state, tasks: [{ status: 'running' }] }) }))).code, 'SERVICE_ACCESS_CHANGE_PENDING');
  assert.equal((await checkPublishedServiceAccess(runtime, dependencies({ remote: async () => { throw new Error('secret response'); } }))).code, 'SERVICE_ACCESS_UNCONFIRMED');
  let reads = 0;
  assert.equal((await checkPublishedServiceAccess(runtime, dependencies({ read: async () => ++reads === 1 ? state : { ...state, revision: 21 } }))).code, 'SERVICE_ACCESS_STATE_CHANGED');
});
