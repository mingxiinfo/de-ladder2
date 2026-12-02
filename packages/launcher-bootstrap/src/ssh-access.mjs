import { mkdir, readFile, writeFile, lstat, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { ConflictError } from './state.mjs';

export class SshAccess {
  constructor(state, runtime, { probe } = {}) { this.state = state; this.runtime = runtime; this.probe = probe; }
  async saved(body, fields) {
    if (Object.keys(body).some(key => !fields.includes(key)) || !Number.isSafeInteger(body.expectedRevision)) throw Object.assign(new Error('SSH 请求格式无效。'), { status: 400 });
    const saved = await this.state.profile();
    if (!saved.profile || saved.revision !== body.expectedRevision) throw new ConflictError('配置已变化，请保存后重新检查服务器。');
    return saved;
  }
  async inspect(body) {
    const saved = await this.saved(body, ['expectedRevision']);
    const probe = this.probe || (await import('../../launcher-runtime/src/ssh-transport.mjs')).probeSshHost;
    const { publicKey, ...result } = await probe(saved.profile);
    return { ...result, revision: saved.revision };
  }
  async trust(body) {
    const saved = await this.saved(body, ['expectedRevision', 'fingerprint']);
    if (typeof body.fingerprint !== 'string' || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(body.fingerprint)) throw Object.assign(new Error('SSH 指纹格式无效。'), { status: 400 });
    const { probeSshHost, sshHostName } = await import('../../launcher-runtime/src/ssh-transport.mjs');
    const result = await (this.probe || probeSshHost)(saved.profile);
    if (result.fingerprint !== body.fingerprint || result.revoked || result.changed) throw new ConflictError('服务器身份与已有记录不同。请核对服务器指纹，不会覆盖旧的信任记录。');
    if (result.trusted) return { ...saved, trusted: true, fingerprint: result.fingerprint };
    const directory = join(this.state.directory, 'known-hosts');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(directory)).toLowerCase() !== resolve(directory).toLowerCase()) throw new ConflictError('SSH 信任目录不是普通本机目录。');
    const ssh = saved.profile.domestic.ssh, name = sshHostName(ssh);
    const key = createHash('sha256').update(`${name}\n${result.fingerprint}`).digest('hex');
    const file = join(directory, `${key}.txt`), content = `${name} ${result.algorithm} ${result.publicKey}\n`;
    try { await writeFile(file, content, { flag: 'wx', mode: 0o600 }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = await lstat(file);
      if (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1 || await readFile(file, 'utf8') !== content) throw new ConflictError('SSH 主机记录与本次确认不一致。');
    }
    const profile = structuredClone(saved.profile); profile.domestic.ssh.knownHostsFile = file;
    const updated = await this.runtime.saveProfile(profile, saved.revision);
    return { ...updated, trusted: true, fingerprint: result.fingerprint };
  }
}
