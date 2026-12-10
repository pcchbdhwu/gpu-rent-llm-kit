import { EventEmitter } from 'node:events';
import { findEdgeEndpoint, beginEdgeApproval } from './windows-edge.mjs';
import { ownedTabRelay } from './owned-cdp.mjs';

export function browserMode(value='isolated') {
  value=String(value).toLowerCase();
  if (!['ego','edge','cdp','isolated'].includes(value)) throw Error('浏览器模式只支持 ego、edge、cdp 或 isolated');
  return value;
}
export const browserLabels = {ego:'Ego',edge:'Microsoft Edge（当前登录）',cdp:'已连接的 Chromium 浏览器',isolated:'专用浏览器'};

export function localEndpoint(value) {
  // Explicit endpoints must use the loopback interface.
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/.test(value || '')) throw Error('请设置 AUTODL_CDP_ENDPOINT，例如 http://127.0.0.1:9222');
  const url=new URL(value);
  if (url.port === '0') throw Error('浏览器连接需要指定有效的本机端口');
  return url;
}
export async function openCdpContext(value, { timeout = 10000 } = {}) {
  const endpoint=localEndpoint(value);
  const response=await fetch(new URL('/json/version',endpoint),{redirect:'error',signal:AbortSignal.timeout(4000)});
  if(!response.ok)throw Error('浏览器尚未提供本机连接');
  const socket=new URL((await response.json()).webSocketDebuggerUrl);
  if(socket.protocol!=='ws:' || !['127.0.0.1','localhost'].includes(socket.hostname) || (socket.port || '80')!==(endpoint.port || '80') ||
      socket.username || socket.password || socket.search || socket.hash || !/^\/devtools\/browser\/[\w-]+$/.test(socket.pathname)) throw Error('浏览器返回了非预期的连接地址');
  socket.hostname='127.0.0.1';
  return connectBrowserSocket(socket.href, timeout);
}

async function connectBrowserSocket(value, timeout) {
  const socket = new URL(value);
  if (socket.protocol !== 'ws:' || socket.hostname !== '127.0.0.1' ||
      socket.username || socket.password || socket.search || socket.hash ||
      !/^\/devtools\/browser(?:\/[\w-]+)?$/.test(socket.pathname))
    throw Error('浏览器连接地址无效。');
  const { chromium }=await import('playwright');
  const browser=await chromium.connectOverCDP(socket.href,{noDefaults:true,timeout});
  const context=browser.contexts()[0], owned=new Set(), scope=new EventEmitter();
  if(!context){await browser.close();throw Error('此浏览器没有可用的常规窗口');}
  scope.pages=()=>[...owned].filter(page=>!page.isClosed());
  scope.newPage=async()=>{
    const page=await context.newPage();
    owned.add(page);page.once('close',()=>owned.delete(page));
    try {
      // AutoDL's inventory form needs a wide layout even in a narrow Edge window.
      await page.setViewportSize({ width: 1440, height: 1000 });
      // Existing-browser connections omit Playwright defaults. Restore active
      // rendering on owned tabs so background animation-frame checks can finish.
      const session = await context.newCDPSession(page);
      page.once('close', () => { void session.detach().catch(() => {}); });
      await session.send('Emulation.setFocusEmulationEnabled', { enabled: true });
      return page;
    } catch (error) {
      await page.close().catch(() => {});
      throw error;
    }
  };
  browser.once('disconnected',()=>scope.emit('close'));
  scope.close=async()=>{
    try { await Promise.allSettled([...owned].map(page=>page.close())); }
    finally { await browser.close(); } // connectOverCDP disconnects the client transport.
  };
  return scope;
}

export async function openEdgeContext() {
  const endpoint = await findEdgeEndpoint();
  if (!endpoint) throw Error('请在 Edge 的 edge://inspect/#remote-debugging 勾选允许连接，然后点“重新检查登录”。');
  if (!endpoint.startsWith('ws:')) return openCdpContext(endpoint, { timeout: 120000 });
  const stopApproval = beginEdgeApproval(endpoint);
  let relay;
  try {
    relay = await ownedTabRelay(endpoint);
    const context = await connectBrowserSocket(relay.endpoint, 120000);
    const close = context.close;
    context.close = async () => { try { await close(); } finally { await relay.close(); } };
    context.once('close', () => { void relay.close(); });
    return context;
  } catch (error) { await relay?.close(); throw error; }
  finally { await stopApproval(); }
}
