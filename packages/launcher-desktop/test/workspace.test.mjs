import test from 'node:test';
import assert from 'node:assert/strict';
import { closeWorkspace, workspaceRoute, trustedWorkspaceFrame } from '../../h2i-client-adapter/electron/workspace-policy.mjs';

function fixture({ lifecycle = {}, status = {}, closeResult = { decision: 'closed' }, failure } = {}) {
  const calls = [];
  return { calls,
    connect: { lifecycle: () => ({ ready: true, busy: false, closing: false, ...lifecycle }),
      async close(options) { calls.push(['connection-close', options]); if (failure) throw failure; return { remoteReleasePending: true }; },
      dispose() { calls.push('connection-dispose'); } },
    publish: { async status() { calls.push('publish-status'); return { busy: false, managedHere: false, ...status }; },
      async close(options) { calls.push(['publish-close', options]); return closeResult; } }
  };
}

test('workspace routes are fixed and IPC trusts only the view own top frame and exact document', () => {
  for (const route of ['connect', 'setup', 'device', 'services', 'topology', 'settings']) assert.equal(workspaceRoute(route), route);
  for (const route of ['internal', 'https://outside.test/', 'connect?token=secret', null, {}]) assert.equal(workspaceRoute(route), null);
  const frame = { url: 'file:///app/ui/index.html' }, contents = { mainFrame: frame };
  assert.equal(trustedWorkspaceFrame({ sender: contents, senderFrame: frame }, contents, frame.url), true);
  assert.equal(trustedWorkspaceFrame({ sender: {}, senderFrame: frame }, contents, frame.url), false);
  assert.equal(trustedWorkspaceFrame({ sender: contents, senderFrame: { url: frame.url } }, contents, frame.url), false);
  assert.equal(trustedWorkspaceFrame({ sender: contents, senderFrame: frame }, contents, frame.url + '?other'), false);
});

test('quit blocks initialization, bridge operations and active publication before touching network ownership', async () => {
  for (const lifecycle of [{ ready: false }, { busy: true }, { closing: true }]) {
    const state = fixture({ lifecycle }); assert.deepEqual(await closeWorkspace(state), { decision: 'busy' }); assert.deepEqual(state.calls, []);
  }
  const state = fixture({ status: { busy: true } });
  assert.deepEqual(await closeWorkspace(state), { decision: 'busy' }); assert.deepEqual(state.calls, ['publish-status']);
});

test('temporary publication cancellation keeps the connection and all handlers intact', async () => {
  const state = fixture({ status: { managedHere: true } });
  assert.deepEqual(await closeWorkspace({ ...state, confirmTemporary: async () => false }), { decision: 'cancelled' });
  assert.deepEqual(state.calls, ['publish-status']);
});

test('quit clears connection resources before backend final guard, without disposing on a late task', async () => {
  const state = fixture({ closeResult: { decision: 'busy' } });
  assert.deepEqual(await closeWorkspace(state), { decision: 'busy' });
  assert.deepEqual(state.calls, ['publish-status', ['connection-close', { dispose: false }], ['publish-close', { confirmTemporary: false }]]);
});

test('failed local cleanup never closes publication or removes connection handlers', async () => {
  const state = fixture({ failure: new Error('ownership retained') });
  await assert.rejects(closeWorkspace(state), /ownership retained/);
  assert.deepEqual(state.calls, ['publish-status', ['connection-close', { dispose: false }]]);
});

test('successful combined and lightweight quit dispose only after confirmed cleanup', async () => {
  const state = fixture({ status: { managedHere: true } });
  assert.deepEqual(await closeWorkspace({ ...state, confirmTemporary: async () => true }), { decision: 'closed', remoteReleasePending: true });
  assert.deepEqual(state.calls, ['publish-status', ['connection-close', { dispose: false }], ['publish-close', { confirmTemporary: true }], 'connection-dispose']);
  const lite = fixture();
  assert.deepEqual(await closeWorkspace({ connect: lite.connect }), { decision: 'closed', remoteReleasePending: true });
  assert.deepEqual(lite.calls, [['connection-close', { dispose: false }], 'connection-dispose']);
  assert.deepEqual(await closeWorkspace({}), { decision: 'closed', remoteReleasePending: false });
});
