import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';

// Existing user tabs may be sleeping or unresponsive. Playwright normally waits
// for every tab during connectOverCDP. Attach only tabs created by this connection.
export async function ownedTabRelay(endpoint, { timeout = 120000 } = {}) {
  const url = new URL(endpoint);
  if (url.protocol !== 'ws:' || url.hostname !== '127.0.0.1' || url.username || url.password
    || url.search || url.hash || !/^\/devtools\/browser(?:\/[\w-]+)?$/.test(url.pathname))
    throw Error('Expected a local browser WebSocket');
  // Lazy loading keeps Ego mode usable without installing Playwright locally.
  const { ws: WebSocket, wsServer: WebSocketServer } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle');
  const upstream = new WebSocket(url.href);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { upstream.terminate(); reject(Error('Browser connection timed out')); }, timeout);
    upstream.once('open', () => { clearTimeout(timer); resolve(); });
    upstream.once('error', error => { clearTimeout(timer); reject(error); });
  });
  const route = '/devtools/browser/' + randomUUID();
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, path: route });
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', error => { upstream.close(); reject(error); });
  });
  const owned = new Set(), requests = new Map(), attaching = new Map();
  let client, closing, nextId = 1000000000;
  const send = (socket, message) => { if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message)); };
  const close = () => closing ||= (async () => {
    // Only targets created through this relay are eligible for cleanup.
    for (const targetId of owned) send(upstream, { id: nextId++, method: 'Target.closeTarget', params: { targetId } });
    client?.close(); upstream.close(); server.close();
    const timer = setTimeout(() => { client?.terminate(); upstream.terminate(); }, 1000);
    timer.unref();
  })();
  upstream.on('error', () => { void close(); });
  upstream.on('close', () => { void close(); });
  server.on('connection', socket => {
    if (client) { socket.close(1008, 'One client only'); return; }
    client = socket;
    socket.on('error', () => { void close(); });
    socket.on('close', () => { void close(); });
    socket.on('message', raw => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch { socket.close(1003); return; }
      if (!message.sessionId) {
        if (message.method === 'Target.setAutoAttach') {
          message.params = { ...message.params, autoAttach: false, waitForDebuggerOnStart: false };
        }
        if (['Target.createTarget', 'Target.getTargets'].includes(message.method)) requests.set(message.id, message.method);
      }
      send(upstream, message);
    });
  });
  upstream.on('message', raw => {
    let message;
    try { message = JSON.parse(raw.toString()); } catch { void close(); return; }
    if (attaching.has(message.id)) {
      const original = attaching.get(message.id); attaching.delete(message.id);
      send(client, message.error ? { id: original.id, error: message.error } : original);
      return;
    }
    const method = requests.get(message.id);
    if (method) requests.delete(message.id);
    if (method === 'Target.createTarget' && message.result?.targetId) {
      const targetId = message.result.targetId;
      owned.add(targetId);
      const id = nextId++; attaching.set(id, message);
      // The attached event must reach Playwright before createTarget completes.
      send(upstream, { id, method: 'Target.attachToTarget', params: { targetId, flatten: true } });
      return;
    }
    if (method === 'Target.getTargets' && message.result?.targetInfos)
      message.result.targetInfos = message.result.targetInfos.filter(target => owned.has(target.targetId));
    if (!message.sessionId && message.method === 'Target.attachedToTarget'
      && message.params?.targetInfo?.type === 'page' && !owned.has(message.params.targetInfo.targetId)) return;
    if (message.method === 'Target.targetDestroyed') owned.delete(message.params?.targetId);
    send(client, message);
  });
  return { endpoint: `ws://127.0.0.1:${server.address().port}${route}`, close };
}
