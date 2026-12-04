import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { desktopMode, isConnectLaunchLink, launchConnect } from '../src/mode.mjs';
import { parseDevArguments } from '../scripts/dev.mjs';

test('one desktop entry defaults to publication and removes only its fixed role selector', () => {
  assert.deepEqual(desktopMode(['--port', '0']), { mode: 'internal', args: ['--port', '0'] });
  assert.deepEqual(desktopMode(['--qp-mode=connect', '--native-ui-smoke-output=test']), { mode: 'connect', args: ['--native-ui-smoke-output=test'] });
  assert.equal(desktopMode(['--qp-mode', 'internal']).mode, 'internal');
  assert.equal(parseDevArguments(['--qp-mode=connect']).mode, 'connect');
  for (const args of [['--qp-mode=other'], ['--qp-mode'], ['--qp-mode=connect', '--qp-mode=internal']]) assert.throws(() => desktopMode(args));
  assert.equal(isConnectLaunchLink('qp-tunnel://connect'), true);
  for (const url of ['qp-tunnel://connect?command=x', 'qp-tunnel://connect/path', 'https://connect', 'qp-tunnel://connect#x']) assert.equal(isConnectLaunchLink(url), false);
});

test('Connect handoff uses the same executable, no shell or inherited Node override, and its own instance lock', () => {
  let invocation, unref = false;
  const spawnProcess = (...args) => { invocation = args; const child = new EventEmitter(); child.unref = () => { unref = true; }; return child; };
  const executable = process.execPath, entry = join(process.cwd(), 'packages/launcher-desktop/electron/main.mjs');
  launchConnect({ packaged: true, executable, entry }, { spawnProcess, env: { PATH: 'kept', NODE_OPTIONS: 'bad', node_path: 'bad', ELECTRON_RUN_AS_NODE: '1', QP_TUNNEL_SOURCE_ROOT: 'bad' } });
  assert.equal(invocation[0], executable); assert.deepEqual(invocation[1], ['--qp-mode=connect']);
  assert.equal(invocation[2].shell, false); assert.equal(invocation[2].windowsHide, false); assert.deepEqual(invocation[2].env, { PATH: 'kept' }); assert.equal(unref, true);
  launchConnect({ packaged: false, executable, entry }, { spawnProcess }); assert.deepEqual(invocation[1], [entry, '--qp-mode=connect']);
  assert.throws(() => launchConnect({ packaged: false, executable, entry: 'relative' }, { spawnProcess }));
});
