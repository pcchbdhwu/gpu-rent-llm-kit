import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { ROOT, inspectRunningBackend, ownsRunningBackend, readLockPid, resolveRuntimeDir, runWatcher, serverPort } from '../src/server.mjs';
import { browserMode, browserLabels } from '../src/adapters/browser-connection.mjs';
import { startEgo } from './start-ego.mjs';
import { prepareEdge, openEdgePage } from '../src/adapters/windows-edge.mjs';

async function openLocalPage(port, mode) {
  if (mode === 'edge') { await openEdgePage('http://127.0.0.1:'+port+'/'); return; }
  const child = spawn('powershell.exe', ['-NoProfile','-NonInteractive','-Command',
    "Start-Process 'http://127.0.0.1:"+port+"/'"], { windowsHide:true, stdio:'ignore' });
  child.on('error',()=>console.error('请在浏览器打开启动窗口中的本地地址。'));
  child.unref();
}
function install(command) {
  const result = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d','/c',command], { cwd:ROOT,stdio:'inherit' });
  if (result.error || result.status !== 0) throw Error('安装失败，请检查网络后重试。');
}
async function main() {
  const port = serverPort(process.env.AUTODL_WATCH_PORT || '8787');
  const mode = browserMode(process.env.AUTODL_BROWSER_MODE || 'isolated');
  const openDashboard = process.env.AUTODL_OPEN_DASHBOARD !== '0';
  const runtimeDir = resolveRuntimeDir();
  const lock = path.join(runtimeDir,'server.lock');
  console.log('AutoDL 监测台 · '+browserLabels[mode]+'\n本地地址  http://127.0.0.1:'+port+'\n保持本窗口打开，按 Ctrl+C 停止监测。');
  const pid=readLockPid(lock);
  if(pid){
    const info=await inspectRunningBackend(port);
    if(ownsRunningBackend(info,pid,lock) && info.kind==='current' && info.browserMode===mode){
      console.log('此监测台已经运行，沿用原来的任务。');
      if(openDashboard){
        if(mode==='ego'){
          const reply=await info.showDashboard();
          if(!reply.ok)await openLocalPage(port, mode);
        } else await openLocalPage(port, mode);
      }
      return;
    }
  }
  if (mode === 'ego') {
    await startEgo({runtimeDir,portValue:String(port),browserMode:mode,parentPid:process.pid,openDashboard});
    return;
  }
  if (!fs.existsSync(path.join(ROOT,'node_modules','playwright','package.json')))
    install(fs.existsSync(path.join(ROOT,'package-lock.json')) ? 'npm.cmd ci --no-audit --no-fund' : 'npm.cmd install --no-audit --no-fund');
  if (mode==='isolated' && process.env.AUTODL_BROWSER_CHANNEL === 'chromium') {
    const {chromium}=await import('playwright');
    if(!fs.existsSync(chromium.executablePath()))install('npx.cmd --yes playwright install chromium');
  }
  if (mode==='edge') {
    await prepareEdge();
    console.log(process.env.AUTODL_EDGE_AUTO_APPROVE === '1'
      ? '已找到当前 Edge，正在自动确认连接并检查已有的 AutoDL 登录。'
      : '已找到当前 Edge。连接提示中请点“允许”，随后会检查已有的 AutoDL 登录。');
  }
  let complete=false;
  async function openWhenReady(){
    for(let i=0;i<100 && !complete;i++){
      const info=await inspectRunningBackend(port);
      if(ownsRunningBackend(info,readLockPid(lock),lock) && info.browserMode===mode && info.kind==='current'){
        await openLocalPage(port, mode);return;
      }
      await delay(250);
    }
  }
  if(openDashboard) void openWhenReady().catch(()=>{});
  try { await runWatcher({runtimeDir,portValue:String(port),browserMode:mode}); }
  finally { complete=true; }
}
try { await main(); }
catch(error){ console.error(error.message);process.exitCode=1; }
