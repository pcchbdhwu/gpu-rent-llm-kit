// Ego runs the server in its own Node runtime so the watcher can use the official
// TaskSpace API. The regular Node process owns its lifetime and passes only launcher options.
import { spawn } from 'node:child_process';

export function startEgo(options) {
  const serverURL=new URL('../src/server.mjs',import.meta.url).href;
  return new Promise((resolve,reject)=>{
    const child=spawn('ego-browser',['nodejs'],{stdio:['pipe','inherit','inherit'],windowsHide:true});
    child.once('error',()=>reject(Error('找不到 ego-browser。请安装并打开 Ego Lite，完成首次设置，再重新打开启动器。')));
    child.stdin.on('error',error=>{if(error.code!=='EPIPE')reject(error);});
    child.once('exit',code=>code===0 ? resolve() : reject(Error('Ego 后台已退出，请查看上方连接提示。')));
    child.stdin.end('await (await import('+JSON.stringify(serverURL)+')).runWatcher('+JSON.stringify(options)+');');
  });
}
