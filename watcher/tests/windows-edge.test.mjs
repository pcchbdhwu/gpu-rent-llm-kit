import test from 'node:test';
import assert from 'node:assert/strict';
import { findEdgeEndpoint } from '../src/adapters/windows-edge.mjs';

const state = ports => async () => ({ running: true, ports });
function response(port, overrides = {}) {
  return { ok: true, json: async () => ({
    Browser: 'Edg/158.0.4370.61',
    webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/browser/test-session',
    ...overrides,
  }) };
}

test('普通 Edge 自动连接只查询系统返回的本机监听端口', async () => {
  const calls = [];
  const endpoint = await findEdgeEndpoint({
    state: state([43110, 43111]),
    fetchImpl: async (url, options) => {
      calls.push(url);
      assert.equal(options.redirect, 'error');
      return url.includes('43110') ? { ok: false } : response(43111);
    },
  });
  assert.equal(endpoint, 'http://127.0.0.1:43111');
  assert.deepEqual(calls, [
    'http://127.0.0.1:43110/json/version', 'http://127.0.0.1:43111/json/version',
  ]);
});

test('没有 Edge 监听时等待本人授权，探测失败会给出真实失败', async () => {
  let calls = 0;
  const endpoint = await findEdgeEndpoint({
    state: state([]), fetchImpl: async () => { calls++; },
  });
  assert.equal(endpoint, null);
  assert.equal(calls, 0);
  await assert.rejects(() => findEdgeEndpoint({
    state: async () => { throw Error('system lookup unavailable'); },
  }), /system lookup unavailable/);
});

test('自动连接拒绝外部地址、不同端口以及非浏览器服务', async () => {
  for (const overrides of [
    { Browser: 'UnrelatedService/1' },
    { webSocketDebuggerUrl: 'ws://example.com:43111/devtools/browser/id' },
    { webSocketDebuggerUrl: 'ws://127.0.0.1:43112/devtools/browser/id' },
    { webSocketDebuggerUrl: 'ws://user:pass@127.0.0.1:43111/devtools/browser/id' },
    { webSocketDebuggerUrl: 'ws://127.0.0.1:43111/unrelated' },
  ]) {
    const endpoint = await findEdgeEndpoint({
      state: state([43111]), fetchImpl: async () => response(43111, overrides),
    });
    assert.equal(endpoint, null);
  }
});

test('多个普通 Edge 连接要求本人选择，避免自动切换账号', async () => {
  await assert.rejects(() => findEdgeEndpoint({
    state: state([43110, 43111]),
    fetchImpl: async url => response(Number(new URL(url).port)),
  }), /多个 Edge/);
});


test('Edge 本人授权模式返回 HTTP 404 时连接其浏览器 WebSocket', async () => {
  const endpoint = await findEdgeEndpoint({
    state: state([43111]),
    fetchImpl: async () => ({ ok: false, status: 404 }),
  });
  assert.equal(endpoint, 'ws://127.0.0.1:43111/devtools/browser');
});
