import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { serviceDirectory, readServiceJson } from './service-state.mjs';
import { serviceGeneration } from './service-rules.mjs';
import { applyDomesticServices, buildDomesticServicesRequest } from './domestic-services.mjs';

/** Fresh kernel evidence, bound to this runtime's confirmed service revision.
 * Never infer access isolation from a package version or a client route list. */
export async function checkPublishedServiceAccess(runtime, { remote = applyDomesticServices, read = readServiceJson, directory = serviceDirectory, now = Date.now } = {}) {
  const checkedAt = () => new Date(now()).toISOString();
  const blocked = code => ({ ready: false, serviceAccess: null, rendererVersion: null, checkedAt: checkedAt(), code });
  try {
    const file = join(await directory(runtime), 'services.json');
    const state = await read(file, { optional: true });
    if (!state || state.deploymentId !== runtime.profile.deploymentId || !Number.isSafeInteger(state.domesticRevision) || !Array.isArray(state.appliedServices)) return blocked('SERVICE_ACCESS_STATE_UNAVAILABLE');
    if (state.tasks?.some(task => ['queued', 'running'].includes(task.status))) return blocked('SERVICE_ACCESS_CHANGE_PENDING');
    const generation = serviceGeneration(state.appliedServices);
    const snapshot = await remote(runtime, buildDomesticServicesRequest(runtime.profile, { kind: 'services.status', requestId: randomUUID() }), { signal: AbortSignal.timeout(10000) });
    if (snapshot?.status !== 'status' || snapshot.capability !== 'services-v1' || snapshot.serviceAccess !== 'published-services' || snapshot.rendererVersion !== 3
      || snapshot.revision !== state.domesticRevision || (snapshot.revision === 0 ? snapshot.generation !== null : snapshot.generation !== generation)
      || snapshot.task?.status === 'pending') return blocked('SERVICE_ACCESS_UPGRADE_REQUIRED');
    const after = await read(file, { optional: true });
    if (JSON.stringify(after) !== JSON.stringify(state)) return blocked('SERVICE_ACCESS_STATE_CHANGED');
    return { ready: true, serviceAccess: 'published-services', rendererVersion: 3, revision: snapshot.revision, generation: snapshot.generation, checkedAt: checkedAt(), code: null };
  } catch { return blocked('SERVICE_ACCESS_UNCONFIRMED'); }
}

export async function assertPublishedServicesAccess(runtime, dependencies) {
  const evidence = await checkPublishedServiceAccess(runtime, dependencies);
  if (!evidence.ready) throw Object.assign(new Error('设备连接需要已核验的发布端口隔离，请先更新公网服务组件并确认服务配置已应用。'), { code: evidence.code, status: 503, statusCode: 503 });
  return evidence;
}
