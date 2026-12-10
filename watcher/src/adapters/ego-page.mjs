// Ego owns the browser and its login. This module only operates pages allocated to this watcher.
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';

const ORIGIN = 'https://www.autodl.com';
const literal = value => value === undefined ? 'undefined' : JSON.stringify(value);
const visible = node => !!node.getClientRects().length && getComputedStyle(node).visibility === 'visible';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// This selector subset covers the AutoDL adapter's CSS, role and text queries.
// Resolve nested selectors against the previous matches, including :visible on ancestors.
function findCss(roots, selector) {
  const result = new Set();
  for (const branch of selector.split(/,\s*/)) {
    let nodes = roots;
    for (const [i, piece] of branch.split(':visible').entries()) {
      if (i) nodes = nodes.filter(n => n.getClientRects().length && getComputedStyle(n).visibility === 'visible');
      if (piece.trim()) nodes = nodes.flatMap(n => [...n.querySelectorAll(piece.trim())]);
    }
    for (const node of nodes) result.add(node);
  }
  return [...result];
}

class SelectorRoot {
  constructor(page, expression) { this.page = page; this.expression = expression; }
  locator(css) { return new Locator(this.page, '(' + findCss + ')(' + this.expression + ',' + literal(css) + ')'); }
  getByRole(role, { name, exact = false } = {}) {
    const css = { button: 'button,[role="button"],input[type="button"],input[type="submit"]',
      dialog: 'dialog,[role="dialog"]', spinbutton: 'input[type="number"],[role="spinbutton"]' }[role];
    if (!css) throw Error('不支持的 AutoDL 控件类型');
    let query = this.locator(css).filter({ visible: true });
    if (name !== undefined) query = query.where((node, spec) => {
      const labelled = (node.getAttribute('aria-labelledby') || '').split(/\s+/).map(id => document.getElementById(id)?.textContent || '').join(' ').trim();
      const label = (labelled || node.getAttribute('aria-label') || (node.matches('input') ? node.value : node.innerText) || '').replace(/\s+/g, ' ').trim();
      return spec.exact ? label === spec.name : label.includes(spec.name);
    }, { name, exact });
    return query;
  }
  getByText(text, { exact = false } = {}) {
    return this.locator('*').where((node, spec) => {
      const matches = n => {
        const value = (n.textContent || '').trim().replace(/\s+/g, ' ');
        return spec.exact ? value === spec.text : value.includes(spec.text);
      };
      return !node.matches('script,style') && matches(node) && ![...node.children].some(matches);
    }, {text, exact});
  }
}

class Locator extends SelectorRoot {
  where(test, arg) { return new Locator(this.page, '(' + this.expression + ').filter(n=>(' + test + ')(n,' + literal(arg) + '))'); }
  filter({ hasText, has, visible: shown } = {}) {
    let q = this;
    if (hasText instanceof RegExp) q = q.where((n, re) => new RegExp(re.source, re.flags).test(n.textContent), {source:hasText.source,flags:hasText.flags});
    else if (typeof hasText === 'string') q = q.where((n,s) => n.textContent.toLowerCase().includes(s.toLowerCase()), hasText);
    if (has) q = new Locator(this.page, '(' + q.expression + ').filter(n=>(' + has.expression + ').some(child=>child!==n && n.contains(child)))');
    if (shown !== undefined) q = new Locator(this.page, '(' + q.expression + ').filter(n=>(' + visible + ')(n)===' + !!shown + ')');
    return q;
  }
  or(other) { return new Locator(this.page, 'Array.from(new Set([...(' + this.expression + '),...(' + other.expression + ')]))'); }
  nth(i) { return new Locator(this.page, '[(' + this.expression + ').at(' + Number(i) + ')].filter(Boolean)'); }
  first() { return this.nth(0); }
  evaluateAll(fn, arg) { return this.page.evalSource('(' + fn + ')((' + this.expression + '),' + this.page.encode(arg) + ')'); }
  evaluate(fn, arg) {
    return this.page.evalSource('(() => {const ns=(' + this.expression + ');if(ns.length!==1)throw Error("页面控件已改变，匹配数 "+ns.length);return (' + fn + ')(ns[0],' + this.page.encode(arg) + ');})()');
  }
  count() { return this.evaluateAll(nodes => nodes.length); }
  innerText() { return this.evaluate(n=>n.innerText); }
  allInnerTexts() { return this.evaluateAll(ns=>ns.map(n=>n.innerText)); }
  inputValue() { return this.evaluate(n=>n.value); }
  isEnabled() { return this.evaluate(n=>!n.matches(':disabled, .is-disabled') && !n.closest('[aria-disabled="true"]')); }
  isChecked() { return this.evaluate(n=>!!n.checked); }
  blur() { return this.evaluate(n=>n.blur()); }
  scrollIntoViewIfNeeded() { return this.evaluate(n=>n.scrollIntoView({block:'nearest',inline:'nearest'})); }
  async waitFor({state='visible',timeout=this.page.timeout}={}) {
    const deadline=Date.now()+timeout;
    do {
      if (await this.evaluateAll((nodes, state)=>state==='visible' ? nodes.some(n=>n.getClientRects().length && getComputedStyle(n).visibility==='visible') : nodes.length>0,state)) return;
      await pause(100);
    } while(Date.now()<deadline);
    throw Error('等待 AutoDL 页面控件超时');
  }
  async elementHandles() {
    const prefix=randomUUID(), key=this.page.registry;
    const ids=await this.evaluateAll((nodes,{prefix,key})=>{
      const refs=window[key] ??= new Map();
      return nodes.map((node,i)=>{const id=prefix+'-'+i;refs.set(id,node);return id;});
    },{prefix,key});
    return ids.map(id=>new PinnedElement(this.page,id));
  }
  async elementHandle() {
    const handles=await this.elementHandles();
    if(handles.length===1)return handles[0];
    await Promise.all(handles.map(h=>h.dispose()));
    throw Error('需要唯一的 AutoDL 页面控件');
  }
  async click(options) {
    const h=await this.elementHandle();
    try { await h.click(options); } finally { await h.dispose(); }
  }
  async fill(value) {
    const h=await this.elementHandle();
    try { await h.fill(value); } finally { await h.dispose(); }
  }
}

class PinnedElement {
  constructor(page,id) { this.page=page; this.id=id; }
  reference() { return 'ref(' + literal(this.id) + ')'; }
  evaluate(fn,arg) { return this.page.evalSource('(' + fn + ')(' + this.reference() + ',' + this.page.encode(arg) + ')'); }
  innerText() { return this.evaluate(n=>n.innerText); }
  // The adapter checks event.isTrusted on paid controls. Use Ego's native input
  // while a capture listener prevents a re-render from redirecting the click.
  async click({timeout=this.page.timeout}={}) {
    const attribute='data-autodl-action-'+randomUUID();
    const key=this.page.registry, deadline=Date.now()+timeout;
    await this.evaluate((el,{attribute,key,deadline})=>{
      const refs=window[key];
      if(Date.now()>=deadline || !el.isConnected || el.ownerDocument!==document) throw Error('待点击控件已失效');
      const address=location.href;
      const events=['pointerdown','mousedown','mouseup','click'];
      const state={blocked:false,clicked:false};
      const guard=event=>{
        if(!event.isTrusted)return;
        const path=event.composedPath();
        if(!path.includes(el) && !path.some(n=>n.hasAttribute?.(attribute))) {
          // A person used another control. Revoke this marker and let their input through.
          state.blocked=true;el.removeAttribute(attribute);return;
        }
        if(state.blocked || !el.isConnected || location.href!==address || Date.now()>=deadline || !event.composedPath().includes(el)
            || el.matches(':disabled,.is-disabled') || el.closest('[aria-disabled="true"],[inert]')) {
          event.preventDefault();event.stopImmediatePropagation();state.blocked=true;
        } else if(event.type==='click')state.clicked=true;
      };
      const cleanup=()=>{
        el.removeAttribute(attribute);
        for(const type of events)window.removeEventListener(type,guard,true);
        clearTimeout(timer);refs.delete(attribute);
      };
      el.setAttribute(attribute,'');
      for(const type of events)window.addEventListener(type,guard,true);
      const timer=setTimeout(cleanup,Math.max(1,deadline-Date.now())+1000);
      refs.set(attribute,{state,cleanup});
    },{attribute,key,deadline});
    try {
      const remaining=deadline-Date.now();
      if(remaining<=0)throw Error('页面操作时限已到');
      await this.page.sdk.click('['+attribute+']',{timeout:remaining,label:'操作已核验的 AutoDL 控件'});
      const state=await this.page.evalSource('window['+literal(key)+']?.get('+literal(attribute)+')?.state');
      if(state && (state.blocked || !state.clicked))throw Error('已核验的控件没有收到本次点击');
    } finally {
      await this.page.evalSource('window['+literal(key)+']?.get('+literal(attribute)+')?.cleanup()').catch(()=>{});
    }
  }
  async fill(value) {
    const attribute='data-autodl-input-'+randomUUID();
    await this.evaluate((el,a)=>{if(!el.isConnected || !el.matches('input,textarea'))throw Error('输入框已改变');el.setAttribute(a,'');},attribute);
    try { await this.page.sdk.fill('['+attribute+']',value); }
    finally { await this.evaluate((el,a)=>el.removeAttribute(a),attribute).catch(()=>{}); }
  }
  dispose() { return this.page.evalSource('window['+literal(this.page.registry)+']?.delete('+literal(this.id)+')').catch(()=>{}); }
}

class EgoPage extends EventEmitter {
  constructor(sdk,url,context) {
    super(); this.sdk=sdk; this.address=url; this.context=context; this.closed=false;
    this.registry='__autodl_'+randomUUID();this.timeout=12000;this.navigationTimeout=30000;
    this.root=new SelectorRoot(this,'[document]');
    this.keyboard={press:key=>this.sdk.keyboard.press(key)};
  }
  locator(...args) { return this.root.locator(...args); }
  getByRole(...args) { return this.root.getByRole(...args); }
  getByText(...args) { return this.root.getByText(...args); }
  setDefaultTimeout(ms) { this.timeout=ms; }
  setDefaultNavigationTimeout(ms) { this.navigationTimeout=ms; }
  url() { return this.address; }
  isClosed() { return this.closed; }
  markClosed() { if(!this.closed){ this.closed=true; this.emit('close'); } }
  async close() { if(!this.closed) { await this.sdk.close(); this.markClosed(); } }
  reveal() { return this.sdk.cdp('Page.bringToFront'); }
  async bringToFront() { /* TaskSpace controls its own tabs. Background work never focuses the desktop. */ }
  async goto(url,options={}) {
    if(new URL(url).origin!==ORIGIN)throw Error('监测台仅打开 AutoDL 官方页面');
    const result=await this.sdk.goto(url,{timeout:this.navigationTimeout,...options});
    this.address=await this.sdk.url();
    return Number.isInteger(result?.status) ? {status:()=>result.status} : null;
  }
  waitForLoadState(...args) { return this.sdk.waitForLoadState(...args); }
  async waitForURL(pattern) { await this.sdk.waitForURL(pattern,{timeout:this.navigationTimeout}); this.address=await this.sdk.url(); }
  waitForFunction(fn,arg,options) { return this.sdk.waitForFunction(fn,arg,options); }
  encode(value) {
    if(value instanceof PinnedElement) {
      if(value.page!==this)throw Error('页面元素来源已改变');
      return value.reference();
    }
    if(Array.isArray(value))return '['+value.map(v=>this.encode(v)).join(',')+']';
    return literal(value);
  }
  async evalSource(source) {
    const key=literal(this.registry);
    const script='(async()=>{if(location.origin!==' + literal(ORIGIN) + ')return {outside:true,url:location.href};' +
      'const ref=id=>{const n=window['+key+']?.get(id);if(!n?.isConnected)throw Error("页面元素已被替换，请重新核验");return n;};' +
      'return {url:location.href,value:await ('+source+')};})()';
    let out;
    try { out=await this.sdk.evaluate(script); }
    catch(error){ await this.context.checkClosed(this); throw error; }
    this.address=out.url;
    if(out.outside)throw Error('当前标签页已离开 AutoDL');
    return out.value;
  }
  evaluate(fn,arg) { return this.evalSource('('+fn+')('+this.encode(arg)+')'); }
}

export async function openEgoContext() {
  if(typeof globalThis.taskSpace!=='function')throw Error('请通过启动监测台.cmd 启动 Ego 连接');
  const space=await globalThis.taskSpace('AutoDL 监测台 '+randomUUID().slice(0,8));
  const context=new EventEmitter(), pages=new Map();
  let active=space, handedOff=false, closed=false, dashboard;
  const add=async sdk=>{
    const page=new EgoPage(sdk,await sdk.url(),context);
    pages.set(sdk.label,page);page.once('close',()=>pages.delete(sdk.label));return page;
  };
  function end(){if(!closed){closed=true;for(const p of [...pages.values()])p.markClosed();context.emit('close');}}
  context.pages=()=>[...pages.values()];
  context.newPage=async()=>add(await active.newPage());
  context.handedOff=()=>handedOff;
  context.showDashboard=async port=>{
    if(!Number.isInteger(port)||port<1||port>65535)throw Error('本地监测端口无效');
    if(handedOff)throw Error('Ego 正在等待人工处理，请使用启动窗口中的本地地址');
    const local='http://127.0.0.1:'+port+'/';
    const entries=await active.pages();
    if(!dashboard || !entries.some(p=>p.label===dashboard.label)){
      dashboard=await active.newPage();
      await dashboard.goto(local,{timeout:12000});
    } else if (await dashboard.url()!==local) await dashboard.goto(local,{timeout:12000});
    else await dashboard.cdp('Page.bringToFront');
  };
  context.refresh=async()=>{
    if(handedOff || closed)return;
    let activePages;
    try {activePages=await active.pages();}
    catch(error){if(!(await globalThis.listTaskSpaces()).some(s=>s.id===space.spaceId)){end();return;}throw error;}
    const labels=new Set(activePages.map(p=>p.label));
    for(const [label,page] of pages) {
      if(!labels.has(label)) page.markClosed(); else page.address=await page.sdk.url();
    }
  };
  context.checkClosed=async page=>{
    if(handedOff || closed)return;
    try {
      const labels=new Set((await active.pages()).map(s=>s.label));
      if(!labels.has(page.sdk.label))page.markClosed();
    } catch { if(!(await globalThis.listTaskSpaces()).some(s=>s.id===space.spaceId))end(); }
  };
  context.handOff=async()=>{ if(!handedOff){await active.handOff();handedOff=true;} };
  context.resume=async()=>{ if(handedOff){active=await globalThis.takeOverTaskSpace(space.spaceId);handedOff=false;} };
  context.close=async()=>{ try { if(!closed && !handedOff)await active.finish({keep:[]}); } finally {end();} };
  try { await add(space.page('p1')); return context; } catch(error){await context.close().catch(()=>{});throw error;}
}
