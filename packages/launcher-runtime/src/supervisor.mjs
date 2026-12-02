import { spawn } from 'node:child_process';
import { open, readFile, access, unlink, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { request as httpsRequest } from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';
import { json, atomicJson } from './io.mjs';
import { runtimeEnvironment, verifyCore } from './config.mjs';
import { startDatabase } from './database.mjs';
import { startNetworkRuntime } from './network-runtime.mjs';
import { acquireStateLock } from '../../launcher-bootstrap/src/state.mjs';

const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
class LifecycleError extends Error {
  constructor(code) { super('运行时未能完成启动或停止，请查看本机运行状态。'); this.code = code; }
}
async function bounded(operation, milliseconds, code) {
  let timer;
  try { return await Promise.race([operation, new Promise((_, reject) => { timer = setTimeout(() => reject(new LifecycleError(code)), milliseconds); })]); }
  finally { clearTimeout(timer); }
}
const hasExited = child => child.exitCode !== null || child.signalCode !== null;

/** Both normal exit and spawn failure must settle; SIGTERM alone is not a stop guarantee. */
export async function terminateChild(child, { graceMs = 3000, killMs = 2000 } = {}) {
  if (hasExited(child)) return;
  let onExit, onError;
  const exited = new Promise(resolveExit => {
    onExit = () => resolveExit();
    onError = () => { if (!child.pid) resolveExit(); };
    child.once('exit', onExit); child.once('close', onExit); child.on('error', onError);
  });
  try {
    try { child.kill('SIGTERM'); } catch { /* Still attempt a forced stop. */ }
    try { await bounded(exited, graceMs, 'CHILD_GRACE_TIMEOUT'); return; } catch { /* Escalate only this owned process. */ }
    try { child.kill('SIGKILL'); } catch { /* The bounded wait below determines the result. */ }
    await bounded(exited, killMs, 'CHILD_STOP_TIMEOUT');
  } finally {
    child.removeListener('exit', onExit); child.removeListener('close', onExit); child.removeListener('error', onError);
  }
}

export async function ownedRuntimeConfig(configFile, io = { json, realpath }) {
  const filename = resolve(configFile); const config = await io.json(filename);
  const dataDir = config?.profile?.internal?.dataDir;
  if (config?.schemaVersion !== 1 || typeof dataDir !== 'string' || !samePath(dataDir, resolve(dataDir))
    || !samePath(filename, join(dataDir, 'runtime.json'))
    || !samePath(await io.realpath(dataDir), resolve(dataDir))
    || !samePath(await io.realpath(filename), filename)) throw new LifecycleError('RUNTIME_CONFIG_INVALID');
  const marker = join(dataDir, 'runtime-owner.json');
  if (!samePath(await io.realpath(marker), marker)) throw new LifecycleError('RUNTIME_OWNER_INVALID');
  const owner = await io.json(marker);
  if (owner?.schemaVersion !== 1 || owner.deploymentId !== config.profile.deploymentId) throw new LifecycleError('RUNTIME_OWNER_INVALID');
  return config;
}

export async function identityHealth(config) {
  const origin = new URL(config.profile.access.publicBaseUrl); const ca = await readFile(config.pki.caFile);
  return new Promise((resolveHealth, reject) => {
    const req = httpsRequest({ host: '127.0.0.1', port: config.profile.internal.ports.identity, path: '/healthz', headers: { Host: origin.host }, ca, timeout: 3000 }, res => { res.resume(); resolveHealth(res.statusCode === 200); });
    req.on('timeout', () => req.destroy(new Error('timeout'))); req.on('error', reject); req.end();
  });
}
async function coreHealth(config) {
  const { profile } = config;
  const response = await fetch(`http://127.0.0.1:${profile.internal.ports.api}/readyz`, { signal: AbortSignal.timeout(2000) });
  if (!response.ok) return false;
  const state = await response.json();
  return state.storeDriver === 'postgres' && state.environment === `native-${profile.deploymentId}` && state.siteId === profile.internal.id;
}

/** Dependencies may be supplied by isolated lifecycle tests; production uses owned local resources. */
export async function startRuntime(configFile, { signal, dependencies = {}, timeouts = {} } = {}) {
  const io = { json, atomicJson, open, readFile, access, unlink, realpath, spawn, verifyCore, startDatabase, startNetworkRuntime, acquireStateLock, coreHealth, identityHealth, ...dependencies };
  const limits = { graceMs: 3000, killMs: 2000, logMs: 1000, databaseMs: 20_000, acquisitionMs: 5000, ...timeouts };
  if (signal?.aborted) throw new LifecycleError('START_CANCELLED');
  configFile = resolve(configFile); const config = await ownedRuntimeConfig(configFile, io); const { profile, secrets } = config;
  const dataDir = profile.internal.dataDir, statusFile = join(dataDir, 'runtime-status.json'), stopFile = join(dataDir, 'runtime.stop');
  const unlock = await io.acquireStateLock(join(dataDir, 'supervisor-lock'));
  const controller = new AbortController(); const children = [];
  let database, networkRuntime, acquisition, closing, cancelRequested = false, shuttingDown = false, stopPoll, stopRequestId, failureReason;
  let resolveClosed, rejectClosed;
  const closed = new Promise((resolveEnd, rejectEnd) => { resolveClosed = resolveEnd; rejectClosed = rejectEnd; });
  closed.catch(() => {}); // Embedders may choose to await stop() instead of the lifecycle promise.
  let statusWrites = Promise.resolve();
  function writeStatus(status) {
    const operation = statusWrites.then(() => io.atomicJson(statusFile, status));
    statusWrites = operation.catch(() => {}); return operation;
  }
  function assertActive() { if (cancelRequested || signal?.aborted) throw new LifecycleError('START_CANCELLED'); }
  const requestStop = () => { cancelRequested = true; controller.abort(); void stop().catch(() => {}); };
  async function inspectStopFile() {
    try {
      await io.access(stopFile);
      try { const request = await io.json(stopFile); if (typeof request?.requestId === 'string' && /^[a-zA-Z0-9-]{8,80}$/.test(request.requestId)) stopRequestId = request.requestId; } catch { /* Accept the legacy plain stop marker as well. */ }
      requestStop();
    } catch (error) { if (error.code !== 'ENOENT') { failureReason = 'STOP_REQUEST_UNREADABLE'; requestStop(); } }
  }
  async function stop() {
    if (!closing) {
      closing = (async () => {
      cancelRequested = true; shuttingDown = true; controller.abort(); clearInterval(stopPoll); signal?.removeEventListener('abort', requestStop);
      const reasons = [];
      if (acquisition) try { await bounded(acquisition, limits.acquisitionMs, 'STARTUP_CANCEL_TIMEOUT'); }
      catch (error) { if (error.code === 'STARTUP_CANCEL_TIMEOUT') reasons.push('STARTUP_CANCEL_TIMEOUT'); }
      if (networkRuntime) try { await bounded(networkRuntime.stop(), 12000, 'NETWORK_STOP_TIMEOUT'); } catch { reasons.push('NETWORK_STOP_FAILED'); }
      await Promise.all(children.map(async item => {
        try { if (!item.spawnFailed) await terminateChild(item.child, limits); } catch { reasons.push(`${item.name.toUpperCase()}_STOP_FAILED`); }
        try { await bounded(item.log.close(), limits.logMs, 'LOG_CLOSE_TIMEOUT'); } catch { reasons.push(`${item.name.toUpperCase()}_LOG_CLOSE_FAILED`); }
      }));
      if (database) try { await bounded(database.stop(), limits.databaseMs, 'DATABASE_STOP_TIMEOUT'); } catch { reasons.push('DATABASE_STOP_FAILED'); }
      if (failureReason) reasons.push(failureReason);
      const status = { state: reasons.length ? 'failed' : 'stopped', reasons, ...(stopRequestId ? { stopRequestId } : {}), at: new Date().toISOString() };
      try { await writeStatus(status); }
      finally { await unlock(); }
      if (reasons.length) throw new LifecycleError('RUNTIME_STOP_FAILED');
      return status;
      })();
      closing.then(resolveClosed, rejectClosed);
    }
    return closing;
  }
  async function child(name) {
    assertActive(); const log = await io.open(join(dataDir, `${name}.log`), 'a', 0o600);
    if (cancelRequested) { await log.close(); assertActive(); }
    const entry = fileURLToPath(new URL(`./${name}-entry.mjs`, import.meta.url));
    let processHandle;
    const executable = name === 'gateway' && process.platform === 'win32' && config.serviceCode
      ? join(config.serviceCode.installRoot,'runtime','qp-gateway.exe') : process.execPath;
    try { processHandle = io.spawn(executable, [entry], { cwd: dataDir, env: runtimeEnvironment(config, configFile), shell: false, windowsHide: true, stdio: ['ignore', log.fd, log.fd] }); }
    catch { await log.close(); throw new LifecycleError('CHILD_SPAWN_FAILED'); }
    const item = { name, child: processHandle, log, spawnFailed: false }; children.push(item);
    processHandle.once('error', () => { item.spawnFailed = !processHandle.pid; if (!shuttingDown) { failureReason = `${name.toUpperCase()}_PROCESS_FAILED`; requestStop(); } });
    processHandle.once('exit', () => { if (!shuttingDown) { failureReason = `${name.toUpperCase()}_PROCESS_EXITED`; requestStop(); } });
    return processHandle;
  }
  async function wait(check, processHandle) {
    for (let attempt = 0; attempt < 80; attempt++) {
      assertActive(); if (hasExited(processHandle)) throw new LifecycleError('CHILD_EXITED_BEFORE_READY');
      try { if (await check(config)) { assertActive(); return; } } catch (error) { if (error.code === 'START_CANCELLED') throw error; }
      await delay(250);
    }
    throw new LifecycleError('SERVICE_READY_TIMEOUT');
  }
  try {
    // Only this validated, locked deployment may clear a marker left by an older run.
    await io.unlink(stopFile).catch(error => { if (error.code !== 'ENOENT') throw error; });
    signal?.addEventListener('abort', requestStop, { once: true }); assertActive();
    await writeStatus({ state: 'starting', at: new Date().toISOString() }); assertActive();
    stopPoll = setInterval(() => { void inspectStopFile(); }, 100);
    await io.verifyCore(config.coreDir); assertActive();
    acquisition = io.startDatabase({ root: config.postgresDir, dataDir, port: profile.internal.database.port, password: secrets.databasePassword, signal: controller.signal }).then(async handle => {
      if (cancelRequested) {
        try { await bounded(handle.stop(), limits.databaseMs, 'DATABASE_STOP_TIMEOUT'); }
        catch { failureReason = 'DATABASE_STOP_FAILED'; throw new LifecycleError('DATABASE_STOP_FAILED'); }
        throw new LifecycleError('START_CANCELLED');
      }
      database = handle; return handle;
    });
    try { await acquisition; } finally { acquisition = null; }
    assertActive(); const api = await child('core'); await wait(io.coreHealth, api);
    const identity = await child('identity'); await wait(io.identityHealth, identity); assertActive();
    if (config.siteNetwork) {
      await child('gateway');
      networkRuntime = await io.startNetworkRuntime(config, { signal: controller.signal, terminateChild });
      networkRuntime.closed.catch(() => { if (!shuttingDown) { failureReason = 'NETWORK_RUNTIME_FAILED'; requestStop(); } });
    }
    await writeStatus({ state: 'ready', scope: config.siteNetwork ? 'site-core-identity' : 'local-core-identity', h2iReady: false, at: new Date().toISOString() });
    assertActive(); return { config, stop, closed, statusFile };
  } catch (error) {
    const cancelled = cancelRequested && !failureReason;
    if (!cancelled && error.code !== 'START_CANCELLED') failureReason ??= 'STARTUP_FAILED';
    await stop(); throw new LifecycleError(cancelled || error.code === 'START_CANCELLED' ? 'START_CANCELLED' : 'RUNTIME_START_FAILED');
  }
}
