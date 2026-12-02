import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import path from 'node:path';
import { validateProfile } from './profile.mjs';

export const COREDNS_WINDOWS_ARTIFACT = Object.freeze({
  version: '1.15.0', platform: 'windows', arch: 'x64',
  url: 'https://github.com/coredns/coredns/releases/download/v1.15.0/coredns_1.15.0_windows_amd64.zip',
  sha256: '873a0a73edba0930c05ec58f4c62cf1e6d19a4564a38e7914bd305e15912f52b',
  evidence: 'https://github.com/coredns/coredns/releases/expanded_assets/v1.15.0',
});

export const DNS_PROVENANCE = Object.freeze([
  { source: 'electron-dock/mx-launcher/server/src/types.ts:3462-3468', policy: 'Accept the v1 DnsZoneRecord A/CNAME model after authorization by the caller.' },
  { source: 'electron-dock/mx-launcher/server/src/store/domain.ts:3102-3148,3764-3816', policy: 'Replace cluster service names, fixed site IPs, fallthrough and recursive forwarding with an explicitly bound native authoritative zone.' },
  { source: 'https://coredns.io/plugins/view/', policy: 'Select separate zone data by the original authorized H2I source IP; filtered blocks precede the deny block.' },
  { source: 'https://coredns.io/plugins/acl/', policy: 'Allow exact source addresses, then return REFUSED; source NAT and shared resolvers cannot preserve user identity.' },
  { source: 'https://coredns.io/plugins/bind/', policy: 'Bind every server block to the same explicit Internal tunnel IP.' },
  { source: 'https://coredns.io/plugins/file/', policy: 'Serve only a master zone file; a serial change reloads records, and no transfer or recursive plugin is enabled.' },
]);

const sources = new Set(['dns-policy', 'reverse-proxy-route', 'internal-service']);
const fail = (code, message) => Object.assign(new Error(message), { code });
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

/**
 * Pure rendering, with no file writes, subprocesses, DNS lookups or interface changes.
 * records must be explicitly authorized for ALL configured views. A user's private
 * records belong only in that user's view. clientAddresses must come from verified,
 * active H2I leases; never pass addresses supplied by an untrusted requesting user.
 */
export function renderDnsConfig(input, options = {}) {
  const checked = validateProfile(input);
  if (!checked.valid) throw fail('INVALID_PROFILE', '部署 profile 无效。');
  const profile = checked.profile;
  object(options, ['serial', 'records', 'views'], 'DNS options');
  if (!Number.isInteger(options.serial) || options.serial < 1 || options.serial > 0xffffffff) {
    throw fail('INVALID_DNS_SERIAL', 'DNS serial 必须是 1–4294967295；记录变更时由调用方按 DNS serial 规则递增。');
  }
  const zone = domain(profile.access.dns.zone), address = profile.network.internalAddress;
  domain(`hostmaster.${zone}`);
  const port = profile.internal.ports.dns;
  const common = normalizeRecords(options.records ?? [], zone, profile);
  const infraAddresses = [profile.network.domesticAddress, address].sort(compare);
  const allAddresses = new Set(infraAddresses), ids = new Set();
  const userViews = options.views ?? [];
  if (!Array.isArray(userViews) || userViews.length > 256) throw fail('INVALID_DNS_VIEWS', 'DNS views 必须是最多 256 项的数组。');
  let recordCount = common.length, addressCount = 0;
  const views = userViews.map((view) => {
    object(view, ['id', 'clientAddresses', 'records'], 'DNS view');
    if (typeof view.id !== 'string' || !/^[a-z][a-z0-9-]{0,62}$/.test(view.id) || view.id === 'infrastructure' || ids.has(view.id)) {
      throw fail('INVALID_DNS_VIEWS', 'DNS view id 必须唯一，仅含小写字母、数字或连字符，且不能为 infrastructure。');
    }
    ids.add(view.id);
    if (!Array.isArray(view.clientAddresses) || !view.clientAddresses.length || view.clientAddresses.length > 256) {
      throw fail('INVALID_DNS_VIEWS', '每个 DNS view 必须有 1–256 个经过授权的客户端地址。');
    }
    addressCount += view.clientAddresses.length;
    if (addressCount > 4096) throw fail('INVALID_DNS_VIEWS', 'DNS 客户端地址总数不能超过 4096。');
    const clientAddresses = view.clientAddresses.map((value) => {
      if (isIP(value) !== 4 || !inSubnet(value, profile.network.clientSubnet, true) || allAddresses.has(value)) {
        throw fail('INVALID_DNS_VIEWS', 'DNS 客户端必须是 clientSubnet 内唯一的可分配 IPv4 地址。');
      }
      allAddresses.add(value);
      return value;
    }).sort(compare);
    const records = normalizeRecords(view.records ?? [], zone, profile);
    recordCount += records.length + common.length;
    if (recordCount > 16384) throw fail('INVALID_DNS_RECORD', '合并后的 DNS 记录总数不能超过 16384。');
    return { id: view.id, clientAddresses, records: mergeRecords(common, records, zone, address) };
  }).sort((a, b) => compare(a.id, b.id));
  views.unshift({ id: 'infrastructure', clientAddresses: infraAddresses, records: mergeRecords(common, [], zone, address) });
  const pathApi = profile.internal.os === 'windows' ? path.win32 : path.posix;
  const workingDirectory = pathApi.join(profile.internal.dataDir, 'dns');
  const zoneFiles = views.map((view) => {
    const name = `view-${createHash('sha256').update(view.id).digest('hex').slice(0, 16)}`;
    return { viewId: view.id, viewName: name, clientAddresses: view.clientAddresses, records: view.records,
      relativePath: `zones/${name}.zone`, content: renderZone(zone, address, options.serial, view.records) };
  });
  const corefile = zoneFiles.map((file) => [
    `${zone}:${port} {`, `  bind ${address}`, `  view ${file.viewName} {`,
    `    expr client_ip() in [${file.clientAddresses.map(ip => `'${ip}'`).join(', ')}]`, '  }',
    '  errors', '  acl {', `    allow net ${file.clientAddresses.join(' ')}`, '    block', '  }',
    `  file ${file.relativePath} ${zone} {`, '    reload 30s', '  }', '}',
  ].join('\n')).concat([
    `${zone}:${port} {\n  bind ${address}\n  acl {\n    block\n  }\n}`,
    `.:${port} {\n  bind ${address}\n  acl {\n    block\n  }\n}`,
  ]).join('\n\n') + '\n';
  const artifacts = [
    { path: pathApi.join(workingDirectory, 'Corefile'), content: corefile },
    ...zoneFiles.map(file => ({ path: pathApi.join(workingDirectory, ...file.relativePath.split('/')), content: file.content })),
  ].map(file => ({ ...file, target: 'internal', mode: '0600', sensitive: true }));
  const authorizedSources = [...allAddresses].sort(compare);
  return {
    status: 'ready', zone, address, port, workingDirectory, corefile, zoneFiles, artifacts,
    invocation: { args: ['-conf', 'Corefile'], cwd: workingDirectory, shell: false },
    requiredPlugins: ['acl', 'bind', 'file', 'view'],
    capabilities: { rendering: 'ready', installationExecuted: false, listenerVerified: false,
      recursion: false, zoneTransfers: false, userIsolation: 'verified-original-source-ip',
      sourceNatSupported: false, recordReloadSeconds: 30, viewChangesRequireRestart: true },
    requiredIngress: ['udp', 'tcp'].map(protocol => ({ protocol, address, port, sources: authorizedSources.map(ip => `${ip}/32`) })),
    verification: verificationPlan(zoneFiles, zone, address, port),
    limitations: [
      '调用方须先验证用户授权与活动租约；此函数不实现授权数据库。用户撤权、租约回收或地址复用时必须同步撤销视图并重启 DNS。',
      '按源 IP 区分用户要求 WireGuard 防伪造路由和保留原始客户端地址；禁止在 DNS 路径使用 SNAT 或共用递归转发器。',
      'DNS 可见性不能代替应用鉴权与网络访问控制；LAN 记录不表示本平台已经具备 LAN 转发能力。',
      '运行前须安装并校验 CoreDNS 制品及插件，建立 Internal 隧道地址、受控目录 ACL 和 TCP/UDP 防火墙规则。',
      ...(port === 53 ? [] : [`Internal DNS 监听 ${port}；客户端仍访问本地址的 53 端口，须经 Domestic 本部署的 TCP/UDP DNAT，且不得使用源地址转换。`]),
    ],
    provenance: DNS_PROVENANCE,
  };
}

function object(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
      || Object.keys(value).some(key => !keys.includes(key))) throw fail('INVALID_DNS_INPUT', `${label} 含无效或未知字段。`);
}

function domain(value) {
  if (typeof value !== 'string') throw fail('INVALID_DNS_RECORD', 'DNS 名称必须是域名。');
  const result = value.toLowerCase().replace(/\.$/, '');
  if (result.length > 253 || !result.includes('.') || !result.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw fail('INVALID_DNS_RECORD', 'DNS 名称只能包含有效 ASCII 主机名标签，不接受通配符、命令或 zone 文件语法。');
  }
  return result;
}

function normalizeRecords(records, zone, profile) {
  if (!Array.isArray(records) || records.length > 4096) throw fail('INVALID_DNS_RECORD', '每个记录集最多允许 4096 项。');
  return records.map(record => {
    object(record, ['name', 'type', 'value', 'ttlSeconds', 'source'], 'DNS record');
    const name = domain(record.name);
    if (name !== zone && !name.endsWith(`.${zone}`)) throw fail('INVALID_DNS_RECORD', 'DNS 记录必须位于 profile zone 内。');
    if (name === `ns.${zone}`) throw fail('INVALID_DNS_RECORD', 'ns.zone 由此适配器保留。');
    if (!Number.isInteger(record.ttlSeconds) || record.ttlSeconds < 1 || record.ttlSeconds > 86400 || !sources.has(record.source)) {
      throw fail('INVALID_DNS_RECORD', 'DNS TTL 必须为 1–86400，source 必须符合 v1 记录模型。');
    }
    let value;
    if (record.type === 'A') {
      value = record.value;
      if (isIP(value) !== 4 || !(value === profile.network.internalAddress || value === profile.network.domesticAddress
          || profile.network.lanCidrs.some(cidr => inSubnet(value, cidr, true)))) {
        throw fail('INVALID_DNS_RECORD', 'A 记录必须指向当前站点地址或明确授权 LAN 网段中的主机。');
      }
    } else if (record.type === 'CNAME') {
      value = domain(record.value);
      if (name === zone || (value !== zone && !value.endsWith(`.${zone}`))) {
        throw fail('INVALID_DNS_RECORD', 'CNAME 不允许 zone 顶点或 zone 外目标；不得沿用集群服务域名。');
      }
    } else throw fail('INVALID_DNS_RECORD', '仅接受 v1 模型中的 A 和 CNAME 记录。');
    return { name, type: record.type, value, ttlSeconds: record.ttlSeconds, source: record.source };
  });
}

function mergeRecords(common, local, zone, address) {
  const owners = new Map(), unique = new Map();
  for (const record of [...common, ...local]) {
    const old = owners.get(record.name);
    if (old && (old.type !== record.type || old.ttlSeconds !== record.ttlSeconds
        || (record.type === 'CNAME' && old.value !== record.value))) {
      throw fail('INVALID_DNS_RECORD', '同名 DNS RRset 类型、TTL 或 CNAME 目标冲突。');
    }
    owners.set(record.name, record);
    const key = `${record.name} ${record.type} ${record.value}`;
    const previous = unique.get(key);
    if (!previous || compare(record.source, previous.source) < 0) unique.set(key, record);
  }
  owners.set(`ns.${zone}`, { type: 'A', value: address });
  for (const record of unique.values()) {
    const visited = new Set([record.name]);
    let current = record;
    while (current.type === 'CNAME') {
      if (visited.has(current.value)) throw fail('INVALID_DNS_RECORD', 'CNAME 存在循环。');
      visited.add(current.value);
      current = owners.get(current.value);
      if (!current) throw fail('INVALID_DNS_RECORD', 'CNAME 目标必须在同一授权视图内存在 A 或 CNAME 记录。');
    }
  }
  return [...unique.values()].sort((a, b) => compare(`${a.name} ${a.type} ${a.value}`, `${b.name} ${b.type} ${b.value}`));
}

function renderZone(zone, address, serial, records) {
  return [
    `$ORIGIN ${zone}.`, '$TTL 60',
    `@ 60 IN SOA ns.${zone}. hostmaster.${zone}. ${serial} 60 30 604800 30`,
    `@ 60 IN NS ns.${zone}.`, `ns.${zone}. 60 IN A ${address}`,
    ...records.map(record => `${record.name}. ${record.ttlSeconds} IN ${record.type} ${record.value}${record.type === 'CNAME' ? '.' : ''}`),
    '',
  ].join('\n');
}

function inSubnet(address, cidr, hostOnly) {
  const number = value => value.split('.').reduce((result, octet) => result * 256 + Number(octet), 0);
  const [network, prefix] = cidr.split('/'), start = number(network), end = start + 2 ** (32 - Number(prefix)) - 1;
  const value = number(address);
  return hostOnly && Number(prefix) < 31 ? value > start && value < end : value >= start && value <= end;
}

function verificationPlan(files, zone, address, port) {
  const cases = files.flatMap(file => {
    const sourceAddress = file.clientAddresses[0];
    const records = new Map();
    for (const record of file.records.filter(record => record.type === 'A')) {
      if (!records.has(record.name)) records.set(record.name, []);
      records.get(record.name).push(record.value);
    }
    return [{ viewId: file.viewId, sourceAddress, name: `ns.${zone}`, type: 'A', expectedRcode: 'NOERROR', expectedAnswers: [address] },
      ...[...records].map(([name, expectedAnswers]) => ({ viewId: file.viewId, sourceAddress, name, type: 'A', expectedRcode: 'NOERROR', expectedAnswers })),
      { viewId: file.viewId, sourceAddress, name: 'recursion-probe.invalid', type: 'A', expectedRcode: 'REFUSED', expectedAnswers: [] }];
  });
  return {
    executed: false, tool: 'dig', toolBundled: false,
    note: '在拥有 sourceAddress 的已授权节点执行；Windows 需另有经过验证的 dig 或 TCP/UDP DNS 测试客户端。不能从任意主机伪造绑定地址。',
    probes: cases.flatMap(item => ['udp', 'tcp'].map(transport => ({ ...item, transport, server: address, port,
      args: ['-b', item.sourceAddress, `@${address}`, '-p', String(port), item.name, item.type,
        transport === 'tcp' ? '+tcp' : '+notcp', '+time=2', '+tries=1', '+noall', '+comments', '+answer'], shell: false }))),
  };
}
