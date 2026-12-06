import test from 'node:test';
import assert from 'node:assert/strict';
import { desktopMode, isConnectLaunchLink } from '../src/mode.mjs';
import { parseDevArguments } from '../scripts/dev.mjs';

test('legacy launch selectors remain valid as initial workspace navigation', () => {
  assert.deepEqual(desktopMode(['--port', '0']), { mode: 'internal', args: ['--port', '0'] });
  assert.deepEqual(desktopMode(['--qp-mode=connect', '--native-ui-smoke-output=test']), { mode: 'connect', args: ['--native-ui-smoke-output=test'] });
  assert.equal(desktopMode(['--qp-mode', 'internal']).mode, 'internal');
  assert.equal(parseDevArguments(['--qp-mode=connect']).mode, 'connect');
  for (const args of [['--qp-mode=other'], ['--qp-mode'], ['--qp-mode=connect', '--qp-mode=internal']]) assert.throws(() => desktopMode(args));
  assert.equal(isConnectLaunchLink('qp-tunnel://connect'), true);
  for (const url of ['qp-tunnel://connect?command=x', 'qp-tunnel://connect/path', 'https://connect', 'qp-tunnel://connect#x']) assert.equal(isConnectLaunchLink(url), false);
});
