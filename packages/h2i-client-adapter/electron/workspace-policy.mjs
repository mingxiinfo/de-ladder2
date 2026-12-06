export const workspaceRoutes = Object.freeze(['connect', 'setup', 'device', 'services', 'topology', 'settings']);
export const workspaceRoute = value => workspaceRoutes.includes(value) ? value : null;

export function trustedWorkspaceFrame(event, webContents, pageUrl) {
  return event.sender === webContents && event.senderFrame === webContents.mainFrame && event.senderFrame.url === pageUrl;
}

/** Keep both controllers usable if a late backend task prevents the final quit. */
export async function closeWorkspace({ connect, publish, confirmTemporary = async () => false }) {
  const state = connect?.lifecycle();
  if (state && (!state.ready || state.busy || state.closing)) return { decision: 'busy' };
  const status = publish ? await publish.status() : null;
  if (publish && (!status || status.busy)) return { decision: 'busy' };
  const temporary = status?.managedHere === true;
  if (temporary && !await confirmTemporary()) return { decision: 'cancelled' };
  const connection = await connect?.close({ dispose: false });
  if (publish) {
    const result = await publish.close({ confirmTemporary: temporary });
    if (result.decision !== 'closed') return result;
  }
  await connect?.dispose();
  return { decision: 'closed', remoteReleasePending: connection?.remoteReleasePending === true };
}
