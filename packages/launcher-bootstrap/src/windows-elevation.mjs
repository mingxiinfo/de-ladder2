import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { readFile, writeFile, unlink, lstat, realpath } from 'node:fs/promises';
import { join, resolve, dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { RuntimeController } from './runtime-controller.mjs';
import { ConflictError, acquireStateLock } from './state.mjs';
import { createPlan } from './plan.mjs';
import { runProcess, inspectLocal } from './preflight.mjs';
import { elevationError, proof, authentic, messages, runtimeRpc } from './elevation-channel.mjs';

const workerFile = fileURLToPath(new URL('./windows-elevation-worker.mjs', import.meta.url));
const sidPattern = /^S-1-5-[0-9-]+$/;
const launchError = (code, message, status = 503) => Object.assign(elevationError(message, status), { code });
const encoded = script => Buffer.from(script, 'utf16le').toString('base64');
const powerShell = script => ({ command: join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  // npm may run under PowerShell 7. Load only this Windows PowerShell's own system modules.
  args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded("$env:PSModulePath=[IO.Path]::Combine($PSHOME,'Modules')\n" + script)], shell: false, timeoutMs: 15000, maxOutputBytes: 32768 });
const identityScript = `$ErrorActionPreference='Stop'
$id=[Security.Principal.WindowsIdentity]::GetCurrent()
$principal=New-Object Security.Principal.WindowsPrincipal($id)
@{sid=$id.User.Value;elevated=$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)}|ConvertTo-Json -Compress`;
const protectScript = `$ErrorActionPreference='Stop'
try {
  Add-Type -AssemblyName System.Security
  $v=[Console]::In.ReadToEnd()|ConvertFrom-Json
  $entropy=[Text.Encoding]::UTF8.GetBytes('qp-tunnel:elevation:v1')
  $bytes=[Convert]::FromBase64String([string]$v.data)
  if($v.action -eq 'protect'){$output=[Security.Cryptography.ProtectedData]::Protect($bytes,$entropy,[Security.Cryptography.DataProtectionScope]::CurrentUser)}
  elseif($v.action -eq 'unprotect'){$output=[Security.Cryptography.ProtectedData]::Unprotect($bytes,$entropy,[Security.Cryptography.DataProtectionScope]::CurrentUser)}
  else{throw 'invalid-action'}
  [Console]::Out.Write([Convert]::ToBase64String($output))
} catch { [Console]::Error.WriteLine('elevation-protection-failed'); exit 1 }
finally {if($bytes){[Array]::Clear($bytes,0,$bytes.Length)};if($output){[Array]::Clear($output,0,$output.Length)};if($v){$v.data=''}}`;
const secureFileScript = `$ErrorActionPreference='Stop'
$v=[Console]::In.ReadToEnd()|ConvertFrom-Json
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
if($sid.Value -ne $v.sid){throw 'different-user'}
if([IO.File]::GetAccessControl([string]$v.path).GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value){throw 'different-file-owner'}
$acl=New-Object Security.AccessControl.FileSecurity
$acl.SetAccessRuleProtection($true,$false)
foreach($identity in @($sid,(New-Object Security.Principal.SecurityIdentifier('S-1-5-18')))){
  $rule=New-Object Security.AccessControl.FileSystemAccessRule($identity,'FullControl','Allow')
  $acl.AddAccessRule($rule)
}
[IO.File]::SetAccessControl([string]$v.path,$acl)
$actual=[IO.File]::GetAccessControl([string]$v.path)
if(!$actual.AreAccessRulesProtected -or $actual.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value){throw 'invalid-file-protection'}
$rules=@($actual.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
if($rules.Count -ne 2){throw 'invalid-file-rules'}
foreach($rule in $rules){
  if($rule.IdentityReference.Value -notin @($sid.Value,'S-1-5-18') -or $rule.IsInherited -or $rule.AccessControlType -ne 'Allow' -or $rule.FileSystemRights -ne 'FullControl'){throw 'invalid-file-rule'}
}
[Console]::Out.Write('ok')`;

async function runChecked(script, input, run, stage) {
  const invocation = { ...powerShell(script), input: input === undefined ? '' : JSON.stringify(input) };
  try {
    const result = await run(invocation);
    if (!result || result.exitCode !== 0 || result.error || result.timedOut || result.outputLimited) throw new Error('powershell-failed');
    return result.stdout.trim();
  } catch {
    // Fixed stage names locate the failure without returning PowerShell output or protected input.
    throw elevationError(`${stage}失败。请检查系统 PowerShell 后重试。`, 503);
  } finally { invocation.input = ''; }
}
export async function windowsIdentity(run = runProcess) {
  const value = JSON.parse(await runChecked(identityScript, undefined, run, 'Windows 账户权限检测'));
  if (!sidPattern.test(value.sid) || typeof value.elevated !== 'boolean') throw elevationError('无法确认当前 Windows 账号权限。', 503);
  return value;
}
export async function protectSession(action, bytes, run = runProcess) {
  const value = await runChecked(protectScript, { action, data: Buffer.from(bytes).toString('base64') }, run, action === 'protect' ? 'Windows 安装会话加密' : 'Windows 安装会话解密');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || Buffer.from(value, 'base64').toString('base64') !== value) throw elevationError('Windows 安装会话保护失败。', 503);
  return Buffer.from(value, 'base64');
}
export function launchElevationInvocation({ node, worker, helper, helperDigest, configDigest, descriptor, digest }) {
  if (helper && (![helperDigest, configDigest].every(value => /^[a-f0-9]{64}$/.test(value || '')))) throw elevationError('QP Tunnel 授权组件缺少固定摘要。', 503);
  // All paths are generated internally. Start-Process receives one properly quoted argument string.
  const quote = value => '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
  const options = Buffer.from(JSON.stringify({ node: helper || node, ...(helper ? { helperDigest, configDigest, holdUntilReady: true } : {}), args: [...(helper ? [] : [worker]), '--descriptor', descriptor, '--digest', digest].map(quote).join(' ') })).toString('base64');
  const script = `$ErrorActionPreference='Stop'
$v=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${options}'))|ConvertFrom-Json
foreach($name in @('NODE_OPTIONS','NODE_PATH','ELECTRON_RUN_AS_NODE')){Remove-Item -LiteralPath ('Env:'+ $name) -ErrorAction SilentlyContinue}
foreach($entry in @(Get-ChildItem Env:)){if($entry.Name -match '^(COR_|CORECLR_|COMPLUS_|DOTNET_STARTUP_HOOKS$|APPDOMAIN_MANAGER_ASM$|APPDOMAIN_MANAGER_TYPE$)'){Remove-Item -LiteralPath ('Env:'+ $entry.Name) -ErrorAction SilentlyContinue}}
$guards=New-Object 'Collections.Generic.List[IO.FileStream]';$sha=$null
try {
  if($v.helperDigest){
    $sha=[Security.Cryptography.SHA256]::Create()
    foreach($item in @(@{path=[string]$v.node;digest=[string]$v.helperDigest},@{path=([string]$v.node+'.config');digest=[string]$v.configDigest})){
      $guard=[IO.File]::Open($item.path,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read);$guards.Add($guard)
      $actual=[BitConverter]::ToString($sha.ComputeHash($guard)).Replace('-','').ToLowerInvariant()
      if($actual -cne $item.digest){throw 'helper-changed'}
    }
  }
  $child=Start-Process -FilePath ([string]$v.node) -ArgumentList ([string]$v.args) -Verb RunAs -WindowStyle Hidden -PassThru
  [Console]::Out.WriteLine((@{status='launched';pid=$child.Id}|ConvertTo-Json -Compress));[Console]::Out.Flush()
  if($v.holdUntilReady){[void][Console]::In.ReadLine()}
} catch {
  $errorValue=$_.Exception;$cancelled=$false
  while($errorValue){if($errorValue.PSObject.Properties['NativeErrorCode'] -and $errorValue.NativeErrorCode -eq 1223){$cancelled=$true};$errorValue=$errorValue.InnerException}
  @{status=if($cancelled){'cancelled'}else{'failed'}}|ConvertTo-Json -Compress
} finally {foreach($guard in $guards){$guard.Dispose()};if($sha){$sha.Dispose()}}`;
  return { ...powerShell(script), timeoutMs: 120000 };
}

/** The fixed PowerShell guard owns both files until authenticated worker readiness.
 * Closing stdin also releases it if this parent exits; no privileged worker is killed. */
export function startGuardedElevation(invocation, { signal, spawnProcess = spawn } = {}) {
  return new Promise((resolveLaunch, rejectLaunch) => {
    if (signal?.aborted) { rejectLaunch(signal.reason); return; }
    const env = { ...process.env };
    for (const name of Object.keys(env)) if (/^(?:NODE_OPTIONS$|NODE_PATH$|ELECTRON_RUN_AS_NODE$|COR_|CORECLR_|COMPLUS_|DOTNET_STARTUP_HOOKS$|APPDOMAIN_MANAGER_ASM$|APPDOMAIN_MANAGER_TYPE$)/i.test(name)) delete env[name];
    const child = spawnProcess(invocation.command, invocation.args, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env });
    let reported = false, buffer = '', closed = false, releasePromise, finishClose;
    const completion = new Promise(resolve => { finishClose = resolve; });
    const release = () => {
      if (releasePromise) return releasePromise;
      releasePromise = (async () => {
        if (!closed) child.stdin.end('release\n');
        const timer = setTimeout(() => { if (!closed) child.kill(); }, 5000);
        try { await completion; } finally { clearTimeout(timer); }
      })();
      return releasePromise;
    };
    const failure = error => {
      if (!reported) {
        reported = true; clearTimeout(deadline); signal?.removeEventListener('abort', aborted);
        // The caller must not offer a retry while the old non-elevated guard
        // still owns its executable locks or is awaiting a late RunAs reply.
        void release().then(() => rejectLaunch(typeof error?.code === 'string' && error.code.startsWith('ELEVATION_') ? error
          : launchError('ELEVATION_START_FAILED', 'QP Tunnel 管理员授权启动失败，请重试。')), rejectLaunch);
      } else void release();
    };
    const aborted = () => failure(signal.reason);
    const deadline = signal ? null : setTimeout(() => failure(launchError('ELEVATION_CONSENT_TIMEOUT', '等待 Windows 管理员授权超时，尚未提交操作。请处理仍显示的授权弹窗后手动重试。')), invocation.timeoutMs);
    signal?.addEventListener('abort', aborted, { once: true });
    child.stdin.on('error', () => {});
    child.stderr.on('data', () => {});
    child.stdout.on('data', chunk => {
      if (reported) return;
      buffer += chunk.toString('utf8');
      if (buffer.length > 32768) { failure(); return; }
      const newline = buffer.indexOf('\n'); if (newline < 0) return;
      let result; try { result = JSON.parse(buffer.slice(0, newline)); } catch { failure(); return; }
      if (!['launched', 'cancelled', 'failed'].includes(result?.status)) { failure(); return; }
      reported = true; clearTimeout(deadline); signal?.removeEventListener('abort', aborted); resolveLaunch({ result, release });
    });
    child.once('error', failure);
    child.once('close', () => { closed = true; clearTimeout(deadline); signal?.removeEventListener('abort', aborted); finishClose(); if (!reported) failure(); });
  });
}

export async function readElevationDescriptor(file, digest, run = runProcess) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw elevationError('安装会话参数无效。');
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 32768 || (await realpath(file)).toLowerCase() !== resolve(file).toLowerCase()) throw elevationError('安装会话文件不安全。');
  const bytes = await readFile(file);
  if (createHash('sha256').update(bytes).digest('hex') !== digest) throw elevationError('安装会话文件已变化。');
  const value = JSON.parse(bytes);
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['schemaVersion', 'id', 'pipe', 'sid', 'createdAt', 'parentPid', 'stateDir', 'packageRoot', 'packageManifestDigest', 'developmentMode', 'expectedRevision', 'ciphertext'].includes(key))
    || value.schemaVersion !== 1 || !sidPattern.test(value.sid) || !/^[a-f0-9]{32}$/.test(value.id)
    || !/^\\\\\.\\pipe\\qp-tunnel-elevation-[a-f0-9-]{36}$/.test(value.pipe)
    || !Number.isSafeInteger(value.createdAt) || Date.now() - value.createdAt > 180000 || Date.now() < value.createdAt - 1000
    || !Number.isSafeInteger(value.expectedRevision) || value.expectedRevision < 1 || !Number.isSafeInteger(value.parentPid) || value.parentPid < 1
    || typeof value.stateDir !== 'string' || resolve(value.stateDir).toLowerCase() !== dirname(resolve(file)).toLowerCase()
    || typeof value.packageRoot !== 'string' || !isAbsolute(value.packageRoot) || !/^[a-f0-9]{64}$/.test(value.packageManifestDigest)
    || ![null, 'bundle'].includes(value.developmentMode) || typeof value.ciphertext !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value.ciphertext)) throw elevationError('安装授权已过期或格式无效。');
  const identity = await windowsIdentity(run);
  if (!identity.elevated || identity.sid !== value.sid) throw elevationError('请使用当前 Windows 账号确认管理员授权，不支持切换到其他管理员账号。');
  const secret = await protectSession('unprotect', Buffer.from(value.ciphertext, 'base64'), run);
  if (secret.length !== 32) throw elevationError('安装授权无法读取。');
  return { ...value, secret, identity };
}

export async function launchElevatedRuntime({ stateDir, bundle, developmentMode, expectedRevision, sid, run = runProcess, timeoutMs = 120000 }) {
  if (bundle.elevationHelper) {
    const executable = join(bundle.packageRoot, 'payload', 'elevation', 'QP Tunnel.exe');
    for (const [file, expected] of [[executable, bundle.elevationHelper.sha256], [executable + '.config', bundle.elevationHelper.configSha256]]) {
      const info = await lstat(file);
      if (bundle.elevationHelper.executable !== executable || !info.isFile() || info.isSymbolicLink() || info.nlink !== 1
          || (await realpath(file)).toLowerCase() !== file.toLowerCase() || createHash('sha256').update(await readFile(file)).digest('hex') !== expected) {
        throw elevationError('QP Tunnel 授权组件已变化，请重新生成或解压完整运行包。', 503);
      }
    }
  }
  const secret = randomBytes(32), id = randomBytes(16).toString('hex'), pipe = `\\\\.\\pipe\\qp-tunnel-elevation-${randomUUID()}`;
  const descriptor = join(stateDir, `.elevation-${randomUUID()}.json`);
  let server, accepted, rpc, deadline, processWatch, failReady, launchGuard, guardPromise, cleanupPromise, completed = false, expired = false, phase = 'consent';
  const abortLaunch = new AbortController();
  const sockets = new Set();
  const cleanupFile = () => unlink(descriptor).catch(error => { if (error.code !== 'ENOENT') throw error; });
  const stopListening = () => { for (const socket of sockets) socket.destroy(); if (server?.listening) server.close(); };
  try {
    const ciphertext = (await protectSession('protect', secret, run)).toString('base64');
    const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, id, pipe, sid, createdAt: Date.now(), parentPid: process.pid,
      stateDir, packageRoot: bundle.packageRoot, packageManifestDigest: bundle.packageManifestDigest, developmentMode,
      expectedRevision, ciphertext }));
    await writeFile(descriptor, bytes, { flag: 'wx', mode: 0o600 });
    if (await runChecked(secureFileScript, { path: descriptor, sid }, run, 'Windows 授权文件权限设置') !== 'ok') throw elevationError('安装授权文件权限设置失败。', 503);
    const deadlineAt = Date.now() + timeoutMs;
    let rejectStartup;
    const startupFailure = new Promise((resolve, reject) => { rejectStartup = reject; });
    startupFailure.catch(() => {});
    const ready = new Promise((resolveReady, rejectReady) => {
      failReady = error => {
        if (completed || expired) return;
        expired = true; clearTimeout(deadline); stopListening();
        // Revoke the descriptor at expiry, including while RunAs is still pending.
        cleanupPromise = cleanupFile(); cleanupPromise.catch(() => {});
        abortLaunch.abort(error); rejectReady(error); rejectStartup(error);
      };
      deadline = setTimeout(() => failReady(phase === 'consent'
        ? launchError('ELEVATION_CONSENT_TIMEOUT', '等待 Windows 管理员授权超时，尚未提交操作。请处理仍显示的授权弹窗后手动重试。')
        : launchError('ELEVATION_STARTUP_TIMEOUT', '管理员授权已完成，但组件未能及时就绪，尚未提交操作。请等待组件结束后手动重试。')), timeoutMs);
      server = createServer(socket => {
        sockets.add(socket); socket.once('close', () => sockets.delete(socket));
        if (accepted || expired) { socket.destroy(); return; }
        let authenticated = false;
        const timeout = setTimeout(() => { if (!authenticated) socket.destroy(); }, 5000);
        const writer = messages(socket, message => {
          if (expired) { socket.destroy(); return; }
          if (!authenticated) {
            if (message.type !== 'hello' || message.id !== id || !authentic(message.proof, proof(secret, 'worker', id))) { socket.destroy(); return; }
            authenticated = true; phase = 'startup'; clearTimeout(timeout); accepted = socket;
            rpc = runtimeRpc(socket, writer);
            writer({ type: 'accepted', proof: proof(secret, 'parent', id) }); return;
          }
          if (message.type === 'ready') { resolveReady(rpc); }
          else if (message.type === 'startup-error') { failReady(launchError('ELEVATION_START_FAILED', message.message || '管理员会话初始化失败。')); }
          else rpc.receive(message);
        }, () => { clearTimeout(timeout); if (accepted === socket) { rpc?.disconnected(); if (!completed) failReady(launchError('ELEVATION_START_FAILED', '管理员会话启动中断。请重新确认授权。')); } });
      });
      server.once('error', failReady);
    });
    // Observe failures while the user is answering UAC, avoiding a rejected-promise leak.
    ready.catch(() => {});
    await new Promise((resolveListen, rejectListen) => { server.once('error', rejectListen); server.listen(pipe, resolveListen); });
    if (expired) await ready;
    const invocation = launchElevationInvocation({ node: process.execPath, worker: workerFile, helper: bundle.elevationHelper?.executable,
      helperDigest: bundle.elevationHelper?.sha256, configDigest: bundle.elevationHelper?.configSha256, descriptor, digest: createHash('sha256').update(bytes).digest('hex') });
    invocation.timeoutMs = Math.max(1, deadlineAt - Date.now());
    // Readiness may precede the launcher's stdout, but a rejected deadline must
    // immediately end startup rather than waiting for a second independent timer.
    let result;
    if (bundle.elevationHelper && run === runProcess) {
      guardPromise = startGuardedElevation(invocation, { signal: abortLaunch.signal });
      launchGuard = await Promise.race([guardPromise, startupFailure]); result = launchGuard.result;
    } else {
      const launched = await Promise.race([run(invocation), startupFailure]);
      if (launched?.exitCode === 0 && !launched.error && !launched.timedOut && !launched.outputLimited) try { result = JSON.parse(launched.stdout); } catch {}
    }
    if (result?.status === 'cancelled') throw launchError('ELEVATION_CANCELLED', '已取消管理员授权，尚未开始安装。', 409);
    if (result?.status !== 'launched' || !Number.isSafeInteger(result.pid) || result.pid <= 0) throw launchError('ELEVATION_START_FAILED', '无法启动管理员安装会话。请确认 Windows 允许提权后重试。');
    phase = 'startup';
    processWatch = setInterval(() => {
      if (completed) return;
      try { process.kill(result.pid, 0); }
      catch (error) { if (error.code === 'ESRCH') failReady(elevationError('管理员安装进程未能启动。请使用当前 Windows 账号确认授权，不支持切换到其他管理员账号。', 503)); }
    }, 1000);
    const channel = await ready;
    if (expired) await startupFailure;
    completed = true; clearTimeout(deadline);
    channel.sessionId = id;
    await cleanupFile();
    // Stop accepting any additional client. The one authenticated pipe remains reusable.
    server.close();
    return channel;
  } catch (error) {
    failReady?.(error); stopListening();
    throw error;
  } finally {
    clearTimeout(deadline); clearInterval(processWatch); secret.fill(0);
    if (!completed) abortLaunch.abort(launchError('ELEVATION_START_FAILED', '管理员授权会话已结束。'));
    const guard = launchGuard ?? await guardPromise?.catch(() => null);
    await guard?.release(); await cleanupPromise; await cleanupFile();
  }
}

/** Startup-only check: an orphan worker must finish before task recovery is allowed. */
export async function assertElevationIdle(stateDir) {
  if (process.platform !== 'win32') return;
  let unlock;
  try { unlock = await acquireStateLock(join(stateDir, 'elevation-session')); }
  catch (error) {
    if (error.code === 'BOOTSTRAP_LOCKED') throw elevationError('管理员会话仍在结束任务，请稍后重新打开控制台；不会重放正在执行的任务。', 503);
    throw error;
  }
  await unlock();
}

/** Keeps the UI/backend unprivileged; only fixed runtime operations move after explicit UAC. */
export class ElevationRuntime {
  constructor(state, runner, bundle, dependencies = {}) {
    this.state = state; this.runner = runner; this.bundle = bundle; this.dependencies = dependencies;
    this.local = dependencies.localRuntime ?? new RuntimeController(state, runner, bundle, dependencies);
    this.platform = dependencies.platform ?? process.platform;
    this.session = null; this.pending = null; this.current = null; this.closing = false; this.identity = null; this.failure = null;
    this.recovery = null; this.recovered = false; this.recoveryTimer = null; this.stopDisconnectWatch = null; this.authorizedProfileDigest = null; this.retryNeedsIdle = false;
  }
  async initialize() {
    await this.local.initialize();
    if (this.platform === 'win32' && this.bundle) try { this.identity = await (this.dependencies.windowsIdentity ?? windowsIdentity)(); }
    catch { this.failure = '无法确认 Windows 管理员权限，请检查系统 PowerShell。'; }
  }
  elevationStatus() {
    const available = this.platform === 'win32' && Boolean(this.identity) && Boolean(this.bundle?.packageRoot && this.bundle?.packageManifestDigest) && this.dependencies.developmentMode !== 'source';
    return { available, elevated: Boolean(this.identity?.elevated || this.session?.connected), requesting: Boolean(this.pending),
      authorization: this.bundle?.elevationHelper?.authorization ?? { appName: 'Node.js JavaScript Runtime', publisher: 'OpenJS Foundation', development: false },
      session: Boolean(this.session?.connected), ...(this.failure ? { reason: this.failure } : {}) };
  }
  async ensureElevated({ expectedRevision } = {}) {
    if (this.closing) throw elevationError('安装控制台正在关闭。', 503);
    const saved = await this.state.profile();
    if (!saved.profile || saved.revision !== expectedRevision) throw new ConflictError('配置已变化，请重新核对后申请管理员授权。');
    if (this.identity?.elevated || this.session?.connected) return this.elevationStatus();
    if (this.session) throw elevationError('管理员会话已断开，请退出并重新打开控制台后继续。', 503);
    if (!this.elevationStatus().available) throw elevationError(this.failure || '管理员安装需要完整 Windows 运行包，请运行 npm run desktop:bundle 或 npm run dev:bundle。', 503);
    if (this.pending) return this.pending;
    this.pending = (async () => {
      try {
        const snapshot = await this.local.snapshot(saved);
        if (snapshot.status.busy || snapshot.status.managedHere) throw new ConflictError('请等待本机任务结束，并停止临时运行服务后再申请管理员授权。');
        if (this.retryNeedsIdle) await (this.dependencies.assertElevationIdle ?? assertElevationIdle)(this.state.directory);
        this.retryNeedsIdle = true;
        this.session = await (this.dependencies.launchElevatedRuntime ?? launchElevatedRuntime)({ stateDir: this.state.directory, bundle: this.bundle,
          developmentMode: this.dependencies.developmentMode ?? null, expectedRevision, sid: this.identity.sid });
        this.retryNeedsIdle = false;
        this.authorizedProfileDigest = createPlan(saved.profile).profileDigest;
        this.stopDisconnectWatch = this.session.onDisconnect?.(() => { void this.recoverDisconnected().catch(() => {}); });
        // Worker readiness already completed initialization. Status reads are a
        // separate request and must not extend the authorization timeout budget.
        this.failure = null; return { ...this.elevationStatus(), requesting: false };
      } catch (error) { this.failure = error.message; throw error; }
      finally { this.pending = null; }
    })();
    return this.pending;
  }
  recoverDisconnected() {
    if (!this.session || this.session.connected || this.recovered) return Promise.resolve();
    if (this.recovery) return this.recovery;
    this.recovery = (async () => {
      this.failure = '管理员会话已断开，正在等待后台任务结束。';
      try {
        await (this.dependencies.assertElevationIdle ?? assertElevationIdle)(this.state.directory);
        if (!/^[a-f0-9]{32}$/.test(this.session.sessionId || '')) throw elevationError('无法核对管理员任务会话。', 503);
        for (const task of await this.state.tasks()) {
          if (task.kind === 'runtime' && task.elevationSessionId === this.session.sessionId && ['queued', 'running'].includes(task.status)) {
            await this.state.writeTask({ ...task, status: 'interrupted', finishedAt: new Date().toISOString(),
              error: '管理员进程已退出，上次操作结果未知。请重新打开控制台核对后重试，未自动重放。' });
          }
        }
        this.recovered = true;
        this.failure = '管理员会话已断开。未完成任务已保留为中断，请退出并重新打开控制台后核对重试。';
        clearTimeout(this.recoveryTimer);
      } catch {
        // A live lease may belong to a disconnected worker finishing its accepted operation.
        // Unknown lock/storage state also remains busy; never infer that work stopped.
        clearTimeout(this.recoveryTimer);
        this.recoveryTimer = setTimeout(() => { void this.recoverDisconnected().catch(() => {}); }, 500);
        this.recoveryTimer.unref?.();
      }
    })().finally(() => { this.recovery = null; });
    return this.recovery;
  }
  async disconnectedSnapshot(saved) {
    await this.recoverDisconnected();
    const previous = this.current ?? await this.local.snapshot(saved);
    const disabled = capabilities => ({ ...capabilities, available: false, prepare: false, start: false, stop: false, install: false, deploy: false, reason: this.failure });
    return { ...previous, capabilities: disabled(previous.capabilities),
      status: { ...previous.status, phase: 'unknown', busy: !this.recovered, managedHere: false, activeAction: null, error: this.failure },
      service: { ...previous.service, capabilities: disabled(previous.service?.capabilities), status: { ...previous.service?.status, ready: false, state: 'Unknown' } },
      network: { ...previous.network, capabilities: disabled(previous.network?.capabilities), status: { ...previous.network?.status,
        health: { status: 'unknown', checkedAt: null, message: this.failure } } }, elevation: this.elevationStatus() };
  }
  async snapshot(saved) {
    if (this.session && !this.session.connected) return this.disconnectedSnapshot(saved);
    let current;
    try { current = this.session ? await this.session.call('snapshot') : await this.local.snapshot(saved); }
    catch (error) { if (this.session && !this.session.connected) return this.disconnectedSnapshot(saved); throw error; }
    this.current = current;
    return { ...current, elevation: this.elevationStatus() };
  }
  assertProfileChangeAllowed(profile) {
    if (this.pending || this.closing) throw new ConflictError('管理员授权或退出正在进行，请稍后重试。');
    if (!this.session) return this.local.assertProfileChangeAllowed(profile);
    if (!this.session.connected) {
      if (this.recovered && createPlan(profile).profileDigest === this.authorizedProfileDigest) return;
      throw new ConflictError('管理员会话已断开，请先重新打开控制台。');
    }
    if (this.current?.status.busy || this.current?.status.managedHere && createPlan(profile).profileDigest !== this.current.status.profileDigest) throw new ConflictError('本机服务任务执行中或临时服务尚未停止。');
  }
  async saveProfile(profile, expectedRevision) {
    if (this.session && !this.session.connected) throw new ConflictError('管理员会话已断开，请先重新打开控制台后修改配置。');
    this.assertProfileChangeAllowed(profile);
    const result = this.session ? await this.session.call('saveProfile', [profile, expectedRevision]) : await this.local.saveProfile(profile, expectedRevision);
    if (this.session) this.authorizedProfileDigest = createPlan(result.profile).profileDigest;
    return result;
  }
  async submit(action, body) {
    if (this.pending || this.closing) throw new ConflictError('管理员授权或退出正在进行，请稍后重试。');
    if (!this.session) return this.local.submit(action, body);
    const result = await this.session.call('submit', [action, body]); await this.snapshot(); return result;
  }
  async inspectLocal(profile, options) {
    try {
      if (this.pending || this.closing) throw new ConflictError('管理员授权或退出正在进行，请稍后重新检查。');
      if (!this.session) return await (this.dependencies.inspectLocal ?? inspectLocal)(profile, options);
      if (!this.session.connected) throw new ConflictError('管理员会话已断开，请退出并重新打开控制台后检查。');
      const saved = await this.state.profile(), profileDigest = createPlan(profile).profileDigest;
      if (!saved.profile || createPlan(saved.profile).profileDigest !== profileDigest) throw new ConflictError('请保存当前配置后再使用管理员会话检查。');
      // Preflight belongs to the parent's persistent task; the worker performs only a read.
      // Reuse explicit authorization without prompting again or falling back after pipe loss.
      const result = await this.session.call('inspectLocal', [{ expectedRevision: saved.revision, profileDigest }]);
      return { ...result, capabilities: { ...result.capabilities, executionContext: 'authorized-session' } };
    } catch (error) {
      if (error instanceof ConflictError || error.status) {
        error.code = 'TASK_PUBLIC'; error.diagnosticCode = 'LOCAL_PREFLIGHT_AUTHORIZATION';
      }
      throw error;
    }
  }
  clientProfile() { return this.session ? this.session.call('clientProfile') : this.local.clientProfile(); }
  adminAccount() { return this.session ? this.session.call('adminAccount') : this.local.adminAccount(); }
  adminToken(body) { return this.session ? this.session.call('adminToken', [body]) : this.local.adminToken(body); }
  async services() {
    if (this.session) try { return await this.session.call('services'); } catch { /* A lost authorized worker cannot erase the local display history. */ }
    return this.local.services();
  }
  pairing(body) { return this.session ? this.session.call('pairing', [body]) : this.local.pairing(body); }
  serviceTask(id) { return this.session ? this.session.call('serviceTask', [id]) : this.local.serviceTask(id); }
  saveServices(body) { return this.session ? this.session.call('saveServices', [body]) : this.local.saveServices(body); }
  upgradeGateway(body) { return this.session ? this.session.call('upgradeGateway', [body]) : this.local.upgradeGateway(body); }
  async resetAdminPassword(body) {
    try { return this.session ? await this.session.call('resetAdminPassword', [body]) : await this.local.resetAdminPassword(body); }
    finally { if (body && typeof body === 'object') body.password = ''; }
  }
  async diagnostics() {
    // Reuse an explicitly authorized session. Exporting never starts UAC or another connection.
    if (this.session?.connected) {
      try { return await this.session.call('diagnostics'); }
      catch { /* The local collector reports protected files as unavailable when the worker is gone. */ }
    }
    return this.local.diagnostics();
  }
  beginClose() { this.closing = true; this.local.beginClose(); if (this.session?.connected) void this.session.call('beginClose').catch(() => {}); }
  async close() {
    this.closing = true;
    if (this.pending) await this.pending.catch(() => {});
    this.stopDisconnectWatch?.();
    clearTimeout(this.recoveryTimer);
    if (this.recovery) await this.recovery;
    clearTimeout(this.recoveryTimer);
    if (this.session?.connected) { try { await this.session.call('close'); } finally { this.session.disconnect(); } }
    await this.local.close();
  }
}
