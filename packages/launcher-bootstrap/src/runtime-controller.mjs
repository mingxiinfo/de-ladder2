import { stat, readFile } from 'node:fs/promises';
import { join, resolve, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { createPlan } from './plan.mjs';
import { ConflictError, acquireStateLock } from './state.mjs';
import { sanitizeDiagnosticDetails } from './diagnostic-redaction.mjs';
import { inspectLocal } from './preflight.mjs';
import { SiteAccessHealth } from './site-access-health.mjs';
import { nativeServicesRequest, validServiceTaskId } from './native-services-transport.mjs';
import { ServiceViewCache } from './service-view-cache.mjs';

class RuntimeRequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const requestError = (status, message) => new RuntimeRequestError(status, message);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const localOs = { win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform];
const samePath = (left, right) => process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
function inspectionFailure(error) {
  if (['EACCES', 'EPERM'].includes(error?.code)) return { code: 'authorization-required',
    message: '需要管理员授权才能核对受保护的服务状态。当前状态未知，不代表服务已停止。' };
  if (['RUNTIME_CONFIG_INVALID', 'RUNTIME_OWNER_INVALID'].includes(error?.code) || error?.status === 409) return { code: 'ownership-mismatch',
    message: '已准备服务的配置或所有权不匹配，请核对本机受保护运行目录。' };
  if (error instanceof SyntaxError || error?.code === 'ENOENT') return { code: 'runtime-state-invalid',
    message: '已准备服务的配置或状态记录缺失或无效，请核对本机受保护运行目录。' };
  return { code: 'inspection-failed', message: '无法完成服务状态检查，请核对本机受保护运行目录与 Windows 服务状态。' };
}
const serviceProgressTitles = {
  'checking-target': '检查 Windows 服务目录', 'checking-permissions': '核验服务目录权限', 'verifying-code': '校验已准备的程序文件',
  reused: '沿用已核验的服务程序', copying: '复制已校验程序', permissions: '配置服务专属权限', 'configuring-firewall': '更新 QP 网关防火墙规则',
  configured: '保存常驻配置', registering: '注册 Windows 服务', starting: '等待服务就绪', ready: '常驻服务已就绪',
};

async function verifyBundle(bundle) {
  if (!bundle || ![bundle.coreDir, bundle.postgresDir].every(path => typeof path === 'string' && isAbsolute(path))) return false;
  const executable = name => `${name}${process.platform === 'win32' ? '.exe' : ''}`;
  for (const file of [join(bundle.coreDir, 'core-manifest.json'), ...['initdb', 'pg_ctl', 'psql', 'createdb'].map(name => join(bundle.postgresDir, 'bin', executable(name)))]) {
    if (!(await stat(file)).isFile()) return false;
  }
  return true;
}
async function verifyNetworkBundle(bundle) {
  if (![bundle?.wireguardDir, bundle?.dnsDir].every(path => typeof path === 'string' && isAbsolute(path))) return false;
  for (const file of [join(bundle.wireguardDir, 'wireguard.exe'), join(bundle.dnsDir, 'coredns.exe')]) if (!(await stat(file)).isFile()) return false;
  return true;
}
async function operations() {
  const [{ prepareRuntime }, { startRuntime, ownedRuntimeConfig }, { requestRuntimeStop }] = await Promise.all([
    import('../../launcher-runtime/src/config.mjs'), import('../../launcher-runtime/src/supervisor.mjs'), import('../../launcher-runtime/src/cli.mjs')
  ]);
  return { prepareRuntime, startRuntime, ownedRuntimeConfig, requestRuntimeStop,
    acquireRuntimeLock: dataDir => acquireStateLock(join(dataDir, 'supervisor-lock')),
    readStatus: async path => JSON.parse(await readFile(path, 'utf8')) };
}
async function networkOperations() {
  const [site, domestic, preflight] = await Promise.all([import('../../launcher-runtime/src/site-network.mjs'), import('../../launcher-runtime/src/domestic-install.mjs'), import('../../launcher-runtime/src/site-preflight.mjs')]);
  return { prepareSiteNetwork: site.prepareSiteNetwork, installWindowsSiteNetwork: site.installWindowsSiteNetwork,
    systemPeerTools: site.systemPeerTools, assertSitePortsAvailable: preflight.assertSitePortsAvailable,
    enableSiteRuntime: site.enableSiteRuntime, prepareDomesticRelease: domestic.prepareDomesticRelease, installDomesticRelease: domestic.installDomesticRelease };
}

/** Owns only the fixed packaged runtime and the explicitly saved deployment. Never accepts executable paths over HTTP. */
export class RuntimeController {
  #submission = Promise.resolve();
  #active = null;
  #reference = null;
  #handle = null;
  #controller = null;
  #closing = false;
  #lastError = null;
  #phase = null;
  #available = false;
  #reason = '当前包未包含本机运行制品。请使用包含 Core 与 PostgreSQL 的完整运行包。';
  #ops;
  #networkAvailable = false;
  #openvpnAvailable = false;
  #networkOps;
  #serviceOps;
  #serviceAvailable = false;
  #siteAccessHealth;
  #adminOps;
  #upgradeOps;
  #serviceView;
  constructor(state, runner, bundle, dependencies = {}) {
    this.state = state; this.runner = runner;
    this.bundle = bundle ? { coreDir: bundle.coreDir, postgresDir: bundle.postgresDir, wireguardDir: bundle.wireguardDir, dnsDir: bundle.dnsDir, openvpnDir: bundle.openvpnDir,
      serviceDir: bundle.serviceDir, packageRoot: bundle.packageRoot, manifestFile: bundle.manifestFile, packageManifestDigest: bundle.packageManifestDigest } : null;
    this.dependencies = dependencies;
    this.#siteAccessHealth = new SiteAccessHealth(dependencies.siteAccessHealth);
  }
  async inspectLocal(request) {
    if (!request || !Number.isSafeInteger(request.expectedRevision) || request.expectedRevision < 1
      || !/^[a-f0-9]{64}$/.test(request.profileDigest || '')
      || Object.keys(request).some(key => !['expectedRevision', 'profileDigest'].includes(key))) throw requestError(400, '本机检查参数无效。');
    const saved = await this.state.profile();
    if (!saved.profile || saved.revision !== request.expectedRevision || createPlan(saved.profile).profileDigest !== request.profileDigest) {
      throw new ConflictError('配置已变化，请保存当前配置后重新检查。');
    }
    // The worker reads only the saved profile. No paths, commands or probe options cross IPC.
    return (this.dependencies.inspectLocal ?? inspectLocal)(saved.profile);
  }
  async initialize() {
    this.#reference = await this.state.runtimeReference();
    if (!this.bundle) return;
    try {
      if (!await (this.dependencies.verifyBundle ?? verifyBundle)(this.bundle)) return;
      this.#ops = this.dependencies.operations ?? await operations();
      this.#available = true; this.#reason = null;
    } catch { this.#reason = '本机运行制品不完整或运行模块不可用，请重新核对完整运行包。'; }
    if (this.#available) try { this.#networkAvailable = await (this.dependencies.verifyNetworkBundle ?? verifyNetworkBundle)(this.bundle); } catch { /* Local runtime remains usable without network artifacts. */ }
    if(this.#networkAvailable && this.bundle.openvpnDir)try{
      const {OPENVPN_WINDOWS_ARTIFACT}=await import('../../launcher-runtime/src/windows-openvpn.mjs');
      this.#openvpnAvailable=createHash('sha256').update(await readFile(join(this.bundle.openvpnDir,OPENVPN_WINDOWS_ARTIFACT.filename))).digest('hex')===OPENVPN_WINDOWS_ARTIFACT.sha256;
    }catch{ /* A legacy WG-only bundle remains usable. */ }
    this.#serviceAvailable = this.#available && this.dependencies.developmentMode !== 'source' && process.platform === 'win32' && typeof this.bundle.packageRoot === 'string' && isAbsolute(this.bundle.packageRoot)
      && typeof this.bundle.manifestFile === 'string' && /^[a-f0-9]{64}$/.test(this.bundle.packageManifestDigest ?? '');
  }
  async #services() { return this.#serviceOps ??= this.dependencies.serviceOperations ?? await import('../../launcher-runtime/src/windows-service-install.mjs'); }
  async #upgrades() {
    if (this.#upgradeOps) return this.#upgradeOps;
    if (this.dependencies.upgradeOperations) return this.#upgradeOps = this.dependencies.upgradeOperations;
    const [windows, domestic, entry] = await Promise.all([this.#services(), import('../../launcher-runtime/src/domestic-services-install.mjs'), import('../../launcher-runtime/src/domestic-nginx-repair.mjs')]);
    if (typeof windows.upgradeWindowsRuntime !== 'function' || typeof domestic.installDomesticServicesController !== 'function' || typeof entry.repairDomesticNginx !== 'function') throw requestError(503, '当前运行包未包含完整的网关更新组件。');
    return this.#upgradeOps = { upgradeWindowsRuntime: windows.upgradeWindowsRuntime, installDomesticServicesController: domestic.installDomesticServicesController, repairDomesticNginx: entry.repairDomesticNginx };
  }
  async #owned() {
    const reference = this.#reference;
    if (!reference || reference.schemaVersion !== 1 || typeof reference.configFile !== 'string' || !isAbsolute(reference.configFile)) throw requestError(409, '请先准备本机服务。');
    const config = await this.#ops.ownedRuntimeConfig(reference.configFile);
    if (config.profile.deploymentId !== reference.deploymentId || createPlan(config.profile).profileDigest !== reference.profileDigest
      || !samePath(resolve(reference.configFile), join(config.profile.internal.dataDir, 'runtime.json'))) throw requestError(409, '已准备服务与记录不一致，请核对受保护运行目录。');
    return config;
  }
  async #stopped(config) {
    let recorded;
    try { recorded = await this.#ops.readStatus(join(config.profile.internal.dataDir, 'runtime-status.json')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    return !recorded || recorded.state === 'stopped';
  }
  #networkEligibility(profile) {
    return process.platform === 'win32' && profile?.internal.os === 'windows' && profile.internal.runtime === 'native'
      && profile.domestic.runtime === 'native' && profile.network.lanCidrs.length === 0
      && (profile.network.site?.driver!=='openvpn'||this.#openvpnAvailable);
  }
  async #deployNetwork(profile, profileDigest, progress, sshPassword) {
    const stages = [
      { id: 'local-staging', title: '核对权限并落位受保护网络程序', status: 'pending' },
      { id: 'domestic', title: '安装公网 Linux 入口', status: 'pending' },
      { id: 'internal', title: '安装本机 Windows 隧道', status: 'pending' },
      { id: 'enable', title: '启用本机身份与 DNS 网络配置', status: 'pending' }
    ];
    let current, unlock;
    this.#controller = new AbortController();
    const signal = this.#controller.signal;
    const publish = warning => progress({ stages: stages.map(stage => ({ ...stage })), warning: warning ?? null });
    const stage = async (index, action) => {
      signal.throwIfAborted(); current = stages[index]; current.status = 'running'; await publish();
      const result = await action(); current.status = 'completed'; await publish(); signal.throwIfAborted(); return result;
    };
    try {
      const config = await this.#owned();
      unlock = await this.#ops.acquireRuntimeLock(config.profile.internal.dataDir);
      if (this.#handle || !await this.#stopped(config)) throw new Error('Runtime must be stopped');
      const ops = this.#networkOps ??= this.dependencies.networkOperations ?? await networkOperations();
      let release, protectedCode;
      await stage(0, async () => {
        if (!this.#serviceAvailable) throw requestError(503, '站点网络部署需要可校验的完整 Windows 分发包。');
        await ops.assertSitePortsAvailable(profile);
        await ops.systemPeerTools();
        protectedCode = await (await this.#services()).prepareServiceCode(this.#reference.configFile, { bundle: this.bundle, signal, lockHeld: true,
          onProgress: async phase => {
            if (Object.hasOwn(serviceProgressTitles, phase)) { current.title = serviceProgressTitles[phase]; await publish(); }
          } });
        if (protectedCode.reused) current.message = '本机程序已核验，沿用已准备的版本。';
        const prepared = await ops.prepareSiteNetwork(this.#reference.configFile);
        if (prepared.profileDigest !== profileDigest) throw new Error('Network profile changed');
        const [certPem, keyPem, caPem] = await Promise.all(['certFile', 'keyFile', 'caFile'].map(key => (ops.readPki ?? readFile)(prepared.config.pki[key], 'utf8')));
        release = await ops.prepareDomesticRelease(profile, { network: prepared.network, certPem, keyPem, caPem, controlPublicKey: prepared.controlPublicKey, ...(prepared.material?.openvpnPKI ? { openvpnPKI: prepared.material.openvpnPKI } : {}) });
      });
      await stage(1, async () => {
        const result = await ops.installDomesticRelease(profile, release, { signal, ...(sshPassword ? { sshPassword } : {}) });
        if (result?.status !== 'installed') {
          if (result?.status === 'unknown') current.status = 'unknown';
          const reasons={
            'unsupported-os-debian-ubuntu-required':'服务器需要使用 Debian 或 Ubuntu。',
            'backhaul-protocol-change-requires-removal':'已有部署使用另一种回传协议，请先处理旧部署后再切换。',
            'port-or-nginx-configuration-conflict':'公网服务器端口或 Nginx 配置冲突，请检查现有服务。',
            'existing-release-state-conflict':'已有公网部署的配置、归属或运行状态无法确认，已停止覆盖。请核对服务器上的部署回执和服务状态。',
            'package-installation-failed':'公网服务器安装软件失败，请检查软件源和网络。',
            'tls-validation-failed':'服务器证书校验失败。',
            'peer-key-or-sshd-policy-conflict':'SSH 控制密钥或服务器登录策略冲突，请检查 sshd 配置。',
            'openvpn-service-health-failed':'公网 OpenVPN 服务未就绪，请检查服务器的 OpenVPN 服务日志。',
            'service-activation-or-verification-failed':'公网服务未能启动，请检查 Nginx 和隧道服务日志。',
            timeout:'连接公网服务器超时，远端操作结果尚未确认。'
          };
          const detail=reasons[result?.reason]||'公网服务器安装未完成，请检查服务器上的部署回执。';
          throw Object.assign(new Error(detail+(result?.status==='unknown'?' 核对远端 receipt.json 后再重试。':'')),{code:'SITE_NETWORK_PUBLIC',
            diagnostics: sanitizeDiagnosticDetails(result?.diagnostics || { code: Object.hasOwn(reasons, result?.reason) ? result.reason : 'DOMESTIC_INSTALL_FAILED', stage: 'domestic', message: detail })});
        }
        if (result.reused) current.message = '公网入口已核验并复用，未重启隧道。';
      });
      release = null;
      await stage(2, async () => {
        const result = await ops.installWindowsSiteNetwork(this.#reference.configFile, { wireguardDir: protectedCode.wireguardDir, networkConfigDir: protectedCode.networkConfigDir, installRoot: protectedCode.installRoot, signal });
        if (result?.status !== 'installed') throw new Error('Internal installation did not complete');
      });
      await stage(3, async () => {
        const result = await ops.enableSiteRuntime(this.#reference.configFile, { dnsDir: protectedCode.dnsDir });
        if (result?.status !== 'enabled') throw new Error('Network runtime configuration was not enabled');
      });
      this.#phase = 'stopped';
      return { status: 'passed', phase: 'site-network-configured', stages, h2iReady: false, systemServiceInstalled: false };
    } catch (error) {
      if (current?.status === 'running') {
        current.status = 'failed';
        if (['WINDOWS_SERVICE_PUBLIC', 'SITE_NETWORK_PUBLIC', 'SSH_PUBLIC'].includes(error.code)) {
          current.message = error.message; current.errorCode = error.code;
        }
      }
      await publish('站点网络部署未全部完成；部分远端或本机变更可能已保留。请按阶段核对，不能视为全部回滚。');
      if (['WINDOWS_SERVICE_PUBLIC', 'SITE_NETWORK_PUBLIC', 'SSH_PUBLIC'].includes(error.code)) throw error;
      throw new Error('Site network deployment failed');
    } finally { if (unlock) await unlock(); }
  }
  async snapshot(saved) {
    saved ??= await this.state.profile();
    let phase = this.#phase || 'unprepared', prepared = false, matches = false, stopped = false, serviceRecord = false, service = null;
    let inspection = null;
    let networkHealth = {status:'unknown',checkedAt:null,checking:false,stale:true,message:'尚无可确认的站点访问检查结果。'};
    if (this.#available && this.#reference) {
      try {
        const config = await this.#owned(); prepared = true; stopped = !this.#handle && await this.#stopped(config);
        serviceRecord = Boolean(config.serviceInstall);
        if (serviceRecord) try { service = await (await this.#services()).inspectInstalledWindowsService(this.#reference.configFile); }
        catch (error) { inspection = inspectionFailure(error); service = { installed: null, owned: false, state: 'Unknown', ready: false }; }
        matches = Boolean(saved.profile && createPlan(saved.profile).profileDigest === this.#reference.profileDigest);
        if (!this.#active && !this.#handle && (!this.#phase || serviceRecord)) {
          let recorded;
          try { recorded = await this.#ops.readStatus(join(config.profile.internal.dataDir, 'runtime-status.json')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
          phase = !recorded ? 'prepared' : recorded.state === 'stopped' ? 'stopped' : recorded.state === 'failed' ? 'failed' : 'unknown';
          if (serviceRecord) phase = service.ready ? 'service-ready' : service.installed && service.state === 'Stopped' ? 'service-stopped' : 'unknown';
        }
        // SCM inspection can be slow. Evaluate evidence freshness afterwards,
        // so a snapshot does not publish a pre-inspection freshness decision.
        if(config.siteNetwork)try{
          const health=await this.#ops.readStatus(join(config.profile.internal.dataDir,'network','applied-peers.json'));
          const checkedAt=Date.parse(health.checkedAt),age=Date.now()-checkedAt;
          if(health.schemaVersion===1&&health.deploymentId===config.profile.deploymentId&&Number.isFinite(age)&&age>=-1000&&age<=20000){
            networkHealth=health.status==='applied'?this.#siteAccessHealth.snapshot(config):{status:'failed',checkedAt:health.checkedAt,checking:false,stale:false,message:'最近的网络应用检查未通过，请检查公网服务器、隧道和 DNS 状态。'};
          }else networkHealth={status:'unknown',checkedAt:null,checking:false,stale:true,message:'后台网络检查记录已过期，请确认后台服务是否运行。'};
        }catch{/* Missing evidence is unknown, never healthy. */}
      } catch (error) {
        phase = 'unknown'; inspection = inspectionFailure(error);
        service = { installed: null, owned: false, state: 'Unknown', ready: false };
      }
    }
    const eligible = saved.profile?.internal.os === localOs && saved.profile?.internal.runtime === 'native' && ['private-ca', 'letsencrypt'].includes(saved.profile?.access.tls.mode);
    const available = this.#available && !this.#closing && !this.runner.taskError;
    const busy = Boolean(this.#active);
    const reason = this.#reason || (saved.profile && !eligible ? '本机运行入口需要当前系统、原生服务及部署专属证书配置。' : null);
    const networkTask = (await this.state.tasks()).find(task => task.kind === 'runtime' && task.scope === 'deploy-network' && task.profileDigest === this.#reference?.profileDigest);
    const networkReason = !this.#networkAvailable || !this.#serviceAvailable ? '站点网络部署需要包含固定完整性清单、WireGuard 与 CoreDNS 的完整 Windows 分发包。'
      : !this.#networkEligibility(saved.profile) ? '当前站点网络部署支持 Windows 原生 Internal、Linux 原生 Domestic，且不转发 LAN 网段；所选协议需要包内制品。'
      : !prepared || !matches ? '请先准备与已保存配置一致的本机服务。'
      : !stopped ? '请先停止本机服务并确认停止完成，再部署站点网络。' : null;
    return {
      capabilities: { available: this.#available, prepare: available && eligible && !busy && !this.#handle && !serviceRecord && !inspection,
        start: available && prepared && matches && !busy && !this.#handle && (!serviceRecord || (service?.installed && service.state === 'Stopped')),
        stop: available && prepared && !busy && (Boolean(this.#handle) || service?.installed && service.state !== 'Stopped' || ['unknown', 'failed'].includes(phase)),
        localOnly: !service?.installed, systemServiceInstallation: this.#serviceAvailable, siteOpenvpn: this.#openvpnAvailable, h2i: false, reason },
      status: { phase: this.#available ? phase : 'unavailable', prepared, busy, activeAction: this.#active?.action ?? null,
        managedHere: Boolean(this.#handle), profileMatches: matches, profileRevision: this.#reference?.profileRevision ?? null,
        deploymentId: this.#reference?.deploymentId ?? null, profileDigest: this.#reference?.profileDigest ?? null,
        localOnly: !service?.installed, h2iReady: false, systemServiceInstalled: service?.installed === null ? null : Boolean(service?.installed),
        inspectionCode: inspection?.code ?? null, error: inspection?.message ?? this.#lastError },
      service: { capabilities: { available: this.#serviceAvailable, install: available && this.#serviceAvailable && eligible && prepared && matches && !busy && !service?.installed && !inspection,
          reason: !this.#serviceAvailable ? this.dependencies.developmentMode==='source' ? '源码开发模式不注册系统服务。完整安装验证请运行 npm run dev:bundle，生成当前源码快照。' : '系统服务安装需要带完整性清单的 Windows 分发包；开发目录不能注册。' : null },
        status: { installed: service?.installed === null ? null : Boolean(service?.installed), ready: service?.ready ?? false, state: service?.state ?? 'NotInstalled', runsWithoutGui: Boolean(service?.installed && service?.owned) } },
      gatewayUpgrade: { available: available && this.#serviceAvailable && Boolean(this.#reference) && !busy && !this.#handle && (serviceRecord || phase === 'unknown'),
        reason: !this.#serviceAvailable ? '组件更新需要可校验的完整 Windows 运行包。' : !this.#reference ? '请先完成本机后台安装。' : this.#handle ? '请先停止临时运行服务。' : !serviceRecord && phase !== 'unknown' ? '请先完成系统服务安装。' : null },
      network: {
        capabilities: { available: this.#networkAvailable && this.#serviceAvailable, deploy: available && this.#networkAvailable && this.#serviceAvailable && this.#networkEligibility(saved.profile) && prepared && matches && stopped && !busy, reason: networkReason },
        status: { phase: networkTask?.status ?? 'unconfigured', stages: networkTask?.progress?.stages ?? [],
          warning: networkTask?.progress?.warning ?? null, health:networkHealth, h2iReady: false, systemServiceInstalled: false }
      }
    };
  }
  assertProfileChangeAllowed(profile) {
    if ((this.#active || this.#handle) && this.#reference && createPlan(profile).profileDigest !== this.#reference.profileDigest) throw new ConflictError('请先停止本机服务，再修改部署配置。');
    if (this.#active) throw new ConflictError('本机服务任务执行中，请等待任务结束再修改配置。');
  }
  saveProfile(profile, expectedRevision) {
    const operation = this.#submission.then(async () => {
      if (this.#closing) throw requestError(503, '本机控制台正在关闭。');
      this.assertProfileChangeAllowed(profile);
      if (this.#reference && this.#available && (await this.#owned()).serviceInstall && createPlan(profile).profileDigest !== this.#reference.profileDigest) throw new ConflictError('系统服务已接管此部署。配置变更需要单独维护流程；不能覆盖现有部署。');
      return this.state.saveProfile(profile, expectedRevision);
    });
    this.#submission = operation.catch(() => {}); return operation;
  }
  async clientProfile() {
    if (!this.#available || this.#closing) throw requestError(503, '本机运行组件尚未就绪。');
    if (this.#active) throw new ConflictError('请等待本机服务任务结束后导出连接资料。');
    const config = await this.#owned(), saved = await this.state.profile();
    if (!saved.profile || createPlan(saved.profile).profileDigest !== this.#reference.profileDigest) throw new ConflictError('当前配置与已准备服务不同，请先核对配置。');
    const { exportClientConnection } = await import('../../launcher-runtime/src/client-export.mjs');
    return exportClientConnection(config);
  }
  async #adminContext() {
    if (!this.#available || this.#closing) throw requestError(503, '本机运行组件尚未就绪。');
    if (this.#active) throw new ConflictError('请等待本机服务任务结束后再管理账号或服务端口。');
    const config = await this.#owned(), saved = await this.state.profile();
    if (!saved.profile || createPlan(saved.profile).profileDigest !== this.#reference.profileDigest) throw new ConflictError('当前配置与已准备服务不同，请先核对配置。');
    this.#adminOps ??= this.dependencies.adminOperations ?? { ...await import('../../launcher-runtime/src/admin-account.mjs'), requestServices: nativeServicesRequest };
    return { config, saved, operations: this.#adminOps };
  }
  async adminAccount() {
    const { config, saved, operations } = await this.#adminContext();
    const account = operations.nativeAdminAccount(config);
    return { account: account.account, managementUrl: new URL('/admin/', config.profile.access.publicBaseUrl).href, expectedRevision: saved.revision };
  }
  async adminToken(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => key !== 'expectedRevision')
        || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 1) throw requestError(400, '请提供当前保存的配置版本。');
    let context;
    try { context = await this.#adminContext(); }
    catch (error) {
      if (['EACCES', 'EPERM'].includes(error.code)) throw Object.assign(requestError(403, '需要本机管理员授权才能读取受保护的管理令牌。'), { code: 'ADMIN_TOKEN_AUTHORIZATION_REQUIRED' });
      throw error;
    }
    const { config, saved, operations } = context;
    if (saved.revision !== body.expectedRevision) throw new ConflictError('配置已变化，请重新核对后读取管理令牌。');
    return operations.nativeAdminToken(config);
  }
  async services() {
    this.#serviceView ??= new ServiceViewCache(this.state);
    try {
      const { config, saved, operations } = await this.#adminContext();
      const snapshot = await operations.requestServices(config, { method: 'GET' });
      return await this.#serviceView.live(saved, this.#reference, snapshot);
    } catch (error) { return this.#serviceView.fallback(error); }
  }
  async pairing(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['action', 'expectedRevision'].includes(key))
        || !['status', 'create', 'revoke', 'device-status', 'device-rotate', 'device-revoke'].includes(body.action) || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 1) throw requestError(400, '配对请求无效。');
    const { config, saved, operations } = await this.#adminContext();
    if (saved.revision !== body.expectedRevision) throw new ConflictError('配置已变化，请刷新后重新配对。');
    const device=body.action.startsWith('device-');
    const result=await operations.requestServices(config, { resource: 'pairing', method: { status: 'GET', create: 'POST', revoke: 'DELETE', 'device-status':'GET', 'device-rotate':'POST', 'device-revoke':'DELETE' }[body.action],
      ...(device&&body.action!=='device-status'?{body:{schemaVersion:2,kind:'native-device'}}:body.action==='create'?{body:{}}:{}) });
    return body.action==='device-status'?{...(result.deviceAccess??{available:false,active:false,ready:false,code:'DEVICE_ACCESS_UNAVAILABLE',message:'请升级后台后使用设备密码访问。'}),origin:result.origin,deviceCode:result.deviceCode}:result;
  }
  async serviceTask(id) {
    if (!validServiceTaskId(id)) throw requestError(400, '服务任务标识无效。');
    const { config, operations } = await this.#adminContext(); return operations.requestServices(config, { method: 'GET', taskId: id });
  }
  saveServices(body) {
    const operation = this.#submission.then(async () => {
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['expectedRevision', 'requestId', 'services'].includes(key))
          || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0 || !validServiceTaskId(body.requestId) || !Array.isArray(body.services) || body.services.length > 32) throw requestError(400, '服务配置请求无效。');
      const { config, operations } = await this.#adminContext();
      return operations.requestServices(config, { method: 'PUT', body });
    });
    this.#submission = operation.catch(() => {}); return operation;
  }
  resetAdminPassword(body) {
    const operation = this.#submission.then(async () => {
      try {
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['expectedRevision', 'requestId', 'password'].includes(key))
            || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 1 || !validServiceTaskId(body.requestId)
            || typeof body.password !== 'string' || body.password.length < 8 || body.password.length > 128 || body.password !== body.password.trim()) throw requestError(422, '请提供当前配置版本与 8–128 位新密码，首尾不要留空格。');
        const { config, saved, operations } = await this.#adminContext();
        if (saved.revision !== body.expectedRevision) throw new ConflictError('配置已变化，请重新读取管理员账号后再重置密码。');
        const input = { password: body.password, requestId: body.requestId };
        try { return await operations.resetNativeAdminPassword(config, input); }
        finally { input.password = ''; }
      } finally { if (body && typeof body === 'object') body.password = ''; }
    });
    this.#submission = operation.catch(() => {}); return operation;
  }
  upgradeGateway(body) {
    const operation = this.#submission.then(async () => {
      if (this.#closing || !this.#available || !this.#serviceAvailable) throw requestError(503, '网关更新需要可校验的完整 Windows 运行包及管理员授权。');
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['expectedRevision', 'requestId', 'sshPassword'].includes(key))
          || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 1 || !validServiceTaskId(body.requestId)
          || body.sshPassword !== undefined && (typeof body.sshPassword !== 'string' || !body.sshPassword.length || body.sshPassword.length > 1024 || body.sshPassword.includes('\0'))) throw requestError(400, '网关更新请求无效。');
      const saved = await this.state.profile(), profile = saved.profile;
      if (!profile || saved.revision !== body.expectedRevision) throw new ConflictError('配置已变化，请重新核对后更新。');
      const profileDigest = createPlan(profile).profileDigest;
      const metadata = { kind: 'runtime', scope: 'upgrade-gateway', profileDigest, requestId: body.requestId, requestDigest: digest({ packageManifestDigest: this.bundle.packageManifestDigest }) };
      if ((await this.state.tasks()).some(task => task.requestId === body.requestId)) return this.runner.submit(metadata, async () => { throw new Error('Existing upgrade must not execute again'); });
      if (this.#active || this.#handle) throw new ConflictError('请等待本机任务结束并停止临时服务，再更新后台组件。');
      const config = await this.#owned();
      if (profileDigest !== this.#reference.profileDigest || !config.serviceInstall || !config.siteNetwork) throw new ConflictError('请先完成与当前配置一致的系统服务和站点网络安装。');
      const ops = await this.#upgrades(), credentials = { sshPassword: body.sshPassword };
      this.#active = { action: 'upgrade-gateway' }; this.#phase = 'queued'; this.#lastError = null;
      const clear = () => { credentials.sshPassword = ''; this.#active = null; if (this.#phase === 'queued') this.#phase = null; };
      try {
        return await this.runner.submit(metadata, async ({ progress }) => {
          this.#controller = new AbortController(); const signal = this.#controller.signal;
          const stages = [{ id: 'domestic-controller', title: '更新公网服务控制组件', status: 'pending' }, { id: 'internal-runtime', title: '更新本机网关并重启 QP 服务', status: 'pending' }];
          let current = stages[0]; const publish = warning => progress({ stages: stages.map(stage => ({ ...stage })), warning: warning ?? null });
          try {
            if (this.#closing) throw new Error('Bootstrap closing');
            this.#phase = 'upgrading-gateway'; current.status = 'running'; await publish();
            current.title = '更新公网管理入口与配对路由'; await publish();
            const entry = await ops.repairDomesticNginx(profile, { apply: true, signal, ...(credentials.sshPassword ? { sshPassword: credentials.sshPassword } : {}) });
            if (!['repaired', 'already-current'].includes(entry?.status) || entry.stage !== 'complete') {
              current.status = entry?.status === 'unknown' ? 'unknown' : 'failed';
              throw Object.assign(new Error('公网管理入口更新未确认，本机后台尚未更新，请核对远端记录后重试。'), { code: 'TASK_PUBLIC', diagnosticCode: 'GATEWAY_ENTRY_UPGRADE_FAILED' });
            }
            current.title = '更新公网服务控制组件'; await publish();
            const remote = await ops.installDomesticServicesController(profile, { apply: true, signal, ...(credentials.sshPassword ? { sshPassword: credentials.sshPassword } : {}) });
            if (!['installed', 'already-current'].includes(remote?.status) || remote.stage !== 'complete') {
              current.status = remote?.status === 'unknown' ? 'unknown' : 'failed';
              throw Object.assign(new Error(remote?.status === 'unknown' || remote?.status === 'rollback-failed' ? '公网组件更新结果尚未确认，请保留记录并核对远端状态后重试。' : '公网组件更新未完成，本机后台尚未更新，请核对执行记录。'), { code: 'TASK_PUBLIC', diagnosticCode: 'GATEWAY_DOMESTIC_UPGRADE_FAILED' });
            }
            current.status = 'completed'; await publish(); signal.throwIfAborted(); current = stages[1]; current.status = 'running'; await publish();
            const local = await ops.upgradeWindowsRuntime(this.#reference.configFile, { bundle: this.bundle, signal, onProgress: async phase => {
              const titles = { ...serviceProgressTitles, 'recovering-upgrade': '恢复上次本机更新', stopping: '停止 QP Tunnel 后台服务', switching: '切换已校验的网关版本' };
              if (Object.hasOwn(titles, phase)) { current.title = titles[phase]; await publish(); }
            } });
            if (local?.status !== 'passed' || local.phase !== 'runtime-upgraded') throw new Error('Windows upgrade result unconfirmed');
            current.title = '本机网关更新完成'; current.status = 'completed'; await publish(); this.#phase = 'service-ready';
            return { status: 'passed', phase: 'runtime-upgraded', stages, systemServiceInstalled: true, runsWithoutGui: true };
          } catch (error) {
            if (current.status === 'running') current.status = 'failed'; this.#phase = 'failed';
            this.#lastError = ['TASK_PUBLIC', 'WINDOWS_SERVICE_PUBLIC', 'SITE_NETWORK_PUBLIC', 'SSH_PUBLIC'].includes(error.code) ? error.message : '网关组件更新未完成，请核对已保留的更新记录后重试。';
            await publish('公网与本机更新分别执行。部分更新可能已完成，不代表两端均已回退。');
            throw Object.assign(new Error(this.#lastError), { code: 'TASK_PUBLIC', diagnosticCode: error.diagnosticCode ?? 'GATEWAY_UPGRADE_FAILED' });
          } finally { credentials.sshPassword = ''; }
        }, { onSettled: clear });
      } catch (error) { clear(); throw error; }
    });
    this.#submission = operation.catch(() => {}); return operation;
  }
  submit(action, body) {
    const operation = this.#submission.then(async () => {
      if (this.#closing) throw requestError(503, '本机控制台正在关闭。');
      if (!this.#available) throw requestError(503, this.#reason);
      const allowed = action === 'prepare' ? ['expectedRevision', 'requestId', 'adminAccount', 'adminPassword'] : action === 'deploy-network' ? ['expectedRevision', 'requestId', 'sshPassword'] : ['expectedRevision', 'requestId'];
      if (Object.keys(body).some(key => !allowed.includes(key))) throw requestError(400, '运行请求包含不支持的字段。程序路径由运行包固定提供。');
      if (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 1 || typeof body.requestId !== 'string' || !/^[a-zA-Z0-9-]{8,80}$/.test(body.requestId)) throw requestError(400, '配置版本或请求 ID 无效。');
      const saved = await this.state.profile();
      if (!saved.profile || saved.revision !== body.expectedRevision) throw new ConflictError('请先保存当前配置；配置版本变化后需要重新核对。');
      const profile = saved.profile, profileDigest = createPlan(profile).profileDigest;
      const requestDigest = digest({ action, profileDigest, revision: saved.revision, adminAccount: action === 'prepare' ? body.adminAccount : null });
      const metadata = { kind: 'runtime', scope: action, profileDigest, requestId: body.requestId, requestDigest };
      // An accepted request never reuses a subsequently supplied password, including after a restart.
      if ((await this.state.tasks()).some(task => task.requestId === body.requestId)) return this.runner.submit(metadata, async () => { throw new Error('Existing task must not execute again'); });
      if (this.#active) throw new ConflictError('另一个本机服务任务正在执行，请等待完成。');
      if (action !== 'stop' && (profile.internal.os !== localOs || profile.internal.runtime !== 'native' || !['private-ca', 'letsencrypt'].includes(profile.access.tls.mode))) throw requestError(422, '本机运行入口需要当前系统、原生服务及部署专属证书配置。');
      if (action === 'prepare') {
        if (this.#handle) throw new ConflictError('请先停止本机服务。');
        if (this.#reference && (await this.#owned()).serviceInstall) throw new ConflictError('系统服务已接管，无需再次准备。');
        if (typeof body.adminAccount !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_.-]{2,63}$/.test(body.adminAccount)) throw requestError(422, '管理员账号需为 3–64 位字母、数字、点、下划线或连字符。');
        if (typeof body.adminPassword !== 'string' || body.adminPassword.length < 8 || body.adminPassword.length > 128) throw requestError(422, '请填写 8–128 位初始管理员密码。');
      } else {
        const config = await this.#owned();
        if (action !== 'stop' && profileDigest !== this.#reference.profileDigest) throw new ConflictError('已保存配置与已准备服务不同，请先核对配置。');
        if (action === 'deploy-network') {
          if (body.sshPassword !== undefined && (typeof body.sshPassword !== 'string' || !body.sshPassword.length || body.sshPassword.length > 1024 || body.sshPassword.includes('\0'))) throw requestError(422, 'SSH 密码无效。');
          if (!this.#networkAvailable || !this.#serviceAvailable) throw requestError(503, '站点网络部署需要包含固定完整性清单、WireGuard 与 CoreDNS 的完整 Windows 分发包。');
          if (!this.#networkEligibility(profile)) throw requestError(422, '站点网络部署仅支持 Windows 原生 Internal、Linux 原生 Domestic，且无 LAN 网段；请核对协议制品。');
          if (this.#handle || !await this.#stopped(config)) throw new ConflictError('请先停止本机服务并确认停止完成，再部署站点网络。');
        }
        if (action === 'install-service' && !this.#serviceAvailable) throw requestError(503, '系统服务安装需要包含固定完整性清单的 Windows 分发包。');
      }
      const credentials = { adminAccount: body.adminAccount, adminPassword: body.adminPassword, sshPassword: body.sshPassword };
      this.#active = { action }; this.#phase = 'queued'; this.#lastError = null;
      try {
        return await this.runner.submit(metadata, async ({ progress }) => {
          if (this.#closing) throw new Error('Bootstrap closing');
          this.#phase = { prepare: 'preparing', start: 'starting', stop: 'stopping', 'deploy-network': 'deploying-network', 'install-service': 'installing-service' }[action];
          try {
            if (action === 'install-service') {
              this.#controller = new AbortController();
              if (this.#handle) { await this.#handle.stop(); this.#handle = null; }
              this.#phase = 'installing-service';
              const result = await (await this.#services()).installWindowsService(this.#reference.configFile, { bundle: this.bundle, signal: this.#controller.signal,
              onProgress: async phase => progress({ stages: [{ id: 'system-service', title: Object.hasOwn(serviceProgressTitles, phase) ? serviceProgressTitles[phase] : '核对常驻安装', status: phase === 'ready' ? 'completed' : 'running' }], warning: null }) });
              this.#phase = 'service-ready'; return result;
            }
            if (action === 'deploy-network') return await this.#deployNetwork(profile, profileDigest, progress, credentials.sshPassword);
            if (action === 'prepare') {
              const result = await this.#ops.prepareRuntime({ profile, ...this.bundle, ...credentials });
              if (!samePath(resolve(result.configFile), join(profile.internal.dataDir, 'runtime.json'))) throw new Error('Unexpected runtime configuration');
              const reference = { schemaVersion: 1, configFile: result.configFile, deploymentId: profile.deploymentId, profileDigest, profileRevision: saved.revision };
              const previous = this.#reference; this.#reference = reference;
              try { await this.#owned(); await this.state.saveRuntimeReference(reference); }
              catch (error) { this.#reference = previous; throw error; }
              this.#phase = 'prepared';
              return { status: 'passed', phase: 'prepared', localOnly: true, h2iReady: false, systemServiceInstalled: false };
            }
            if (['start', 'stop'].includes(action) && (await this.#owned()).serviceInstall) {
              this.#controller = new AbortController();
              const result = await (await this.#services()).controlWindowsService(this.#reference.configFile, action, { signal: this.#controller.signal });
              this.#phase = result.phase; return result;
            }
            if (action === 'start') {
              if (!this.#handle) {
                this.#controller = new AbortController();
                const handle = await this.#ops.startRuntime(this.#reference.configFile, { signal: this.#controller.signal });
                this.#handle = handle;
                handle.closed.then(() => { if (this.#handle === handle) { this.#handle = null; this.#phase = 'stopped'; } }, () => {
                  this.#phase = 'failed'; this.#lastError = '本机运行服务异常退出或停止未完成，请核对受保护运行状态。';
                });
              }
              this.#phase = 'ready';
              return { status: 'passed', phase: 'ready', localOnly: true, h2iReady: false, systemServiceInstalled: false };
            }
            if (this.#handle) { await this.#handle.stop(); this.#handle = null; }
            else await this.#ops.requestRuntimeStop(this.#reference.configFile);
            this.#phase = 'stopped';
            return { status: 'passed', phase: 'stopped', localOnly: true, h2iReady: false, systemServiceInstalled: false };
          } catch (error) {
            this.#phase = action === 'deploy-network' ? null : 'failed';
            this.#lastError = action === 'deploy-network' ? '站点网络部署未全部完成，请按任务阶段核对已保留的变更。' : '本机服务操作未完成，请核对任务记录与受保护运行状态后重试。';
            if (['WINDOWS_SERVICE_PUBLIC', 'SITE_NETWORK_PUBLIC', 'SSH_PUBLIC'].includes(error.code)) this.#lastError = error.message;
            throw Object.assign(new Error(this.#lastError), { code: 'TASK_PUBLIC',
              diagnosticCode: ['WINDOWS_SERVICE_PUBLIC', 'SITE_NETWORK_PUBLIC', 'SSH_PUBLIC'].includes(error.code) ? error.code : 'RUNTIME_OPERATION_FAILED',
              diagnostics: sanitizeDiagnosticDetails(error.diagnostics) });
          } finally { credentials.adminPassword = ''; credentials.sshPassword = ''; }
        }, { onSettled: () => { credentials.adminPassword = ''; credentials.sshPassword = ''; this.#active = null; if (this.#phase === 'queued') this.#phase = null; } });
      } catch (error) { credentials.adminPassword = ''; credentials.sshPassword = ''; this.#active = null; if (this.#phase === 'queued') this.#phase = null; throw error; }
    });
    this.#submission = operation.catch(() => {}); return operation;
  }
  beginClose() { this.#closing = true; this.#controller?.abort(); this.#siteAccessHealth.close(); }
  async diagnostics() {
    const { collectDiagnostics } = await import('./diagnostics.mjs');
    // A failing health probe must not block access to the logs that explain it.
    // Current process fields are supplemented by the collector's persisted status.
    return collectDiagnostics({ state: this.state, runtimeSnapshot: { status: {
      phase: this.#phase || 'unknown', busy: Boolean(this.#active), error: this.#lastError
    } } });
  }
  async close() {
    this.beginClose(); await this.#submission; await this.runner.settled();
    if (this.#handle) { await this.#handle.stop(); this.#handle = null; }
  }
}
