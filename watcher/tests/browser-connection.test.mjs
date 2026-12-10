import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { browserMode, localEndpoint } from '../src/adapters/browser-connection.mjs';
import { openEgoContext } from '../src/adapters/ego-page.mjs';
import { AutoDLBrowserAdapter } from '../src/adapters/autodl.mjs';
import { createApplication } from '../src/server.mjs';
import { Store } from '../src/store.mjs';
import { normalizeConfig } from '../src/config.mjs';

function tempDir(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'autodl-connection-test-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('浏览器选择显式解析，CDP 只接受指定的本机监听',()=>{
  assert.equal(browserMode('EGO'),'ego');
  assert.equal(browserMode('CDP'),'cdp');
  assert.equal(browserMode('EDGE'),'edge');
  assert.throws(()=>browserMode('auto'));
  assert.equal(localEndpoint('http://127.0.0.1:9222').port,'9222');
  for(const invalid of ['http://example.com:9222','http://127.0.0.1:9222/json','ws://127.0.0.1:9222','http://' + 'u:p@127.0.0.1:9222','http://127.0.0.1:0'])
    assert.throws(()=>localEndpoint(invalid));
});

test('共享浏览器断开时保留旧专用资料目录及其中内容',async t=>{
  const dir=tempDir(t), folder=path.join(dir,'browser-profile');
  fs.mkdirSync(folder);fs.writeFileSync(path.join(folder,'layout'),'violet');
  for(const mode of ['ego','edge','cdp']){
    const adapter=new AutoDLBrowserAdapter(dir,{mode});
    let closed=false;adapter.context={close:async()=>{closed=true;}};
    const reply=await adapter.logout();
    assert.equal(closed,true);assert.equal(reply.session.state,'not_open');
    assert.equal(fs.readFileSync(path.join(folder,'layout'),'utf8'),'violet');
  }
});

function fakeEgo(t) {
  const tabs=new Map();let serial=0,handed=0,finished=0;
  const newPage=()=>{
    const label='p'+(++serial);let url='about:blank';
    const page={label,url:async()=>url,goto:async href=>{url=href;},close:async()=>{tabs.delete(label);},cdp:async()=>{}};
    tabs.set(label,page);return page;
  };
  newPage();
  const space={spaceId:9,page:id=>tabs.get(id),newPage,pages:async()=>[...tabs.values()],
    finish:async({keep})=>{assert.deepEqual(keep,[]);finished++;},handOff:async()=>{handed++;}};
  for(const [key,value] of Object.entries({taskSpace:async()=>space,takeOverTaskSpace:async id=>{assert.equal(id,9);return space;}})){
    const before=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>{if(before)Object.defineProperty(globalThis,key,before);else delete globalThis[key];});
  }
  return {tabs, get handed(){return handed;},get finished(){return finished;}};
}

test('Ego 的本地控制台不进入 AutoDL 业务页列表，重复打开复用同一标签',async t=>{
  const sdk=fakeEgo(t), context=await openEgoContext();
  await context.showDashboard(8787);await context.showDashboard(8787);
  assert.equal(sdk.tabs.size,2);assert.equal(context.pages().length,1);
  assert.equal(await sdk.tabs.get('p2').url(),'http://127.0.0.1:8787/');
  await context.close();assert.equal(sdk.finished,1);
});

test('Ego 交给本人处理后只在显式恢复时取回，本人持有时不关闭工作空间',async t=>{
  const sdk=fakeEgo(t),context=await openEgoContext();
  await context.handOff();await context.handOff();
  assert.equal(sdk.handed,1);assert.equal(context.handedOff(),true);
  await assert.rejects(()=>context.showDashboard(8787));
  await context.resume();assert.equal(context.handedOff(),false);
  await context.handOff();await context.close();assert.equal(sdk.finished,0);
});

test('从专用浏览器切到 Ego 保留旧任务和点击记录，等待用户确认账号',async t=>{
  const dir=tempDir(t), store=new Store(dir);
  const config=normalizeConfig({action:'observe',gpuModel:'RTX 4090',regions:['西北B区']});
  const task=store.create(config);
  store.patch(task,{state:'reconciling',operation:{stage:'click_started',at:Date.now(),baselineIds:[]}});
  const app=createApplication({runtimeDir:dir,browserMode:'ego',startEngine:false});
  try {
    const saved=app.store.get(task.id);
    assert.equal(saved.state,'paused');assert.equal(saved.operation.stage,'click_started');
    assert.equal(app.store.data.browserMode,'ego');
  } finally {await app.close();}
});
