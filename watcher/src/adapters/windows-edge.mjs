import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const runFile = promisify(execFile);
const edgeProcessesScript = String.raw`$ErrorActionPreference = 'Stop'
$currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$edgeProcesses = @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object {
  $_.CommandLine -and $_.CommandLine -notmatch '--type=' -and $_.CommandLine -notmatch '--user-data-dir'
} | Where-Object {
  (Invoke-CimMethod -InputObject $_ -MethodName GetOwnerSid).Sid -eq $currentSid
})
$edgeExecutable = @(
  $edgeProcesses | Select-Object -ExpandProperty ExecutablePath
  Get-ItemPropertyValue -LiteralPath 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe' -Name '(default)' -ErrorAction SilentlyContinue
  Get-ItemPropertyValue -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe' -Name '(default)' -ErrorAction SilentlyContinue
) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -First 1
$edgeIds = @($edgeProcesses.ProcessId)
$listeners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object {
  $_.OwningProcess -in $edgeIds -and $_.LocalAddress -eq '127.0.0.1'
})
[PSCustomObject]@{
  executable = $edgeExecutable
  running = $edgeProcesses.Count -gt 0
  ports = @($listeners | Select-Object -ExpandProperty LocalPort -Unique)
} | ConvertTo-Json -Compress`;

export async function edgeState() {
  if (process.platform !== 'win32') throw Error('普通 Edge 自动连接目前支持 Windows。');
  const { stdout } = await runFile('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(edgeProcessesScript, 'utf16le').toString('base64'),
  ], { windowsHide: true, timeout: 15000, maxBuffer: 32768 });
  const state = JSON.parse(stdout.trim());
  if (typeof state.running !== 'boolean' || !Array.isArray(state.ports) ||
      state.ports.some(port => !Number.isInteger(port) || port < 1 || port > 65535))
    throw Error('无法确认当前 Windows 用户的 Edge 连接。');
  return state;
}

export async function findEdgeEndpoint({ state = edgeState, fetchImpl = fetch } = {}) {
  const { ports } = await state();
  const endpoints = [];
  for (const port of ports) {
    const endpoint = 'http://127.0.0.1:' + port;
    try {
      const reply = await fetchImpl(endpoint + '/json/version', {
        redirect: 'error', signal: AbortSignal.timeout(1500),
      });
      // Edge's approval-based server intentionally disables HTTP discovery.
      // Its browser WebSocket still asks the person at the browser to allow access.
      if (reply.status === 404) {
        endpoints.push('ws://127.0.0.1:' + port + '/devtools/browser');
        continue;
      }
      if (!reply.ok) continue;
      const version = await reply.json();
      if (!/^(?:Edg|Edge|Chrome)\/\d+/.test(version.Browser || '')) continue;
      const socket = new URL(version.webSocketDebuggerUrl);
      if (socket.protocol === 'ws:' && ['127.0.0.1', 'localhost'].includes(socket.hostname) &&
          Number(socket.port || '80') === port && !socket.username && !socket.password &&
          !socket.search && !socket.hash && /^\/devtools\/browser\/[\w-]+$/.test(socket.pathname))
        endpoints.push(endpoint);
    } catch { /* A browser may also own an unrelated local service. */ }
  }
  if (endpoints.length > 1) throw Error('发现多个 Edge 连接，请在本次要用的窗口保留远程调试授权，关闭其余窗口的该选项后重试。');
  return endpoints[0] || null;
}

export async function openEdgePage(url) {
  const { executable } = await edgeState();
  if (!executable || !path.isAbsolute(executable) || path.basename(executable).toLowerCase() !== 'msedge.exe')
    throw Error('找不到 Microsoft Edge，请安装后重试。');
  await new Promise((resolve, reject) => {
    const child = spawn(executable, [url], { windowsHide: true, stdio: 'ignore' });
    child.once('error', () => reject(Error('无法打开 Edge，请在浏览器打开启动窗口显示的地址。')));
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

export async function prepareEdge() {
  let endpoint = await findEdgeEndpoint();
  if (endpoint) return endpoint;
  const confirmation = process.env.AUTODL_EDGE_AUTO_APPROVE === '1'
    ? '启动器会自动确认本次连接。' : '连接提示出现后点“允许”。';
  console.log('首次连接需要 Edge 授权。请在平时使用的 Edge 中按 Ctrl+L，输入 edge://inspect/#remote-debugging 并回车。\n勾选“允许对此浏览器实例进行远程调试”。' + confirmation + '\n启动器会自动识别端口，等待两分钟。');
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    await delay(2000);
    endpoint = await findEdgeEndpoint();
    if (endpoint) return endpoint;
  }
  throw Error('尚未获得 Edge 连接。请在 edge://inspect/#remote-debugging 开启允许连接，再双击启动器。若没有该选项，请先更新 Edge。');
}


export function beginEdgeApproval(endpoint) {
  if (process.platform !== 'win32' || process.env.AUTODL_EDGE_AUTO_APPROVE !== '1')
    return async () => {};
  const socket = new URL(endpoint);
  if (socket.protocol !== 'ws:' || socket.hostname !== '127.0.0.1' ||
      socket.pathname !== '/devtools/browser' || !socket.port ||
      socket.username || socket.password || socket.search || socket.hash)
    return async () => {};
  const helper = fileURLToPath(new URL('../../scripts/approve-edge-connection.ps1', import.meta.url));
  const child = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass',
    '-File', helper, '-ClientPid', String(process.pid), '-Port', socket.port,
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 115000 });
  let finished = false, stopping = false, approved = false, output = '';
  let complete;
  const done = new Promise(resolve => { complete = resolve; });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    output = (output + chunk).slice(-4096);
    if (!approved && /(?:^|\r?\n)EDGE_APPROVED=1(?:\r?\n|$)/.test(output)) {
      approved = true;
      console.log('已自动确认 Edge 本次连接。');
    }
  });
  child.once('error', () => {
    finished = true;
    console.log('自动确认暂不可用，请在 Edge 本次连接提示中点“允许”。');
    complete();
  });
  child.once('close', code => {
    if (!finished && !stopping && !approved && code !== 0)
      console.log('自动确认未完成，请在 Edge 本次连接提示中点“允许”。');
    finished = true;
    complete();
  });
  return async () => {
    // Let the acknowledgement flush; never leave a dialog helper after connecting.
    await Promise.race([done, delay(500)]);
    if (!finished) {
      stopping = true;
      child.kill();
      await Promise.race([done, delay(1000)]);
    }
  };
}
