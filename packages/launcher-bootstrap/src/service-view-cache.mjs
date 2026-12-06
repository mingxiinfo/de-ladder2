import { lstat, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createPlan } from './plan.mjs';
import { readServiceJson, writeServiceJson, validateServicesState } from '../../launcher-runtime/src/service-state.mjs';
import { validateServiceRules, serviceReservedPorts } from '../../launcher-runtime/src/service-rules.mjs';

const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const revision = value => Number.isSafeInteger(value) && value >= 0;
const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const cacheFailure = () => Object.assign(new Error('本机服务列表快照无法读取或保存。'), { code: 'SERVICES_VIEW_CACHE_UNAVAILABLE' });

function binding(saved, reference) {
  if (!saved?.profile || reference?.schemaVersion !== 1 || reference.deploymentId !== saved.profile.deploymentId
      || typeof reference.configFile !== 'string' || !samePath(resolve(reference.configFile), join(resolve(saved.profile.internal.dataDir), 'runtime.json'))) return null;
  const profileDigest = createPlan(saved.profile).profileDigest;
  return reference.profileDigest === profileDigest ? { deploymentId: saved.profile.deploymentId, profileDigest } : null;
}

function selected(profile, value) {
  if (!revision(value?.revision) || !revision(value.appliedRevision) || value.appliedRevision > value.revision) throw cacheFailure();
  return { revision: value.revision, appliedRevision: value.appliedRevision,
    services: validateServiceRules(profile, value.services), appliedServices: validateServiceRules(profile, value.appliedServices) };
}

function ports(profile) {
  return profile ? { internalAddress: profile.network.internalAddress, internalHost: `launcher.${profile.access.dns.zone}`,
    publicHost: new URL(profile.access.publicBaseUrl).hostname, reserved: serviceReservedPorts(profile) } : {};
}

/** A display-only history. It never supplies credentials, expected write revisions, or online evidence. */
export class ServiceViewCache {
  #writes = Promise.resolve();
  constructor(state, { read = readServiceJson, write = writeServiceJson, now = Date.now } = {}) {
    this.state = state; this.read = read; this.write = write; this.now = now;
    this.file = join(resolve(state.directory), 'services-view.json');
  }
  async #directory() {
    const directory = resolve(this.state.directory), info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || !samePath(await realpath(directory), directory)) throw cacheFailure();
  }
  async #record(saved, reference, value, checkedAt) {
    const scope = binding(saved, reference);
    if (!scope) throw cacheFailure();
    const result = { schemaVersion: 1, ...scope, checkedAt, ...selected(saved.profile, value) };
    const operation = this.#writes.then(async () => {
      await this.#directory();
      const current = binding(await this.state.profile(), await this.state.runtimeReference());
      if (!current || current.profileDigest !== scope.profileDigest) throw cacheFailure();
      const previous = await this.read(this.file, { optional: true });
      if (previous?.profileDigest === scope.profileDigest && revision(previous.revision) && previous.revision > result.revision) return;
      await this.write(this.file, result);
    });
    this.#writes = operation.catch(() => {});
    await operation;
  }
  async live(saved, reference, snapshot) {
    const checkedAt = new Date(this.now()).toISOString();
    let warning = false;
    try { await this.#record(saved, reference, snapshot, checkedAt); } catch { warning = true; }
    return { ...snapshot, capabilities: { ...snapshot.capabilities, readOnly: false },
      readState: { source: 'live', readOnly: false, checkedAt, code: warning ? 'SERVICES_VIEW_CACHE_UNAVAILABLE' : null,
        message: warning ? '已读取实时服务配置，但本机历史快照未能保存；下次启动可能需要重新授权读取。' : '已读取当前服务配置。' } };
  }
  async fallback(error) {
    const saved = await this.state.profile(), reference = await this.state.runtimeReference(), scope = binding(saved, reference);
    let value = null, checkedAt = null, source = 'unavailable', invalid = false;
    if (scope) {
      try {
        await this.#directory();
        const record = await this.read(this.file, { optional: true });
        if (record?.schemaVersion === 1 && record.deploymentId === scope.deploymentId && record.profileDigest === scope.profileDigest) {
          if (!validTime(record.checkedAt) || Date.parse(record.checkedAt) > this.now() + 1000) throw cacheFailure();
          value = selected(saved.profile, record); checkedAt = record.checkedAt; source = 'cache';
        }
      } catch { invalid = true; }
      // Old installations may not have a display cache yet. Read only the exact
      // existing public rules file when OS permissions already permit it.
      if (!value) try {
        const root = resolve(saved.profile.internal.dataDir), directory = join(root, 'services');
        for (const path of [root, directory]) {
          const info = await lstat(path);
          if (!info.isDirectory() || info.isSymbolicLink() || !samePath(await realpath(path), path)) throw cacheFailure();
        }
        const owner = await this.read(join(root, 'runtime-owner.json'));
        if (owner?.schemaVersion !== 1 || owner.deploymentId !== scope.deploymentId) throw cacheFailure();
        const record = validateServicesState({ profile: saved.profile }, await this.read(join(directory, 'services.json')));
        value = selected(saved.profile, record); checkedAt = new Date(this.now()).toISOString(); source = 'local-record';
        try { await this.#record(saved, reference, value, checkedAt); } catch { /* Still show the readable record without claiming it was cached. */ }
      } catch { /* Missing or protected records never mean no services were configured. */ }
    }
    const authorization = ['EACCES', 'EPERM'].includes(error?.code);
    return { ...(value ?? { revision: 0, appliedRevision: 0, services: [], appliedServices: [] }),
      ports: ports(saved.profile), task: null, gateway: { phase: 'unknown', listeners: [] },
      capabilities: { protocols: ['http', 'tcp', 'udp'], limit: 32, readOnly: true },
      readState: { source, readOnly: true, checkedAt, code: !scope ? 'SERVICES_VIEW_DEPLOYMENT_UNCONFIRMED'
        : authorization ? 'SERVICES_VIEW_AUTHORIZATION_REQUIRED' : invalid ? 'SERVICES_VIEW_CACHE_UNAVAILABLE' : 'SERVICES_VIEW_UNCONFIRMED',
        message: value ? '显示本机保存的服务配置，当前运行状态待核对。授权读取后可核对并管理服务。'
          : !scope ? '当前部署记录尚未确认，无法列出已有服务。请先核对本机安装与配置。'
            : '尚无可读的服务记录，不能据此判断是否已配置服务。请授权读取一次，之后会记住此部署的服务列表。' } };
  }
}
