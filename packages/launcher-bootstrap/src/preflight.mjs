import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isIP } from 'node:net';

const OS_NAMES = { win32: 'windows', linux: 'linux', darwin: 'macos' };
const TOOLS = ['ssh', 'tar', 'psql', 'wg', 'coredns', 'nginx'];
const BAD_TEXT = /[\u0000-\u001f\u007f]/;

function check(id, status, message, details) {
  return { id, status, message, ...(details === undefined ? {} : { details }) };
}

function report(checks, capabilities = {}) {
  const status = checks.some(c => c.status === 'blocked') ? 'blocked'
    : checks.some(c => c.status === 'warning') ? 'warning' : 'passed';
  return { status, checks, capabilities: { installationImplemented: false, ...capabilities } };
}

function validPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function validHost(host) {
  if (typeof host !== 'string' || host.length > 253 || !host.length) return false;
  if (isIP(host)) return true;
  if (/^[\d.]+$/.test(host)) return false;
  return host.split('.').every(label => /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label));
}

function validateSsh(profile) {
  const ssh = profile?.domestic?.ssh;
  if (profile?.domestic?.os !== 'linux') throw new Error('Domestic 必须是 Linux。');
  if (!ssh || !validHost(ssh.host)) throw new Error('SSH host 必须是 IP 或合法 DNS 名称，不能包含命令或选项。');
  if (!validPort(ssh.port)) throw new Error('SSH port 必须是 1–65535 的整数。');
  if (typeof ssh.user !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/.test(ssh.user)) {
    throw new Error('SSH user 不是合法的 Linux 用户名。');
  }
  for (const key of ['identityFile', 'knownHostsFile']) {
    if (ssh[key] != null && (typeof ssh[key] !== 'string' || BAD_TEXT.test(ssh[key]))) {
      throw new Error(`SSH ${key} 必须是无控制字符的文件路径。`);
    }
  }
  return ssh;
}

export function expectedPorts(profile, side) {
  if (side === 'domestic') {
    if (!validPort(profile?.network?.endpoint?.port)) throw new Error('隧道 endpoint.port 无效。');
    const url = new URL(profile?.access?.publicBaseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('公网入口必须是无凭据的 HTTP(S) URL。');
    return [
      { name: 'wireguard', protocol: 'udp', port: profile.network.endpoint.port },
      ...(profile.network.site?.driver === 'openvpn' ? [{ name: 'openvpn', protocol: profile.network.site.transport, port: profile.network.site.port }] : []),
      { name: 'public-http', protocol: 'tcp', port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)) },
      ...(profile.access.tls?.mode === 'letsencrypt' ? [{ name: 'certificate-http', protocol: 'tcp', port: 80 }] : []),
    ];
  }
  const p = profile?.internal?.ports;
  const rows = [
    { name: 'api', protocol: 'tcp', port: p?.api, addresses:['127.0.0.1'] },
    { name: 'identity', protocol: 'tcp', port: p?.identity, addresses:['127.0.0.1',profile.network?.internalAddress] },
    { name: 'dns-tcp', protocol: 'tcp', port: p?.dns, addresses:[profile.network?.internalAddress] },
    { name: 'dns-udp', protocol: 'udp', port: p?.dns, addresses:[profile.network?.internalAddress] },
    { name: 'postgres', protocol: 'tcp', port: profile?.internal?.database?.port, addresses:['127.0.0.1'] },
  ];
  if (rows.some(row => !validPort(row.port))) throw new Error('Internal 服务端口必须是 1–65535 的整数。');
  if (new Set(rows.map(row => `${row.protocol}:${row.port}`)).size !== rows.length) throw new Error('Internal 服务端口互相冲突。');
  return rows;
}

// No profile values are interpolated into this remote script. It only reads host facts.
export const DOMESTIC_INSPECTION_SCRIPT = `set -eu
LC_ALL=C
export LC_ALL
printf 'MX_PREFLIGHT_V1\\n'
printf 'os|%s\\n' "$(uname -s)"
printf 'uid|%s\\n' "$(id -u)"
if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then printf 'systemd|yes\\n'; else printf 'systemd|no\\n'; fi
manager=none
for name in apt-get dnf yum; do if command -v "$name" >/dev/null 2>&1; then manager="$name"; break; fi; done
printf 'package-manager|%s\\n' "$manager"
for name in tar wg nginx docker psql sudo; do
  if command -v "$name" >/dev/null 2>&1; then printf 'tool|%s|yes\\n' "$name"; else printf 'tool|%s|no\\n' "$name"; fi
done
if command -v ss >/dev/null 2>&1; then
  printf 'ports|ss\\n'
  ss -H -lntu
elif command -v netstat >/dev/null 2>&1; then
  printf 'ports|netstat\\n'
  netstat -lntu
else
  printf 'ports|unavailable\\n'
fi
printf 'ports-end\\nMX_PREFLIGHT_END\\n'
`;

/** Pure construction: shell:false and a fixed remote command; never reads credentials. */
export function buildSshInvocation(profile, { sshPath = 'ssh', platform = process.platform } = {}) {
  const ssh = validateSsh(profile);
  // Git/MSYS OpenSSH opens /dev/null; native Windows OpenSSH opens NUL.
  const msysSsh = /[\\/]usr[\\/]bin[\\/]ssh(?:\.exe)?$/i.test(sshPath);
  const args = ['-F', platform === 'win32' && !msysSsh ? 'NUL' : '/dev/null', '-T'];
  const options = [
    'BatchMode=yes', 'StrictHostKeyChecking=yes', 'UpdateHostKeys=no',
    'PasswordAuthentication=no', 'KbdInteractiveAuthentication=no', 'NumberOfPasswordPrompts=0',
    'PreferredAuthentications=publickey', 'ClearAllForwardings=yes', 'ForwardAgent=no',
    'ForwardX11=no', 'ForwardX11Trusted=no', 'PermitLocalCommand=no', 'LocalCommand=none',
    'ProxyCommand=none', 'ProxyJump=none', 'ControlMaster=no', 'ControlPath=none',
    'ControlPersist=no', 'Tunnel=no', 'RequestTTY=no', 'CanonicalizeHostname=no',
    'RemoteCommand=none', 'ConnectionAttempts=1', 'ConnectTimeout=10',
    'ServerAliveInterval=5', 'ServerAliveCountMax=1', 'LogLevel=ERROR',
  ];
  if (ssh.knownHostsFile) {
    // OpenSSH parses -o values itself, including quotes around paths with spaces.
    const quoted = ssh.knownHostsFile.replaceAll('\\', '/').replaceAll('"', '\\"');
    options.push(`UserKnownHostsFile="${quoted}"`);
  }
  for (const option of options) args.push('-o', option);
  if (ssh.identityFile) args.push('-o', 'IdentitiesOnly=yes', '-i', ssh.identityFile);
  args.push('-p', String(ssh.port), '-l', ssh.user, '--', ssh.host, 'sh', '-s');
  return { command: sshPath, args, input: DOMESTIC_INSPECTION_SCRIPT, timeoutMs: 15000, maxOutputBytes: 65536, shell: false };
}

/** Bounded process runner, shared by local read-only probes and explicit SSH inspection. */
export function runProcess({ command, args = [], input = '', timeoutMs = 10000, maxOutputBytes = 65536 }) {
  return new Promise(resolve => {
    let child;
    let stdout = '', stderr = '', bytes = 0, timedOut = false, outputLimited = false, error;
    try { child = spawn(command, args, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (cause) { resolve({ exitCode: null, stdout, stderr, error: cause.code || 'spawn-failed', timedOut, outputLimited }); return; }
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    const collect = stream => chunk => {
      const remaining = Math.max(0, maxOutputBytes - bytes);
      const kept = chunk.subarray(0, remaining).toString('utf8');
      if (stream === 'stdout') stdout += kept; else stderr += kept;
      bytes += chunk.length;
      if (bytes > maxOutputBytes) { outputLimited = true; child.kill('SIGKILL'); }
    };
    child.stdout.on('data', collect('stdout'));
    child.stderr.on('data', collect('stderr'));
    child.on('error', cause => { error = cause.code || 'spawn-failed'; });
    child.stdin.on('error', () => {}); // A failed SSH handshake may close stdin first.
    child.on('close', exitCode => {
      clearTimeout(timer);
      resolve({ exitCode, stdout, stderr, timedOut, outputLimited, ...(error ? { error } : {}) });
    });
    child.stdin.end(input);
  });
}

async function executable(file) {
  try { return (await stat(file)).isFile() && (await access(file, constants.X_OK), true); } catch { return false; }
}

export async function findTool(name, { platform = process.platform, env = process.env } = {}) {
  const win = platform === 'win32';
  const candidates = [];
  if (win && name === 'ssh') {
    candidates.push(path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe'));
    for (const base of new Set([env.ProgramFiles, env.ProgramW6432, 'C:\\Program Files'].filter(Boolean))) {
      candidates.push(path.win32.join(base, 'Git', 'usr', 'bin', 'ssh.exe'));
    }
    if (env.LOCALAPPDATA) candidates.push(path.win32.join(env.LOCALAPPDATA, 'Programs', 'Git', 'usr', 'bin', 'ssh.exe'));
  }
  const join = win ? path.win32.join : path.posix.join;
  for (const dir of (env.PATH || env.Path || '').split(win ? ';' : ':').filter(Boolean)) {
    candidates.push(join(dir.replace(/^"|"$/g, ''), win ? `${name}.exe` : name));
  }
  for (const candidate of candidates) if (await executable(candidate)) return candidate;
  return null;
}

export function parseListeners(text, format, {details=false}={}) {
  const listeners = [];
  for (const line of text.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    const protocol = /^tcp/i.test(fields[0]) ? 'tcp' : /^udp/i.test(fields[0]) ? 'udp' : null;
    if (!protocol) continue;
    const address = fields[format === 'ss' ? 4 : format === 'windows' ? 1 : 3];
    if (protocol === 'tcp' && format !== 'ss' && !fields.some(f => /^LISTEN(?:ING)?$/i.test(f))) continue;
    const match = address?.match(/[:.](\d+)$/);
    if (match && validPort(Number(match[1]))) {
      const host=address.slice(0,-match[0].length).replace(/^\[|\]$/g,'');
      const pid=format==='windows'&&/^\d+$/.test(fields.at(-1))?Number(fields.at(-1)):undefined;
      listeners.push({protocol,port:Number(match[1]),...(details?{address:host,...(Number.isSafeInteger(pid)&&pid>0?{pid}:{})}:{})});
    }
  }
  return listeners;
}

export function listenerSnapshot(result, format, options) {
  if (!result || result.exitCode !== 0 || result.error || result.timedOut || result.outputLimited) return null;
  const rows = result.stdout.split(/\r?\n/).filter(line => line.trim());
  // Windows netstat headings use the system language/code page. Protocol and
  // LISTENING tokens are stable; no need to decode or match a translated heading.
  if (format === 'windows' && !rows.some(line => /^\s*(?:TCP|UDP)\s/i.test(line))) return null;
  // A failed or unexpected command must not turn into an apparently empty listener list.
  for (const line of rows) {
    if (format === 'windows' && !/^\s*(?:TCP|UDP)\s/i.test(line)) continue;
    if (/^\s*(Active (?:Internet |Connections)|Proto\b|Netid\b)/i.test(line)) continue;
    if (!/^\s*(tcp|udp)/i.test(line)) return null;
    if (/^\s*tcp/i.test(line) && format !== 'ss' && !/\bLISTEN(?:ING)?\b/i.test(line)) continue;
    if (!parseListeners(line, format).length) return null;
  }
  return parseListeners(result.stdout, format,options);
}

export function listenerConflicts(listener,required){
  if(listener.protocol!==required.protocol||listener.port!==required.port)return false;
  const bound=listener.address?.toLowerCase();
  if(!required.addresses?.length||!bound||['*','0.0.0.0','::'].includes(bound))return true;
  if(!isIP(bound))return true;
  return required.addresses.some(address=>address.toLowerCase()===bound||bound===`::ffff:${address.toLowerCase()}`);
}
export function conflictDescription(listener){
  return `${listener.protocol.toUpperCase()} ${listener.port}${listener.address?`（${listener.address}${listener.pid?`，PID ${listener.pid}`:''}）`:''}`;
}

async function inspectDataPath(dataDir) {
  if (typeof dataDir !== 'string' || BAD_TEXT.test(dataDir) || !path.isAbsolute(dataDir)) return { ok: false, reason: '数据目录必须是当前平台的绝对路径。' };
  if (/^[\\/]{2}/.test(dataDir)) return { ok: false, reason: '当前只检查本机数据目录，不检查网络共享路径。' };
  let current = dataDir;
  try {
    while (true) {
      try {
        const stat = await lstat(current);
        if (!stat.isDirectory()) return { ok: false, reason: '数据目录或其已有父路径不是目录（符号链接需显式核对）。' };
        await access(current, constants.R_OK | constants.W_OK);
        return { ok: true, exists: current === dataDir, ancestor: current };
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        const parent = path.dirname(current);
        if (parent === current) throw error;
        current = parent;
      }
    }
  } catch (error) {
    return { ok: false, reason: ['EACCES', 'EPERM'].includes(error.code)
      ? '数据目录访问被拒绝。请确认管理员授权后重试；已有数据和目录权限未更改。'
      : '无法检查数据目录或其父目录。请核对目录是否存在且可访问。' };
  }
}

async function localSnapshot(profile) {
  const tools = Object.fromEntries(await Promise.all([...TOOLS, 'systemctl', 'launchctl', 'sc', 'docker', 'ss', 'netstat'].map(async name => [name, await findTool(name)])));
  const format = process.platform === 'linux' && tools.ss ? 'ss' : process.platform === 'win32' ? 'windows' : 'netstat';
  // This probe can run in the explicitly authorized Windows worker. Never run
  // a same-named executable discovered in the user's inherited PATH there.
  const command = process.platform === 'win32'
    ? path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'netstat.exe')
    : format === 'ss' ? tools.ss : tools.netstat;
  const args = format === 'ss' ? ['-H', '-lntu'] : format === 'windows' ? ['-ano'] : process.platform === 'linux' ? ['-lntu'] : ['-an'];
  let listeners;
  if (command && process.platform === 'darwin') {
    const results = await Promise.all(['tcp', 'udp'].map(protocol => runProcess({ command, args: ['-an', '-p', protocol] })));
    const rows = results.map(result => listenerSnapshot(result, format,{details:true}));
    listeners = rows.every(Array.isArray) ? rows.flat() : null;
  } else {
    // -ano includes outgoing sessions. Busy Windows desktops can exceed 64 KiB
    // even though only a small subset are listeners; keep a separate bounded cap.
    listeners = listenerSnapshot(command ? await runProcess({ command, args, maxOutputBytes: process.platform === 'win32' ? 1024 * 1024 : 65536 }) : null, format,{details:true});
  }
  const systemdActive = process.platform === 'linux' ? await stat('/run/systemd/system').then(s => s.isDirectory(), () => false) : undefined;
  return {
    platform: process.platform, arch: os.arch(), nodeVersion: process.versions.node, tools,
    dataPath: await inspectDataPath(profile.internal.dataDir),
    listeners, ...(systemdActive === undefined ? {} : { systemdActive }),
  };
}

function portChecks(rows, listeners) {
  if (!Array.isArray(listeners)) return [check('ports', 'blocked', '无法确认监听端口；不能将未知视为可用。')];
  return rows.map(row => {
    const occupied = listeners.filter(l=>listenerConflicts(l,row));
    return check(`port.${row.name}`, occupied.length ? 'blocked' : 'passed', occupied.length
      ? `${occupied.map(conflictDescription).join('、')} 已被占用。请核对所属程序；本项目不会按端口自动结束进程。${row.name.startsWith('dns-')&&row.port===53?' 可在高级设置将本机 DNS 端口改为 15353，客户端仍使用 53。':''}`
      : `${row.name} ${row.protocol}/${row.port} 未发现冲突监听。`,occupied.length?{listeners:occupied}:undefined);
  });
}

/** probe(profile) may inject a read-only snapshot for deterministic tests. */
export async function inspectLocal(profile, { probe = localSnapshot } = {}) {
  let ports;
  try {
    ports = expectedPorts(profile, 'internal');
    if (!['linux', 'windows', 'macos'].includes(profile?.internal?.os) || !['native', 'docker'].includes(profile?.internal?.runtime)) throw new Error('Internal 平台或运行方式无效。');
    if (typeof profile.internal.dataDir !== 'string' || BAD_TEXT.test(profile.internal.dataDir)) throw new Error('Internal 数据目录无效。');
  } catch (error) { return report([check('profile', 'blocked', error.message)]); }
  let snapshot;
  try { snapshot = await probe(profile); } catch { return report([check('local-inspection', 'blocked', '本机检查失败，状态未知。')]); }
  if (!snapshot || typeof snapshot !== 'object') return report([check('local-inspection', 'blocked', '本机检查未返回有效状态。')]);
  const checks = [
    check('platform', OS_NAMES[snapshot.platform] === profile.internal.os ? 'passed' : 'blocked', `当前 ${snapshot.platform || 'UNKNOWN'}；目标 ${profile.internal.os}。`),
    check('architecture', ['x64', 'arm64'].includes(snapshot.arch) ? 'passed' : 'blocked', `当前架构 ${snapshot.arch || 'UNKNOWN'}；安装制品仍需单独验证。`),
    check('node', Number.parseInt(snapshot.nodeVersion, 10) >= 22 ? 'passed' : 'blocked', `引导工具要求 Node.js 22+；当前 ${snapshot.nodeVersion || 'UNKNOWN'}。`),
  ];
  for (const name of ['ssh', 'tar']) checks.push(check(`tool.${name}`, snapshot.tools?.[name] ? 'passed' : 'blocked', snapshot.tools?.[name] ? `${name} 可用。` : `${name} 未找到；不能执行对应发布步骤。`, snapshot.tools?.[name] ? { path: snapshot.tools[name] } : undefined));
  const manager = { linux: 'systemctl', windows: 'sc', macos: 'launchctl' }[profile.internal.os];
  const managerReady = snapshot.tools?.[manager] && (profile.internal.os !== 'linux' || snapshot.systemdActive === true);
  checks.push(check('service-manager', managerReady ? 'passed' : 'blocked', managerReady ? `${manager} 可用；尚未验证服务安装权限。` : `${manager} 未找到或系统管理服务未运行。`));
  if (profile.internal.runtime === 'docker') checks.push(check('tool.docker', snapshot.tools?.docker ? 'warning' : 'blocked', snapshot.tools?.docker ? 'Docker 程序存在；未检查 daemon 和容器安装能力。' : 'Docker 未找到。'));
  checks.push(check('data-path', snapshot.dataPath?.ok ? 'passed' : 'blocked', snapshot.dataPath?.ok ? '已有目录或最近父目录可访问；未创建文件，实际安装时仍须验证权限。' : (snapshot.dataPath?.reason || '数据目录状态未知。'), snapshot.dataPath?.ok ? { exists: snapshot.dataPath.exists, ancestor: snapshot.dataPath.ancestor } : undefined));
  checks.push(...portChecks(ports, snapshot.listeners));
  for (const name of ['psql', 'wg', 'coredns', 'nginx']) checks.push(check(`runtime.${name}`, 'warning', snapshot.tools?.[name] ? `${name} 程序存在，但服务、版本和配置未验证。` : `${name} 未就绪，需要后续安装适配；不阻塞填写安装配置。`));
  return report(checks, { localInspection: true, runtimeReadiness: 'not-ready', tools: snapshot.tools });
}

function parseDomesticOutput(stdout) {
  const lines = stdout.trim().split(/\r?\n/);
  if (lines[0] !== 'MX_PREFLIGHT_V1' || lines.at(-1) !== 'MX_PREFLIGHT_END') throw new Error('incomplete');
  const begin = lines.findIndex(line => line.startsWith('ports|'));
  const end = lines.indexOf('ports-end');
  if (begin < 0 || end < begin) throw new Error('ports missing');
  const fields = Object.fromEntries(lines.slice(1, begin).filter(line => !line.startsWith('tool|')).map(line => line.split('|')));
  const tools = Object.fromEntries(lines.slice(1, begin).filter(line => line.startsWith('tool|')).map(line => line.split('|').slice(1)));
  if (!fields.os || !/^\d+$/.test(fields.uid) || !['yes', 'no'].includes(fields.systemd) || !fields['package-manager'] || ['tar', 'wg', 'nginx', 'docker', 'psql', 'sudo'].some(name => !['yes', 'no'].includes(tools[name]))) throw new Error('facts missing');
  const format = lines[begin].split('|')[1];
  if (!['ss', 'netstat', 'unavailable'].includes(format)) throw new Error('bad format');
  return { ...fields, tools, listeners: format === 'unavailable' ? null : listenerSnapshot({ exitCode: 0, stdout: lines.slice(begin + 1, end).join('\n') }, format) };
}

/** Only this explicitly invoked function connects to Domestic; tests inject run(invocation). */
export async function inspectDomestic(profile, { run, sshPassword, signal } = {}) {
  let ports, invocation;
  try {
    validateSsh(profile);
    ports = expectedPorts(profile, 'domestic');
    if (!['native', 'docker'].includes(profile.domestic.runtime)) throw new Error('Domestic 运行方式无效。');
    const sshPath = run ? 'ssh' : await findTool('ssh');
    if (!sshPath) return report([check('tool.ssh', 'blocked', 'SSH 程序未找到；未连接 Domestic。')]);
    invocation = buildSshInvocation(profile, { sshPath });
  } catch (error) { return report([check('profile', 'blocked', error.message)]); }
  let result;
  try {
    if (sshPassword && !run) {
      const { runPasswordSsh } = await import('../../launcher-runtime/src/ssh-transport.mjs');
      result = await runPasswordSsh(profile, { ...invocation, signal }, sshPassword);
    } else result = await (run || runProcess)(invocation);
  } catch (error) { return report([check('ssh', 'blocked', error.code === 'SSH_PUBLIC' ? error.message : 'SSH 检查执行失败，远端状态未知。')]); }
  if (!result || result.exitCode !== 0 || result.error || result.timedOut || result.outputLimited) {
    const reason = result?.timedOut ? '超时' : result?.outputLimited ? '输出超过限制' : '连接或命令失败';
    return report([check('ssh', 'blocked', result?.error === 'authentication-failed' ? 'SSH 登录失败，请检查用户名和密码，以及服务器是否允许密码登录。' : `SSH ${reason}；请检查服务器指纹、登录信息、网络和权限。`, { exitCode: result?.exitCode ?? null })]);
  }
  let facts;
  try { facts = parseDomesticOutput(result.stdout); } catch { return report([check('remote-output', 'blocked', '远端预检输出不完整或格式无效，状态未知。')]); }
  const checks = [
    check('ssh', 'passed', '严格校验 host key 的 SSH 只读检查完成。'),
    check('platform', facts.os === 'Linux' ? 'passed' : 'blocked', `远端系统 ${facts.os}；Domestic 必须为 Linux。`),
    check('privilege', facts.uid === '0' ? 'passed' : 'warning', facts.uid === '0' ? '当前 SSH 用户为 root。' : '当前非 root；未执行 sudo，安装权限尚未验证。'),
    check('service-manager', facts.systemd === 'yes' ? 'passed' : 'blocked', facts.systemd === 'yes' ? '检测到 systemd。' : '未检测到 systemd，当前 Linux 安装路线不适用。'),
    check('package-manager', ['apt-get', 'dnf', 'yum'].includes(facts['package-manager']) ? 'passed' : 'blocked', `软件包管理器：${facts['package-manager']}。`),
    check('tool.tar', facts.tools.tar === 'yes' ? 'passed' : 'blocked', facts.tools.tar === 'yes' ? 'tar 可用。' : 'tar 未找到，无法解包发布材料。'),
    ...portChecks(ports, facts.listeners),
  ];
  for (const name of profile.domestic.runtime === 'docker' ? ['docker', 'wg'] : ['nginx', 'wg']) checks.push(check(`runtime.${name}`, 'warning', facts.tools[name] === 'yes' ? `${name} 程序存在，版本、运行状态及配置未验证。` : `${name} 尚未安装；本次只读检查不安装软件。`));
  return report(checks, { sshInspection: true, runtimeReadiness: 'not-ready' });
}
