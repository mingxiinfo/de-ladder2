import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const token = 'fixture-ops-token-local-cli-only-123456789';
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'qp-token-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configFile = join(directory, 'runtime.json'), ownerFile = join(directory, 'runtime-owner.json');
  const config = { schemaVersion: 1, profile: { deploymentId: 'fixture-only', internal: { dataDir: directory, ports: { api: 18090 } } },
    secrets: { opsToken: token, databasePassword: 'other-secret-must-stay-private' } };
  await writeFile(configFile, JSON.stringify(config)); await writeFile(ownerFile, JSON.stringify({ schemaVersion: 1, deploymentId: 'fixture-only' }));
  const run = (args = ['admin-token', '--config', configFile]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 10_000, windowsHide: true });
  return { directory, configFile, ownerFile, config, run };
}

test('admin-token CLI reads only a temporary owned runtime and prints only the token without modifying files', async t => {
  const f = await fixture(t), before = await readFile(f.configFile), result = f.run();
  assert.equal(result.error, undefined); assert.equal(result.status, 0); assert.equal(result.stderr, ''); assert.equal(result.stdout, token + '\n');
  assert.deepEqual(await readFile(f.configFile), before);
  assert.deepEqual((await readdir(f.directory)).sort(), ['runtime-owner.json', 'runtime.json']);
});

test('admin-token CLI rejects foreign ownership, malformed configuration and extra arguments without printing secrets', async t => {
  const f = await fixture(t);
  await writeFile(f.ownerFile, JSON.stringify({ schemaVersion: 1, deploymentId: 'foreign' }));
  const wrongOwner = f.run(); assert.equal(wrongOwner.status, 1); assert.equal(wrongOwner.stdout, '');
  await writeFile(f.ownerFile, JSON.stringify({ schemaVersion: 1, deploymentId: 'fixture-only' }));
  f.config.secrets.opsToken = 'invalid-private-secret\n'; await writeFile(f.configFile, JSON.stringify(f.config));
  const invalid = f.run(), missing = f.run(['admin-token', '--config', join(f.directory, 'absent.json')]);
  const extra = f.run(['admin-token', '--config', f.configFile, '--show-all']);
  for (const result of [wrongOwner, invalid, missing, extra]) {
    assert.equal(result.status, 1); assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /fixture-ops-token|invalid-private-secret|other-secret|runtime\.json|absent\.json/);
  }
});
