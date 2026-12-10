import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { ownedTabRelay } from '../src/adapters/owned-cdp.mjs';
const { ws: WebSocket, wsServer: WebSocketServer } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle');

test('owned relay rejects nonlocal browser endpoints', async () => {
  for (const endpoint of ['ws://example.com/devtools/browser', 'ws://u:p@127.0.0.1:9222/devtools/browser', 'ws://127.0.0.1:9222/unrelated'])
    await assert.rejects(ownedTabRelay(endpoint), /local browser/);
});

test('sleeping user tabs are excluded; created tabs attach before their creation response and alone are cleaned up', async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const received = [], cleaned = [];
  server.on('connection', socket => {
    socket.on('message', raw => {
      const message = JSON.parse(raw.toString()); received.push(message);
      const send = value => socket.send(JSON.stringify(value));
      if (message.method === 'Target.createTarget') send({ id: message.id, result: { targetId: 'owned-page' } });
      else if (message.method === 'Target.attachToTarget') {
        send({ method: 'Target.attachedToTarget', params: { sessionId: ('owned-' + 'session'), targetInfo: { targetId: 'owned-page', type: 'page' }, waitingForDebugger: false } });
        send({ id: message.id, result: { sessionId: ('owned-' + 'session') } });
      } else if (message.method === 'Target.getTargets') {
        send({ id: message.id, result: { targetInfos: [{ targetId: 'sleeping-user-page' }, { targetId: 'owned-page' }] } });
      } else if (message.method === 'Target.closeTarget') {
        cleaned.push(message.params.targetId); send({ id: message.id, result: { success: true } });
      } else send({ id: message.id, result: {} });
    });
  });
  const relay = await ownedTabRelay(`ws://127.0.0.1:${server.address().port}/devtools/browser`);
  const client = new WebSocket(relay.endpoint);
  t.after(async () => { client.close(); await relay.close(); for (const socket of server.clients) socket.terminate(); await new Promise(resolve => server.close(resolve)); });
  await once(client, 'open');
  const messages = [], pending = new Map();
  client.on('message', raw => { const m = JSON.parse(raw.toString()); messages.push(m); pending.get(m.id)?.(m); });
  let serial = 1;
  const request = (method, params = {}) => new Promise(resolve => { const id = serial++; pending.set(id, resolve); client.send(JSON.stringify({ id, method, params })); });
  await request('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  assert.equal(received.at(-1).params.autoAttach, false);
  assert.equal(received.at(-1).params.waitForDebuggerOnStart, false);
  assert.deepEqual((await request('Target.getTargets')).result.targetInfos, []);
  const created = await request('Target.createTarget', { url: 'about:blank' });
  assert.equal(created.result.targetId, 'owned-page');
  assert.ok(messages.findIndex(m => m.method === 'Target.attachedToTarget') < messages.findIndex(m => m.id === created.id));
  assert.deepEqual((await request('Target.getTargets')).result.targetInfos, [{ targetId: 'owned-page' }]);
  const closed = once(client, 'close'); await relay.close(); await closed;
  assert.deepEqual(cleaned, ['owned-page']);
});
