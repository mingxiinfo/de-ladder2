import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readFile, lstat, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createRequire } from 'node:module';
import { validateProfile } from '../../launcher-bootstrap/src/profile.mjs';

const require = createRequire(import.meta.url);
const { Client } = require('ssh2');
const publicError = message => Object.assign(new Error(message), { status: 422, code: 'SSH_PUBLIC' });
const algorithms = { serverHostKey: ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'rsa-sha2-512', 'rsa-sha2-256'] };
export const sshFingerprint = key => `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
export const sshHostName = ssh => ssh.port === 22 ? ssh.host : `[${ssh.host}]:${ssh.port}`;
function checkedSsh(profile) {
  const result = validateProfile(profile);
  if (!result.valid) throw publicError('服务器配置无效，请检查地址、端口和用户名。');
  return result.profile.domestic.ssh;
}
function keyType(key) {
  if (!Buffer.isBuffer(key) || key.length < 8 || key.length > 16384) throw publicError('服务器返回的 SSH 主机密钥无效。');
  const size = key.readUInt32BE(0), type = key.subarray(4, 4 + size).toString();
  if (size > key.length - 4 || !/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521))$/.test(type)) throw publicError('不支持服务器的 SSH 主机密钥类型。');
  return type;
}
function same(left, right) { return left.length === right.length && timingSafeEqual(left, right); }
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
function hostMatches(pattern, host) {
  if (pattern.startsWith('|1|')) {
    const [, version, salt, digest] = pattern.split('|');
    if (version !== '1' || !salt || !digest) return false;
    return same(createHmac('sha1', Buffer.from(salt, 'base64')).update(host).digest(), Buffer.from(digest, 'base64'));
  }
  // An exact host entry is sufficient for GUI enrollment. Wildcard/CA policy
  // stays with OpenSSH; this path never broadens it into a password trust pin.
  return pattern.toLowerCase() === host.toLowerCase();
}
function revokedHostMatches(patterns, host) {
  let match = false;
  for (const raw of patterns.split(',')) {
    const negate = raw.startsWith('!'), pattern = negate ? raw.slice(1) : raw;
    const found = pattern.startsWith('|1|') ? hostMatches(pattern, host)
      : new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i').test(host);
    if (found && negate) return false;
    if (found) match = true;
  }
  return match;
}
function hostAlgorithms(trusted) {
  const preferred = new Set(trusted.keys.flatMap(key => keyType(key) === 'ssh-rsa' ? ['rsa-sha2-512', 'rsa-sha2-256'] : [keyType(key)]));
  return { serverHostKey: [...algorithms.serverHostKey.filter(name => preferred.has(name)), ...algorithms.serverHostKey.filter(name => !preferred.has(name))] };
}
export async function trustedSshKeys(profile) {
  const ssh = checkedSsh(profile), name = sshHostName(ssh);
  const files = ssh.knownHostsFile ? [ssh.knownHostsFile] : [join(homedir(), '.ssh', 'known_hosts'), process.platform === 'win32' ? join(process.env.ProgramData || 'C:\\ProgramData', 'ssh', 'ssh_known_hosts') : '/etc/ssh/ssh_known_hosts'];
  const keys = [], revoked = [];
  for (const file of files) {
    let info;
    try { info = await lstat(file); } catch (error) { if (error.code === 'ENOENT') continue; throw publicError('无法读取 SSH 主机记录。'); }
    if (!info.isFile() || info.isSymbolicLink() || info.size > 2 * 1024 * 1024 || !samePath(await realpath(file), resolve(file))) throw publicError('SSH 主机记录路径不安全或文件过大。');
    for (const line of (await readFile(file, 'utf8')).split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/); if (!parts[0] || parts[0].startsWith('#')) continue;
      const marker = parts[0].startsWith('@') ? parts.shift() : '';
      const [hosts, type, encoded] = parts;
      if (!hosts || !encoded || marker === '@cert-authority') continue;
      const list=hosts.split(',');
      const pinned=list.some(item=>!item.startsWith('!')&&hostMatches(item,name))&&!list.some(item=>item.startsWith('!')&&revokedHostMatches(item.slice(1),name));
      if (!(marker === '@revoked' ? revokedHostMatches(hosts, name) : pinned)) continue;
      const key = Buffer.from(encoded, 'base64');
      try { if (keyType(key) !== type) continue; } catch { continue; }
      if (marker === '@revoked') revoked.push(key); else if (!marker) keys.push(key);
    }
  }
  return { keys, revoked };
}

/** KEX only: reject before authentication, and never execute a remote command. */
export async function probeSshHost(profile, { timeoutMs = 10000, ClientClass = Client } = {}) {
  const ssh = checkedSsh(profile), trusted = await trustedSshKeys(profile);
  return new Promise((resolveProbe, reject) => {
    const client = new ClientClass(); let finished = false, observation;
    const finish = (error, value) => { if (finished) return; finished = true; clearTimeout(timer); client.destroy(); error ? reject(error) : resolveProbe(value); };
    const timer = setTimeout(() => finish(publicError('连接服务器超时，请检查公网地址、SSH 端口和防火墙。')), timeoutMs);
    client.on('error', () => observation ? finish(null, observation) : finish(publicError('无法读取服务器身份，请检查公网地址和 SSH 端口。')));
    client.on('close', () => finish(publicError('服务器在身份校验前断开连接。')));
    try { client.connect({ host: ssh.host, port: ssh.port, username: ssh.user, readyTimeout: timeoutMs, algorithms: hostAlgorithms(trusted), authHandler: () => false,
      hostVerifier: key => {
        try {
          const algorithm = keyType(key), fingerprint = sshFingerprint(key);
          const revoked = trusted.revoked.some(item => same(item, key));
          const isTrusted = !revoked && trusted.keys.some(item => same(item, key));
          // Finish outside the protocol callback so SSH can reject the key first.
          observation = { host: ssh.host, port: ssh.port, algorithm, fingerprint, trusted: isTrusted,
            changed: !isTrusted && trusted.keys.length > 0, revoked, publicKey: key.toString('base64') };
          queueMicrotask(() => finish(null, observation));
          return false;
        } catch (error) { queueMicrotask(() => finish(error)); return false; }
      } });
    } catch { finish(publicError('无法连接服务器。')); }
  });
}

/** Fixed sh -s transport. Secrets live only in this invocation, never argv/env/files. */
export async function runPasswordSsh(profile, invocation, password, { ClientClass = Client } = {}) {
  const ssh = checkedSsh(profile), trusted = await trustedSshKeys(profile);
  if (typeof password !== 'string' || !password.length || password.length > 1024 || password.includes('\0')) throw publicError('请输入 SSH 登录密码。');
  if (!trusted.keys.length) throw publicError('请先确认并信任服务器的 SSH 指纹。');
  const { input = '', timeoutMs = 15000, maxOutputBytes = 65536, signal } = invocation;
  return new Promise(resolveRun => {
    const client = new ClientClass(); let finished = false, stdout = '', stderr = '', size = 0;
    const finish = extra => { if (finished) return; finished = true; password = ''; clearTimeout(timer); signal?.removeEventListener('abort', abort); client.destroy(); resolveRun({ exitCode: null, stdout, stderr, ...extra }); };
    const abort = () => finish({ aborted: true });
    const timer = setTimeout(() => finish({ timedOut: true }), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) { abort(); return; }
    const collect = target => chunk => { const available = Math.max(0, maxOutputBytes - size); size += chunk.length;
      if (target === 'stdout') stdout += chunk.subarray(0, available).toString(); else stderr += chunk.subarray(0, available).toString();
      if (size > maxOutputBytes) finish({ outputLimited: true }); };
    client.on('error', error => finish({ error: error.level === 'client-authentication' ? 'authentication-failed' : 'ssh-failed' }));
    client.on('close', () => finish({ error: 'connection-closed' }));
    client.on('ready', () => {
      password = '';
      client.exec('sh -s', { pty: false }, (error, stream) => {
        if (finished) { stream?.close(); return; }
        if (error) { finish({ error: 'exec-failed' }); return; }
        stream.on('data', collect('stdout')); stream.stderr.on('data', collect('stderr'));
        stream.on('error', () => finish({ error: 'channel-failed' }));
        stream.on('close', code => finish({ exitCode: Number.isInteger(code) ? code : null }));
        stream.end(input);
      });
    });
    try { client.connect({ host: ssh.host, port: ssh.port, username: ssh.user, password, authHandler: ['password'], tryKeyboard: false,
      readyTimeout: Math.min(timeoutMs, 15000), keepaliveInterval: 5000, keepaliveCountMax: 2, algorithms: hostAlgorithms(trusted),
      hostVerifier: key => !trusted.revoked.some(item => same(item, key)) && trusted.keys.some(item => same(item, key)) });
    } catch { finish({ error: 'connect-failed' }); }
  });
}
