import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const source = await readFile(new URL('../scripts/smoke-topology-ui.cjs', import.meta.url), 'utf8');
const failureHandler = source.slice(source.indexOf('async function failSmoke('), source.indexOf('\n(async () =>'));
assert.ok(failureHandler.startsWith('async function failSmoke('));

async function failureProcess(t, { cleanup = '', logFailure = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'qp-smoke-failure-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixture = `
    const { mkdir, writeFile: write } = require('node:fs/promises');
    const { join } = require('node:path');
    const output = process.argv[1], errors = ['renderer fixture'];
    const writeFile = ${logFailure ? "async () => { throw new Error('disk unavailable'); }" : 'write'};
    const app = { exit: code => process.exit(code) };
    const window = { isDestroyed: () => false, destroy: () => require('node:fs').writeFileSync(join(output, 'window-closed'), '') };
    const server = { close: async () => { await write(join(output, 'server-closed'), ''); ${cleanup} } };
    ${failureHandler}
    process.once('message', () => { void failSmoke(new Error('original fixture failure')); });
    process.send('ready');
  `;
  const child = spawn(process.execPath, ['-e', fixture, directory], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let startupError = ''; child.stderr.on('data', chunk => { startupError += chunk; });
  const exited = once(child, 'exit');
  await Promise.race([once(child, 'message'), exited.then(([code]) => { throw new Error(`Fixture exited before ready (${code}): ${startupError}`); })]);
  // Reproduce the GUI parent disappearing before failure reporting begins.
  const pipesClosed = Promise.all([once(child.stdout, 'close'), once(child.stderr, 'close')]);
  child.stdout.destroy(); child.stderr.destroy(); await pipesClosed; child.send('fail');
  const [code, signal] = await exited;
  assert.equal(code, 1); assert.equal(signal, null);
  return directory;
}

test('closed parent pipes preserve the original failure and complete window/server cleanup', { timeout: 10000 }, async t => {
  const directory = await failureProcess(t);
  const log = await readFile(join(directory, 'error.txt'), 'utf8');
  assert.match(log, /original fixture failure/); assert.match(log, /renderer fixture/); assert.doesNotMatch(log, /EPIPE/);
  await readFile(join(directory, 'window-closed')); await readFile(join(directory, 'server-closed'));
});

test('unwritable failure log still closes the test window and server', { timeout: 10000 }, async t => {
  const directory = await failureProcess(t, { logFailure: true });
  await readFile(join(directory, 'window-closed')); await readFile(join(directory, 'server-closed'));
});

test('rejected server cleanup preserves the original failure and exits nonzero', { timeout: 10000 }, async t => {
  const directory = await failureProcess(t, { cleanup: "throw new Error('cleanup failure');" });
  assert.match(await readFile(join(directory, 'error.txt'), 'utf8'), /original fixture failure/);
});

test('a stuck cleanup cannot leave a smoke process running indefinitely', { timeout: 10000 }, async t => {
  const directory = await failureProcess(t, { cleanup: 'await new Promise(() => {});' });
  assert.match(await readFile(join(directory, 'error.txt'), 'utf8'), /original fixture failure/);
});
