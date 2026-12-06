import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../ui/app.js', import.meta.url), 'utf8');
const html = await readFile(new URL('../ui/index.html', import.meta.url), 'utf8');
const example = JSON.parse(await readFile(new URL('../examples/windows-internal.example.json', import.meta.url), 'utf8'));
const start = source.indexOf('function managementUrl('), end = source.indexOf('function update()', start);
assert.ok(start >= 0 && end > start);

function fixture(profile = structuredClone(example)) {
  const elements = new Map(), copied = [];
  function element(tag, className = '', value = '') {
    return { tag, className, value, children: [], disabled: false,
      get textContent() { return this.value + this.children.map(child => child.textContent).join(''); },
      set textContent(text) { this.value = text; this.children = []; },
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      removeAttribute(name) { delete this[name]; } };
  }
  const context = { URL, Set, state: { profile }, node: element, notice() {},
    readProfile() { throw new Error('Overview must never read an unsaved draft'); },
    $: id => { if (!elements.has(id)) elements.set(id, element('div')); return elements.get(id); },
    navigator: { clipboard: { async writeText(value) { copied.push(value); } } } };
  // Exercise the actual overview renderer and clipboard handler without starting
  // the unrelated polling/install workflow or requiring a browser dependency.
  runInNewContext(source.slice(start, end), context);
  return { profile, context, elements, copied };
}

test('overview renders and copies the saved HTTPS admin URL including a nondefault port', async () => {
  const setup = fixture(); setup.profile.access.publicBaseUrl = 'https://203.0.113.17:9443';
  setup.context.renderOverviewConnections();
  assert.equal(setup.elements.get('#public-entry').href, 'https://203.0.113.17:9443/admin/');
  assert.equal(setup.elements.get('#public-entry').textContent, 'https://203.0.113.17:9443/admin/');
  await setup.context.copyManagementUrl(); assert.deepEqual(setup.copied, ['https://203.0.113.17:9443/admin/']);
  assert.equal(setup.elements.get('#copy-entry').disabled, false);
  assert.match(source, /addEventListener\('click', copyManagementUrl\)/);
});

test('port overview separates actual public listeners from loopback and private DNS forwarding', () => {
  const setup = fixture(), profile = setup.profile;
  profile.access.publicBaseUrl = 'https://admin.example.test:8443';
  profile.domestic.ssh.host = 'ssh.example.test'; profile.domestic.ssh.port = 2222;
  profile.network.endpoint = { host: 'relay.example.test', port: 51888 };
  profile.internal.ports = { api: 18091, identity: 18444, dns: 15354 }; profile.internal.database.port = 15433;
  const output = setup.context.deploymentConnections(profile), rows = Array.from(output.rows), byName = name => rows.find(row => row.name === name);
  assert.equal(byName('HTTPS 管理入口').route, `admin.example.test:8443 → ${profile.network.internalAddress}:18444`);
  assert.equal(byName('SSH 控制').route, 'ssh.example.test:2222');
  assert.equal(byName('设备连接入口').route, 'relay.example.test:51888');
  assert.equal(byName('本机 API').route, '127.0.0.1:18091'); assert.match(byName('本机 API').scope, /^非公网/);
  assert.equal(byName('本机数据库').route, '127.0.0.1:15433'); assert.match(byName('本机数据库').scope, /^非公网/);
  assert.equal(byName('内网 DNS').route, `${profile.access.dns.server}:53 → ${profile.network.internalAddress}:15354`);
  assert.match(byName('内网 DNS').scope, /^非公网/); assert.match(byName('内网 DNS').note, /Domestic 转换/);
  assert.match(output.guidance, /TCP 8443、TCP 2222、UDP 51888/);
  assert.match(output.guidance, /TUN 代理.*站点回源路由/); assert.match(output.guidance, /不代表端口已连通/);
  assert.doesNotMatch(output.guidance, /18091|18444|15354|15433|TCP 53|UDP 53/);
  assert.equal(byName('兼容连接入口'), undefined);
});

test('legacy compatibility connections retain both listeners without exposing engine names', () => {
  const setup = fixture(); setup.profile.network.site = { driver: 'openvpn', transport: 'tcp', port: 1195 };
  const output = setup.context.deploymentConnections(setup.profile), openvpn = output.rows.find(row => row.name === '兼容连接入口');
  assert.equal(openvpn.scope, '公网 · TCP'); assert.ok(openvpn.route.endsWith(':1195'));
  assert.match(openvpn.note, /其他设备使用设备连接入口/);
  assert.ok(output.rows.some(row => row.name === '设备连接入口' && row.scope === '公网 · UDP'));
  assert.doesNotMatch(JSON.stringify(output), /WireGuard|OpenVPN/);
  assert.match(output.guidance, /TCP 1195/);
  setup.profile.internal.ports.dns = 53;
  const dns = setup.context.deploymentConnections(setup.profile).rows.find(row => row.name === '内网 DNS');
  assert.doesNotMatch(dns.note, /转换/); assert.match(dns.note, /未向公网开放 53/);
});

test('connection summary preserves dated results, suppresses perpetual checking and never greens stale evidence', () => {
  const { context } = fixture();
  const now = Date.parse('2026-12-04T12:00:00Z'), checkedAt = new Date(now - 20_000).toISOString();
  const pending = context.siteHealthPresentation({ status: 'unknown', checkedAt: null, checking: true, message: '正在检查站点访问链路。' }, now);
  assert.equal(pending.ready, false); assert.equal(pending.checkedText, '尚无检查结果');
  assert.doesNotMatch(pending.message, /正在|探测|监听/);
  const healthy = context.siteHealthPresentation({ status: 'healthy', checkedAt, checking: true }, now);
  assert.equal(healthy.ready, true); assert.match(healthy.message, /最近一次/); assert.match(healthy.checkedText, /最近检查/);
  for (const health of [
    { status: 'healthy', checkedAt, stale: true },
    { status: 'healthy', checkedAt: new Date(now - 60_000).toISOString() },
    { status: 'healthy', checkedAt: new Date(now + 1).toISOString() },
    { status: 'healthy', checkedAt: 'invalid' }
  ]) {
    const result = context.siteHealthPresentation(health, now);
    assert.equal(result.ready, false); assert.equal(result.state, 'unknown'); assert.equal(result.label, '待确认');
  }
  const failed = context.siteHealthPresentation({ status: 'failed', checkedAt, message: '证书校验失败，请检查部署证书。' }, now);
  assert.equal(failed.ready, false); assert.equal(failed.state, 'failed'); assert.match(failed.message, /检查部署证书/);
});

test('missing or unsafe management origins do not link or copy a local bootstrap URL', async () => {
  const setup = fixture(); setup.context.renderOverviewConnections();
  for (const value of ['', 'http://127.0.0.1:19000', 'javascript:alert(1)', 'https://user:secret@example.test']) {
    setup.profile.access.publicBaseUrl = value; setup.context.renderOverviewConnections(); await setup.context.copyManagementUrl();
    assert.equal(setup.elements.get('#public-entry').href, undefined); assert.equal(setup.elements.get('#public-entry').textContent, '');
    assert.equal(setup.elements.get('#copy-entry').disabled, true); assert.equal(setup.elements.get('#port-mappings').children.length, 0);
  }
  setup.context.state.profile = null; setup.context.renderOverviewConnections(); await setup.context.copyManagementUrl();
  assert.deepEqual(setup.copied, []);
});

test('port disclosure stays read-only and collapsed, and rendering treats host values as text', () => {
  const disclosure = html.match(/<details\b[^>]*id="overview-ports"[^>]*>[\s\S]*?<\/details>/)?.[0];
  assert.ok(disclosure); assert.doesNotMatch(disclosure.split('>')[0], /\bopen\b/); assert.doesNotMatch(disclosure, /<(?:input|select|button)\b/);
  assert.match(disclosure, /已保存配置 · 只读/); assert.match(html, />管理控制台<\/div>/);
  const setup = fixture(); setup.profile.domestic.ssh.host = '<img src=x onerror=alert(1)>';
  setup.context.renderOverviewConnections();
  const ssh = setup.elements.get('#port-mappings').children.find(row => row.children[0].textContent.startsWith('SSH 控制'));
  assert.ok(ssh.children[1].textContent.includes('<img src=x onerror=alert(1)>'));
  assert.equal(ssh.children[1].children[0].tag, 'code'); assert.equal(ssh.children[1].children[0].children.length, 0);
});
