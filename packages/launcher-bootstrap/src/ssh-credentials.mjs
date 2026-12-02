import { mkdir, lstat, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { runProcess } from './preflight.mjs';

const provider = 'windows-dpapi';
const publicError = (message, status = 409) => Object.assign(new Error(message), { status });
const unavailable = '当前系统暂未接入安全密码存储；SSH 密码仅供本次操作使用。';
const failed = '无法使用 Windows 安全密码存储。请重新输入密码，或清除已保存密码后重试。';
const base64 = value => typeof value === 'string' && value.length > 0 && value.length <= 16384
  && /^[A-Za-z0-9+/]+={0,2}$/.test(value) && Buffer.from(value, 'base64').toString('base64') === value;

// CurrentUser deliberately excludes LocalMachine: another Windows account must not
// decrypt this credential. The fixed script receives all values over stdin only.
// https://learn.microsoft.com/en-us/dotnet/api/system.security.cryptography.dataprotectionscope
const script = `$ErrorActionPreference='Stop'
$env:PSModulePath=[IO.Path]::Combine($PSHOME,'Modules')
$ProgressPreference='SilentlyContinue'
try {
  Add-Type -AssemblyName System.Security
  $value=[Console]::In.ReadToEnd()|ConvertFrom-Json
  $entropy=[Text.Encoding]::UTF8.GetBytes([string]$value.entropy)
  $scope=[Security.Cryptography.DataProtectionScope]::CurrentUser
  if($value.action -eq 'probe') {
    $plain=[Text.Encoding]::UTF8.GetBytes('qp-tunnel-credential-probe')
    $cipher=[Security.Cryptography.ProtectedData]::Protect($plain,$entropy,$scope)
    $back=[Security.Cryptography.ProtectedData]::Unprotect($cipher,$entropy,$scope)
    if([Convert]::ToBase64String($plain) -ne [Convert]::ToBase64String($back)){throw 'probe-failed'}
    [Console]::Out.Write('ok')
  } elseif($value.action -eq 'protect') {
    $plain=[Convert]::FromBase64String([string]$value.data)
    $cipher=[Security.Cryptography.ProtectedData]::Protect($plain,$entropy,$scope)
    [Console]::Out.Write([Convert]::ToBase64String($cipher))
  } elseif($value.action -eq 'unprotect') {
    $cipher=[Convert]::FromBase64String([string]$value.data)
    $plain=[Security.Cryptography.ProtectedData]::Unprotect($cipher,$entropy,$scope)
    [Console]::Out.Write([Convert]::ToBase64String($plain))
  } else {throw 'invalid-action'}
} catch {
  [Console]::Error.WriteLine('credential-protection-failed')
  exit 1
} finally {
  if($plain){[Array]::Clear($plain,0,$plain.Length)}
  if($back){[Array]::Clear($back,0,$back.Length)}
  if($value){$value.data=''}
}
`;
const encodedScript = Buffer.from(script, 'utf16le').toString('base64');
let processAvailability;

function target(profile) {
  const ssh = profile?.domestic?.ssh;
  if (typeof profile?.deploymentId !== 'string' || !/^[a-z][a-z0-9-]{0,62}$/.test(profile.deploymentId)
    || !ssh || typeof ssh.host !== 'string' || !ssh.host || ssh.host.length > 253 || /[\s\x00-\x1f\x7f]/.test(ssh.host)
    || !Number.isInteger(ssh.port) || ssh.port < 1 || ssh.port > 65535
    || typeof ssh.user !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/.test(ssh.user)) {
    throw publicError('请先保存有效的公网服务器配置。', 422);
  }
  return createHash('sha256').update(JSON.stringify(['qp-tunnel:ssh:v1', profile.deploymentId,
    ssh.host.toLowerCase().replace(/\.$/, ''), ssh.port, ssh.user])).digest('hex');
}
function validPassword(password) {
  return typeof password === 'string' && password.length > 0 && password.length <= 1024 && !password.includes('\0');
}

/** Stores only OS-protected ciphertext; profile/setup/task records never receive credentials. */
export class SshCredentials {
  #queue = Promise.resolve();
  #availability;
  constructor(directory, { platform = process.platform, run = runProcess } = {}) {
    this.directory = resolve(directory); this.file = join(this.directory, 'ssh-credential.json');
    this.platform = platform; this.run = run;
  }
  #serialize(action) {
    const pending = this.#queue.then(action); this.#queue = pending.catch(() => {}); return pending;
  }
  async #operate(action, entropy, data = '') {
    const invocation = { command: join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedScript], shell: false,
      input: JSON.stringify({ action, entropy: 'qp-tunnel:ssh:v1:' + entropy, data }), timeoutMs: 10000, maxOutputBytes: 32768 };
    try {
      const result = await this.run(invocation);
      if (!result || result.exitCode !== 0 || result.error || result.timedOut || result.outputLimited) throw publicError(failed);
      const output = result.stdout.trim();
      if (action === 'probe' ? output !== 'ok' : !base64(output)) throw publicError(failed);
      return output;
    } catch { throw publicError(failed); }
    finally { invocation.input = ''; }
  }
  async #available() {
    if (!this.#availability) {
      const probe = () => this.#operate('probe', 'capability').then(() => true, () => false);
      this.#availability = this.platform !== 'win32' ? Promise.resolve(false)
        : this.run === runProcess ? (processAvailability ??= probe()) : probe();
    }
    return this.#availability;
  }
  async #directory() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const info = await lstat(this.directory), actual = await realpath(this.directory);
    const same = this.platform === 'win32' ? actual.toLowerCase() === this.directory.toLowerCase() : actual === this.directory;
    if (!info.isDirectory() || info.isSymbolicLink() || !same) throw publicError('密码存储目录不是普通本机目录，未执行写入。');
  }
  async #fileInfo() {
    await this.#directory();
    let info;
    try { info = await lstat(this.file); } catch (error) { if (error.code === 'ENOENT') return null; throw publicError(failed); }
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw publicError('密码存储文件不安全，未读取、覆盖或删除。');
    return info;
  }
  async #record() {
    const info = await this.#fileInfo();
    if (!info) return null;
    if (info.size > 32768) throw publicError('已保存密码的文件损坏，请清除后重新保存。');
    let record;
    try { record = JSON.parse(await readFile(this.file, 'utf8')); } catch { throw publicError('已保存密码的文件损坏，请清除后重新保存。'); }
    if (!record || typeof record !== 'object' || Array.isArray(record)
      || Object.keys(record).some(key => !['schemaVersion', 'provider', 'targetDigest', 'ciphertext', 'updatedAt'].includes(key))
      || record.schemaVersion !== 1 || record.provider !== provider || !/^[a-f0-9]{64}$/.test(record.targetDigest)
      || !base64(record.ciphertext) || typeof record.updatedAt !== 'string' || !Number.isFinite(Date.parse(record.updatedAt))) {
      throw publicError('已保存密码的文件损坏，请清除后重新保存。');
    }
    return record;
  }
  status(profile) {
    return this.#serialize(async () => {
      const available = await this.#available();
      const result = { available, saved: false, clearable: false, provider: this.platform === 'win32' ? provider : 'none' };
      try { result.clearable = Boolean(await this.#fileInfo()); }
      catch (error) { return { ...result, reason: error.message }; }
      if (!available) return { ...result, reason: this.platform === 'win32' ? failed : unavailable };
      if (!profile) return result;
      try { const record = await this.#record(); return { ...result, saved: record?.targetDigest === target(profile) }; }
      catch (error) { return { ...result, reason: error.message }; }
    });
  }
  save(profile, password) {
    return this.#serialize(async () => {
      if (!validPassword(password)) throw publicError('SSH 密码格式无效。', 422);
      const targetDigest = target(profile);
      if (!await this.#available()) throw publicError(this.platform === 'win32' ? failed : unavailable);
      await this.#record();
      const bytes = Buffer.from(password, 'utf8');
      let ciphertext;
      try { ciphertext = await this.#operate('protect', targetDigest, bytes.toString('base64')); } finally { bytes.fill(0); }
      const record = { schemaVersion: 1, provider, targetDigest, ciphertext, updatedAt: new Date().toISOString() };
      const temporary = `${this.file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(record) + '\n', { flag: 'wx', mode: 0o600 });
        for (let attempt = 0; ; attempt++) {
          try { await rename(temporary, this.file); break; }
          catch (error) {
            if (this.platform !== 'win32' || !['EBUSY', 'EPERM', 'EACCES'].includes(error.code) || attempt >= 3) throw error;
            await delay((attempt + 1) * 10);
          }
        }
      } catch { throw publicError('SSH 密码未能安全保存，请检查本机状态目录。'); }
      finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw publicError('密码临时文件清理失败，请检查本机状态目录。'); }); }
      return { available: true, saved: true, clearable: true, provider };
    });
  }
  read(profile) {
    return this.#serialize(async () => {
      const targetDigest = target(profile);
      if (!await this.#available()) return null;
      const record = await this.#record();
      if (!record || record.targetDigest !== targetDigest) return null;
      const encoded = await this.#operate('unprotect', targetDigest, record.ciphertext), bytes = Buffer.from(encoded, 'base64');
      try {
        const password = bytes.toString('utf8');
        if (!validPassword(password)) throw publicError(failed);
        return password;
      } finally { bytes.fill(0); }
    });
  }
  clear() {
    return this.#serialize(async () => {
      try {
        if (await this.#fileInfo()) await unlink(this.file);
      } catch (error) { if (error.code !== 'ENOENT') throw error.status ? error : publicError('无法清除已保存密码，请检查本机状态目录。'); }
      return { available: await this.#available(), saved: false, clearable: false, provider: this.platform === 'win32' ? provider : 'none' };
    });
  }
  async close() { await this.#queue; }
}
