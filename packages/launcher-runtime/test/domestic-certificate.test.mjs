import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { domesticCertificatePlan, certificateInstallScript } from '../src/domestic-certificate.mjs';

const profile = JSON.parse(await readFile(new URL('../../launcher-bootstrap/examples/windows-internal.example.json', import.meta.url), 'utf8'));
profile.access = { ...profile.access, publicBaseUrl: 'https://tunnel.example.com', issuer: 'https://tunnel.example.com/identity',
  tls: { mode: 'letsencrypt', email: 'operator@example.com', agreeToTerms: true } };
const plan = domesticCertificatePlan(profile);
const guard = certificateInstallScript(plan).split("<<'QPJOY_ACME_CONFLICT'\n")[1].split('\nQPJOY_ACME_CONFLICT')[0];
const python = process.env.PEER_TEST_PYTHON || (process.platform === 'win32' ? resolve('.state/tools/python-3.13.11/runtime/python.exe') : 'python3');

test('actual certificate preflight checks quoted exact and matching wildcard names without rejecting unrelated sites', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'qp-acme-names-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, 'nginx.txt'), owned = '/etc/nginx/conf.d/qpjoy-owned.conf';
  const check = async (names, blocked, section = '/etc/nginx/conf.d/other.conf') => {
    await writeFile(filename, `# configuration file ${section}:\nserver { listen 80; server_name ${names}; }\n`);
    const result = spawnSync(python, ['-I', '-B', '-X', 'utf8', '-c', guard, filename, owned, `${plan.root}/current/nginx.conf`, plan.hostname], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.error, undefined);
    assert.equal(result.status, blocked ? 1 : 0, `${names}: ${result.stderr}`);
    if (blocked) assert.match(result.stderr, /conflicting-nginx-server-name/);
  };
  for (const names of ['tunnel.example.com', '"TUNNEL.EXAMPLE.COM"', "'tunnel.example.com'", '*.example.com', '*.com', '.example.com', 'tunnel.*', 'other.example.com\n "tunnel.example.com"', '~^tunnel', '$hostname']) await check(names, true);
  for (const names of ['*.other.example', 'mail.*', '.example.net', '_ ""', '"other.example.com"']) await check(names, false);
  await check('"tunnel.example.com"', false, owned);
  await writeFile(filename, '# configuration file /etc/nginx/conf.d/other.conf:\nserver { listen 80; server_name other.example.com; add_header Content-Security-Policy "default-src self;"; }\n');
  const unrelatedHeader = spawnSync(python, ['-I', '-B', '-X', 'utf8', '-c', guard, filename, owned, `${plan.root}/current/nginx.conf`, plan.hostname], { encoding: 'utf8', windowsHide: true });
  assert.equal(unrelatedHeader.status, 0, unrelatedHeader.stderr);
});
