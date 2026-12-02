import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile, mkdtemp } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import net from 'node:net';
import dgram from 'node:dgram';
import path from 'node:path';
import { once } from 'node:events';
import { renderDnsConfig, COREDNS_WINDOWS_ARTIFACT, DNS_PROVENANCE } from '../src/dns-config.mjs';

const sample = JSON.parse(await readFile(new URL('../examples/windows-internal.example.json', import.meta.url), 'utf8'));
const profile = () => structuredClone(sample);
const a = (name, value = '10.203.0.2') => ({ name, type: 'A', value, ttlSeconds: 30, source: 'internal-service' });
const cname = (name, value) => ({ name, type: 'CNAME', value, ttlSeconds: 30, source: 'dns-policy' });
const options = () => ({ serial: 1, records: [a('api.lab.internal')], views: [
  { id: 'alice', clientAddresses: ['10.204.0.3'], records: [a('alice.lab.internal'), cname('app.lab.internal', 'alice.lab.internal')] },
  { id: 'bob', clientAddresses: ['10.204.0.4'], records: [a('bob.lab.internal')] },
] });

test('native authoritative configuration binds every block and never enables recursion or old cluster addresses', () => {
  const p = profile(), o = options(), before = JSON.stringify({ p, o });
  const result = renderDnsConfig(p, o);
  assert.equal(JSON.stringify({ p, o }), before);
  assert.deepEqual(renderDnsConfig(p, o), result);
  assert.equal(result.status, 'ready');
  assert.equal(result.capabilities.installationExecuted, false);
  assert.equal(result.capabilities.listenerVerified, false);
  assert.equal(result.capabilities.recursion, false);
  assert.equal(result.corefile.split('bind 10.203.0.2').length - 1, 5);
  assert.doesNotMatch(result.corefile, /forward|fallthrough|resolv\.conf|kubernetes|transfer|0\.0\.0\.0|\[::\]|10\.88\.|svc\.cluster\.local/);
  assert.match(result.corefile, /lab\.internal:53/);
  assert.ok(result.corefile.endsWith('.:53 {\n  bind 10.203.0.2\n  acl {\n    block\n  }\n}\n'));
  assert.equal(result.requiredIngress.length, 2);
  assert.deepEqual(result.requiredIngress[0].sources, ['10.203.0.1/32', '10.203.0.2/32', '10.204.0.3/32', '10.204.0.4/32']);
  assert.ok(result.artifacts.every(file => file.path.startsWith(p.internal.dataDir + '\\dns\\') && file.mode === '0600' && file.sensitive));
  assert.deepEqual(result.invocation.args, ['-conf', 'Corefile']);
});

test('user records are isolated by exact original client addresses and infrastructure sees only common records', () => {
  const result = renderDnsConfig(profile(), options());
  const [infra, alice, bob] = result.zoneFiles;
  assert.match(alice.content, /alice\.lab\.internal/);
  assert.doesNotMatch(alice.content, /bob\.lab\.internal/);
  assert.match(bob.content, /bob\.lab\.internal/);
  assert.doesNotMatch(bob.content, /alice\.lab\.internal|app\.lab\.internal/);
  assert.doesNotMatch(infra.content, /alice\.lab\.internal|bob\.lab\.internal|app\.lab\.internal/);
  assert.ok(result.zoneFiles.every(file => file.content.includes('api.lab.internal. 30 IN A 10.203.0.2')));
  assert.match(result.corefile, /expr client_ip\(\) in \['10\.204\.0\.3'\]/);
  assert.match(result.corefile, /allow net 10\.204\.0\.4\n    block/);
  assert.ok(result.corefile.lastIndexOf('view ') < result.corefile.lastIndexOf('lab.internal:53'));
  assert.equal(result.capabilities.sourceNatSupported, false);
  assert.equal(result.capabilities.viewChangesRequireRestart, true);
});

test('untrusted names, values, paths, and unknown directives cannot enter Corefile or zone text', () => {
  for (const name of ['bad.lab.internal\nforward . 8.8.8.8', '*.lab.internal', '$INCLUDE', 'bad;lab.internal', 'evil.example', 'a..lab.internal', 'ns.lab.internal', 'a'.repeat(64) + '.lab.internal']) {
    assert.throws(() => renderDnsConfig(profile(), { serial: 1, records: [a(name)] }), { code: 'INVALID_DNS_RECORD' });
  }
  for (const value of ['10.203.0.2\n}', '10.88.88.88', '127.0.0.1', '0.0.0.0', '8.8.8.8', '10.203.0.02']) {
    assert.throws(() => renderDnsConfig(profile(), { serial: 1, records: [a('app.lab.internal', value)] }), { code: 'INVALID_DNS_RECORD' });
  }
  for (const extra of [{ corefile: 'evil' }, { root: 'C:\\bad' }, { forward: '8.8.8.8' }]) {
    assert.throws(() => renderDnsConfig(profile(), { serial: 1, ...extra }), { code: 'INVALID_DNS_INPUT' });
  }
  assert.throws(() => renderDnsConfig(profile(), { serial: 1, records: [{ ...a('api.lab.internal'), type: 'TXT' }] }), { code: 'INVALID_DNS_RECORD' });
  assert.throws(() => renderDnsConfig(profile(), { serial: 1, records: [{ ...a('api.lab.internal'), ttlSeconds: 0 }] }), { code: 'INVALID_DNS_RECORD' });
});

test('CNAME targets are confined to the same authorized view, without cycles or ambiguous RRsets', () => {
  const bad = [
    [cname('a.lab.internal', 'service.namespace.svc.cluster.local')],
    [cname('lab.internal', 'api.lab.internal')],
    [cname('a.lab.internal', 'missing.lab.internal')],
    [cname('a.lab.internal', 'b.lab.internal'), cname('b.lab.internal', 'a.lab.internal')],
    [a('a.lab.internal'), cname('a.lab.internal', 'ns.lab.internal')],
    [a('a.lab.internal'), { ...a('a.lab.internal', '10.203.0.1'), ttlSeconds: 60 }],
  ];
  for (const records of bad) assert.throws(() => renderDnsConfig(profile(), { serial: 1, records }), { code: 'INVALID_DNS_RECORD' });
  const o = options(); o.views[1].records.push(cname('leak.lab.internal', 'alice.lab.internal'));
  assert.throws(() => renderDnsConfig(profile(), o), { code: 'INVALID_DNS_RECORD' });
  const result = renderDnsConfig(profile(), { serial: 4294967295, records: [a('API.LAB.INTERNAL.'), cname('Alias.lab.internal.', 'api.lab.internal.')] });
  assert.match(result.zoneFiles[0].content, /4294967295 60 30 604800 30/);
  assert.match(result.zoneFiles[0].content, /alias\.lab\.internal\. 30 IN CNAME api\.lab\.internal\./);
});

test('client leases must be valid, unique host addresses within the configured H2I pool', () => {
  for (const address of ['10.203.0.2', '10.204.0.0', '10.204.0.255', '10.205.0.3', '10.204.0.3/32', "10.204.0.3'] || true", '::1']) {
    const o = options(); o.views[0].clientAddresses = [address];
    assert.throws(() => renderDnsConfig(profile(), o), { code: 'INVALID_DNS_VIEWS' });
  }
  const o = options(); o.views[1].clientAddresses = ['10.204.0.3'];
  assert.throws(() => renderDnsConfig(profile(), o), { code: 'INVALID_DNS_VIEWS' });
  const repeated = options(); repeated.views[1].id = repeated.views[0].id;
  assert.throws(() => renderDnsConfig(profile(), repeated), { code: 'INVALID_DNS_VIEWS' });
  for (const id of ['infrastructure', '../escape', 'x\nfile bad']) {
    const invalid = options(); invalid.views[0].id = id;
    assert.throws(() => renderDnsConfig(profile(), invalid), { code: 'INVALID_DNS_VIEWS' });
  }
});

test('same safe configuration works on all native OS paths and custom ports are explicitly limited', () => {
  for (const os of ['linux', 'macos']) {
    const p = profile(); p.internal.os = os; p.internal.dataDir = '/var/lib/launcher'; p.internal.ports.dns = 1053;
    const result = renderDnsConfig(p, { serial: 1 });
    assert.equal(result.workingDirectory, '/var/lib/launcher/dns');
    assert.match(result.corefile, /lab\.internal:1053/);
    assert.ok(result.artifacts.every(file => file.path.startsWith('/var/lib/launcher/dns/')));
    assert.ok(result.limitations.some(text => text.includes('Domestic')&&text.includes('DNAT')&&text.includes('1053')));
  }
  const p = profile(); p.network.lanCidrs = ['192.168.42.0/24'];
  const result = renderDnsConfig(p, { serial: 1, records: [a('lan.lab.internal', '192.168.42.10')] });
  assert.match(result.zoneFiles[0].content, /192\.168\.42\.10/);
  assert.ok(result.limitations.some(text => text.includes('LAN 转发')));
  for (const serial of [0, -1, 4294967296, 1.5, '1', undefined]) assert.throws(() => renderDnsConfig(profile(), { serial }), { code: 'INVALID_DNS_SERIAL' });
});

test('verification includes UDP and TCP with exact server, port, source, and non-recursion expectations', () => {
  const result = renderDnsConfig(profile(), options());
  assert.equal(result.verification.executed, false);
  assert.equal(result.verification.toolBundled, false);
  for (const file of result.zoneFiles) {
    for (const transport of ['udp', 'tcp']) {
      const probes = result.verification.probes.filter(probe => probe.viewId === file.viewId && probe.transport === transport);
      assert.ok(probes.some(probe => probe.name === 'ns.lab.internal' && probe.expectedRcode === 'NOERROR'));
      assert.ok(probes.some(probe => probe.name === 'recursion-probe.invalid' && probe.expectedRcode === 'REFUSED'));
      assert.ok(probes.every(probe => probe.server === '10.203.0.2' && probe.port === 53 && probe.shell === false));
      assert.ok(probes.every(probe => probe.args.includes(transport === 'tcp' ? '+tcp' : '+notcp')));
    }
  }
  assert.match(COREDNS_WINDOWS_ARTIFACT.sha256, /^[a-f0-9]{64}$/);
  assert.ok(COREDNS_WINDOWS_ARTIFACT.url.endsWith('/coredns_1.15.0_windows_amd64.zip'));
  assert.ok(DNS_PROVENANCE.some(item => item.source.includes('types.ts:3462')));
  assert.ok(DNS_PROVENANCE.some(item => item.source === 'https://coredns.io/plugins/acl/'));
});

// Opt-in real binary smoke. Only binds loopback at an ephemeral high port, never
// touches system DNS, firewall, services or WireGuard. This is a test client, not
// a DNS server implementation. Artifacts remain in .state for inspection.
test('official CoreDNS answers TCP/UDP and enforces views and deny rules on loopback', {
  skip: !process.env.COREDNS_TEST_BINARY, timeout: 20000,
}, async (t) => {
  const binary = path.resolve(process.env.COREDNS_TEST_BINARY);
  const requestedPort=process.env.COREDNS_TEST_PORT?Number(process.env.COREDNS_TEST_PORT):0;
  assert.ok(Number.isInteger(requestedPort)&&requestedPort>=0&&requestedPort<=65535);
  const reservation = net.createServer();
  reservation.listen(requestedPort, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const p = profile(); p.internal.ports.dns = port;
  const result = renderDnsConfig(p, options());
  const state = path.resolve('.state');
  await mkdir(state, { recursive: true });
  const directory = await mkdtemp(path.join(state, 'dns-smoke-'));
  await mkdir(path.join(directory, 'zones'));
  const replacements = { '10.203.0.2': '127.0.0.1', '10.203.0.1': '127.0.0.2', '10.204.0.3': '127.0.0.3', '10.204.0.4': '127.0.0.4' };
  const corefile = result.corefile.replace(/10\.(?:203\.0\.[12]|204\.0\.[34])/g, ip => replacements[ip]);
  await writeFile(path.join(directory, 'Corefile'), corefile);
  for (const file of result.zoneFiles) await writeFile(path.join(directory, ...file.relativePath.split('/')), file.content);
  const child = spawn(binary, ['-conf', 'Corefile'], { cwd: directory, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '', startError;
  const collect = chunk => { logs += chunk.toString(); if (logs.length > 32768) child.kill(); };
  child.stdout.on('data', collect); child.stderr.on('data', collect);
  child.on('error', error => { startError = error; });
  const closed = once(child, 'close').catch(() => []);
  try {
    const deadline = Date.now() + 6000;
    while (!logs.includes('CoreDNS-') && child.exitCode === null && !startError && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ifError(startError);
    assert.match(logs, /CoreDNS-1\.15\.0/, logs);
    for (const transport of ['udp', 'tcp']) {
      for (const [source, name, rcode, answerCount] of [
        ['127.0.0.1', 'api.lab.internal', 0, 1],
        ['127.0.0.3', 'alice.lab.internal', 0, 1],
        ['127.0.0.4', 'bob.lab.internal', 0, 1],
        ['127.0.0.4', 'alice.lab.internal', 3, 0],
        ['127.0.0.1', 'alice.lab.internal', 3, 0],
        ['127.0.0.3', 'recursion-probe.invalid', 5, 0],
        ['127.0.0.5', 'api.lab.internal', 5, 0],
      ]) {
        const response = await dnsProbe({ transport, source, name, port });
        assert.equal(response.readUInt16BE(0), 0x1234);
        const flags = response.readUInt16BE(2);
        assert.equal(flags & 0xf, rcode, `${transport} ${source} ${name}`);
        assert.equal(response.readUInt16BE(6), answerCount, `${transport} ${source} ${name}`);
        assert.equal(flags & 0x80, 0, 'recursion available must be false');
        if (answerCount) {
          assert.equal(flags & 0x400, 0x400, 'authoritative answer');
          assert.deepEqual(aAnswers(response), ['10.203.0.2']);
        }
      }
    }
    t.diagnostic(`CoreDNS 1.15.0 loopback:${port}: 14 UDP/TCP authority, view isolation and REFUSED assertions passed; artifacts ${directory}`);
  } finally {
    if (child.exitCode === null) child.kill();
    await closed;
    await writeFile(path.join(directory, 'coredns-test.log'), logs);
  }
});

function aAnswers(packet) {
  let cursor = 12;
  function skipName() {
    while (cursor < packet.length) {
      const length = packet[cursor++];
      if (length === 0) return;
      if ((length & 0xc0) === 0xc0) { cursor++; return; }
      assert.ok(length <= 63 && cursor + length < packet.length, 'valid DNS name');
      cursor += length;
    }
    throw new Error('Truncated DNS name');
  }
  for (let i = 0; i < packet.readUInt16BE(4); i++) { skipName(); cursor += 4; }
  const answers = [];
  for (let i = 0; i < packet.readUInt16BE(6); i++) {
    skipName();
    const type = packet.readUInt16BE(cursor), length = packet.readUInt16BE(cursor + 8); cursor += 10;
    assert.ok(cursor + length <= packet.length, 'complete DNS RDATA');
    if (type === 1) { assert.equal(length, 4); answers.push([...packet.subarray(cursor, cursor + 4)].join('.')); }
    cursor += length;
  }
  return answers;
}

function dnsProbe({ transport, source, name, port }) {
  const header = Buffer.alloc(12); header.writeUInt16BE(0x1234); header.writeUInt16BE(0x100, 2); header.writeUInt16BE(1, 4);
  const question = Buffer.concat([...name.split('.').map(label => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)])), Buffer.from([0, 0, 1, 0, 1])]);
  const packet = Buffer.concat([header, question]);
  return new Promise((resolve, reject) => {
    const socket = transport === 'udp' ? dgram.createSocket('udp4') : new net.Socket();
    const timer = setTimeout(() => finish(new Error(`${transport} DNS probe timed out`)), 2000);
    let finished = false, received = Buffer.alloc(0);
    function finish(error, response) {
      if (finished) return; finished = true; clearTimeout(timer);
      if (transport === 'udp') socket.close(); else socket.destroy();
      error ? reject(error) : resolve(response);
    }
    socket.on('error', error => finish(error));
    if (transport === 'udp') {
      socket.on('message', response => finish(null, response));
      socket.bind(0, source, () => socket.send(packet, port, '127.0.0.1', error => { if (error) finish(error); }));
    } else {
      socket.on('data', chunk => {
        received = Buffer.concat([received, chunk]);
        if (received.length > 65537) return finish(new Error('Oversized DNS response'));
        if (received.length >= 2 && received.length >= 2 + received.readUInt16BE(0)) finish(null, received.subarray(2, 2 + received.readUInt16BE(0)));
      });
      socket.on('end', () => finish(new Error('Truncated TCP DNS response')));
      socket.connect({ host: '127.0.0.1', port, localAddress: source }, () => {
        const size = Buffer.alloc(2); size.writeUInt16BE(packet.length); socket.write(Buffer.concat([size, packet]));
      });
    }
  });
}
