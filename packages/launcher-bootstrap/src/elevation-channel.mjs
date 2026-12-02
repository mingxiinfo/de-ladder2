import { createHmac, timingSafeEqual } from 'node:crypto';

export const elevationError = (message, status = 409) => Object.assign(new Error(message), { status });
export const proof = (secret, role, id) => createHmac('sha256', secret).update(`${role}:${id}`).digest('hex');
export function authentic(actual, expected) {
  return typeof actual === 'string' && /^[a-f0-9]{64}$/.test(actual)
    && timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

/** One authenticated local pipe; values are never logged or written to task records. */
export function messages(socket, receive, disconnected = () => {}) {
  let buffer = '', ended = false;
  socket.setEncoding('utf8');
  socket.on('data', chunk => {
    buffer += chunk;
    if (Buffer.byteLength(buffer) > 2 * 1024 * 1024) { socket.destroy(); return; }
    let end;
    while ((end = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      let value; try { value = JSON.parse(line); } catch { socket.destroy(); return; }
      if (!value || typeof value !== 'object' || Array.isArray(value)) { socket.destroy(); return; }
      Promise.resolve(receive(value)).catch(() => socket.destroy());
    }
  });
  socket.on('error', () => {});
  socket.once('close', () => { if (!ended) { ended = true; buffer = ''; disconnected(); } });
  return value => { if (!socket.destroyed) socket.write(JSON.stringify(value) + '\n'); };
}

export function runtimeRpc(socket, send) {
  const pending = new Map(), listeners = new Set(); let nextId = 0, connected = true;
  const receive = message => {
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id); clearTimeout(request.timer);
    if (message.error) request.reject(Object.assign(elevationError(message.error, message.status || 503), /^[A-Z][A-Z0-9_]{0,79}$/.test(message.code || '') ? { code: message.code } : {}));
    else request.resolve(message.result);
  };
  const disconnected = () => {
    if (!connected) return;
    connected = false;
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(elevationError('管理员安装会话已断开。请检查安装记录后重新授权。', 503)); }
    pending.clear();
    for (const listener of listeners) { try { listener(); } catch {} }
    listeners.clear();
  };
  return {
    receive, disconnected, get connected() { return connected && !socket.destroyed; },
    onDisconnect(listener) { if (connected && !socket.destroyed) listeners.add(listener); else queueMicrotask(listener); return () => listeners.delete(listener); },
    call(method, args = []) {
      if (!connected || socket.destroyed) return Promise.reject(elevationError('管理员安装会话已断开。请检查安装记录后重新授权。', 503));
      return new Promise((resolve, reject) => {
        const id = String(++nextId), timer = setTimeout(() => { pending.delete(id); reject(elevationError('管理员会话仍在处理，请检查任务状态后重试。', 503)); }, 120000);
        pending.set(id, { resolve, reject, timer }); send({ type: 'request', id, method, args });
      });
    },
    disconnect() { socket.end(); disconnected(); }
  };
}
