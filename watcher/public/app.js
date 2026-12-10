'use strict';
/*
 * AutoDL 监测台 · 便携版前端
 * 纯原生 DOM，无第三方依赖、无外链资源、无内联样式（后台 CSP 只允许 'self'）。
 * 所有请求都发往同源 /api/*；本地访问令牌由后台注入到 <meta name="local-token">。
 */
(() => {
  /* ------------------------------------------------------------------ 基础工具 */
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => HTML_ESCAPES[c]);

  const rawToken = $('meta[name="local-token"]')?.getAttribute('content') || '';
  // 后台注入的是 64 位十六进制；未注入时保留占位符，此时不发送令牌头（例如被静态服务器直接打开）。
  const TOKEN = /^[0-9a-f]{32,128}$/i.test(rawToken.trim()) ? rawToken.trim() : '';

  const time = value => {
    const ms = typeof value === 'string' ? Date.parse(value) : value;
    return Number.isFinite(ms) && ms > 0
      ? new Date(ms).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      : '—';
  };
  const num = n => Number.isFinite(n) ? String(Math.round(n * 100) / 100) : '—';

  /* ------------------------------------------------------------------ 常量 */
  // 后台不可用时至少还能选地区；用于离线展示，不代表实时库存。
  const FALLBACK_REGIONS = ['北京B区', '西北B区', '重庆A区', '内蒙B区', '北京A区', '佛山区', 'V100专区', 'A800专区'];
  const MUSA_REGION = '摩尔线程专区'; // 便携版没有 MUSA 镜像选择，暂不开放
  const POLL = { min: 60, max: 300, def: 60 };
  const DEFAULT_CUDA = '12.8'; // RTX 5090 等 Blackwell 卡需要 CUDA 12.8+
  const CUDA_RE = /^\d{1,2}\.\d{1,2}$/;
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const PLACEHOLDER_INSTANCE_ID = 'REPLACE-WITH-YOUR-INSTANCE-ID';

  const ENDPOINTS = {
    state: '/api/state',
    tasks: '/api/tasks',
    receipts: '/api/receipts',
    notificationsRead: '/api/notifications/read',
    openBrowser: '/api/browser/open',
    checkLogin: '/api/browser/check',
  };
  // 只调用后台真实存在的路由；没有 /start、/delete，不要再去 404 探测。
  const TASK_ACTIONS = {
    resume: 'resume',
    pause: 'pause',
    cancel: 'cancel',
    recheck: 'recheck',
    attach: 'attach',
  };
  const TERMINAL_STATES = ['cancelled', 'canceled', 'expired', 'completed'];
  const RECONCILE_STATES = ['reconciling', 'unknown', 'unverified'];
  const RUNNING_STATES = ['queued', 'watching', 'preparing', 'submitting', 'verifying', 'running', 'pending'];

  const PRESETS = {
    value24g: {
      mode: 'create',
      models: ['RTX 5090', 'vGPU-32GB', 'RTX 4090', 'RTX 4090D'],
      minVramGiB: 24, minRamGiB: 28, minDataDiskGiB: 50,
    },
    lite: {
      mode: 'create',
      models: ['RTX 3090', 'RTX 4090D', 'vGPU-32GB'],
      minVramGiB: 24, minRamGiB: 16, minDataDiskGiB: 50,
    },
    poweron: { mode: 'power_on', models: [], focus: 'targetInstanceId' },
  };

  const LOGIN_VIEW = {
    ready: { tone: 'ok', label: '已登录' },
    checking: { tone: 'wait', label: '正在核验登录' },
    human_required: { tone: 'warn', label: '验证码需人工处理' },
    captcha_required: { tone: 'warn', label: '验证码需人工处理' },
    captcha: { tone: 'warn', label: '验证码需人工处理' },
    expired: { tone: 'warn', label: '登录已失效，请重新登录' },
    login_required: { tone: 'warn', label: '待人工登录' },
    not_open: { tone: 'idle', label: '待人工登录' },
    unavailable: { tone: 'idle', label: '待人工登录' },
    unknown: { tone: 'idle', label: '待人工登录（未核验）' },
    network_blocked: { tone: 'warn', label: '网络异常，请重试' },
    instance_list_unavailable: { tone: 'warn', label: '实例列表打不开，需人工处理' },
    error: { tone: 'warn', label: '登录检查失败，请重试' },
  };

  const view = {
    healthy: false,
    browser: {},
    tasks: [],
    receipts: [],
    receiptsState: 'idle', // idle | ok | missing | error
    notifications: [],
    notificationsReadRequest: null,
    recheckResults: new Map(),
    regions: FALLBACK_REGIONS,
    regionsSignature: '',
    busy: false,
    stateRequest: null,
    receiptsRequest: null,
  };

  /* ------------------------------------------------------------------ 网络 */
  async function request(path, { method = 'GET', body, timeout = 25000 } = {}) {
    const headers = {};
    if (TOKEN) headers['X-Local-Token'] = TOKEN;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeout) : undefined;
    const response = await fetch(path, {
      method, headers, signal, cache: 'no-store', credentials: 'same-origin', redirect: 'error',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let data = null;
    if (text) { try { data = JSON.parse(text); } catch { data = null; } }
    if (!response.ok || data === null) {
      const error = new Error((data && data.message) || (response.status === 404 ? '后台没有这个接口（可能仍在运行旧版）' : `请求失败（HTTP ${response.status}）`));
      error.status = response.status;
      error.code = (data && data.error) || '';
      throw error;
    }
    return data;
  }

  const isNotFound = error => error && (error.status === 404 || error.code === 'NOT_FOUND');

  async function taskAction(id, action, body = {}) {
    const route = TASK_ACTIONS[action];
    if (!route) throw new Error(`未知任务操作：${action}`);
    // confirmed 是后台需要的确认字段；confirm 为旧版别名，一并带上不影响任何一路。
    return request(`/api/tasks/${encodeURIComponent(id)}/${route}`, {
      method: 'POST', body: { ...body, confirmed: true, confirm: true },
    });
  }

  /* ------------------------------------------------------------------ 表单读取 */
  const form = () => $('#task-form');
  const field = name => form().elements[name];
  const text = name => String(field(name)?.value ?? '').trim();
  const optionalNumber = name => {
    const raw = text(name);
    if (!raw) return undefined;
    const value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
  };
  const radioValue = name => $$(`input[name="${name}"]`).find(node => node.checked)?.value || '';
  const currentMode = () => text('mode') || 'create';
  const currentAction = () => radioValue('action') || 'observe';

  const modelKey = model => model.toUpperCase().replace(/[\s_-]/g, '');
  function parseModels(raw) {
    const seen = new Map();
    for (const part of String(raw || '').split(/[,，、;；\n\r]+/)) {
      const model = part.trim().replace(/\s+/g, ' ');
      if (!model) continue;
      const key = modelKey(model);
      if (!seen.has(key)) seen.set(key, model);
    }
    return [...seen.values()];
  }

  // 非 create 模式只发 1 个地区（region2 会被隐藏并清空）。
  const selectedRegions = () => (currentMode() === 'create' ? [text('region1'), text('region2')] : [text('region1')])
    .filter((region, index, all) => region && all.indexOf(region) === index);

  // 官方镜像四级路径：PyTorch / 2.5.1 / 3.12(ubuntu22.04) / 12.8 -> 4 元素数组
  function parseImagePath(raw) {
    return String(raw || '')
      .split(/[\/／>]+/)
      .map(part => part.trim().replace(/\s+/g, ' '))
      .filter(Boolean);
  }

  function clampPoll(value) {
    if (!Number.isFinite(value)) return POLL.def;
    return Math.min(POLL.max, Math.max(POLL.min, Math.round(value)));
  }

  function priceCaps() {
    return {
      maxGpuHourly: optionalNumber('maxGpuHourly'),
      maxTotalHourly: optionalNumber('maxTotalHourly'),
      maxStorageDaily: optionalNumber('maxStorageDaily'),
    };
  }
  const capsComplete = () => {
    const caps = priceCaps();
    return Number.isFinite(caps.maxGpuHourly) && Number.isFinite(caps.maxTotalHourly) && Number.isFinite(caps.maxStorageDaily);
  };
  const capsFilled = () => {
    const caps = priceCaps();
    return Number.isFinite(caps.maxGpuHourly) || Number.isFinite(caps.maxTotalHourly) || Number.isFinite(caps.maxStorageDaily);
  };

  function deadlineMs() {
    const raw = text('deadlineAt');
    if (!raw) return undefined;
    const ms = new Date(raw).getTime();
    return Number.isFinite(ms) ? ms : null;
  }

  function compact(object) {
    const out = {};
    for (const [key, value] of Object.entries(object)) {
      if (value === undefined || value === null || value === '') continue;
      if (Array.isArray(value) && !value.length) continue;
      out[key] = value;
    }
    return out;
  }

  /* ------------------------------------------------------------------ 任务载荷 */
  function buildPayload() {
    const mode = currentMode();
    const action = currentAction();
    const models = parseModels(text('gpuModels'));
    const deadline = deadlineMs();
    const payload = {
      provider: 'autodl',
      mode,
      action,
      paidConsent: action === 'auto_once' && $('#paid-consent').checked === true,
      scanMethod: 'page',
      pricePolicy: 'limits',
      gpuCount: 1,
      gpuModels: models,
      gpuModel: models[0],
      regions: selectedRegions(),
      pollSeconds: clampPoll(optionalNumber('pollSeconds')),
      ...priceCaps(),
    };

    const name = text('name');
    if (name) payload.name = name;

    // 镜像与 CUDA 只在 create 下发；clone / power_on 不再带这些字段。
    if (mode === 'create') {
      const cuda = text('cuda');
      const imagePath = parseImagePath(text('imagePath'));
      if (cuda) payload.cuda = cuda;
      if (imagePath.length) payload.imagePath = imagePath;
      for (const key of ['imageId', 'imageVersion']) {
        const value = text(key);
        if (value) payload[key] = value;
      }
    }
    for (const key of ['minVramGiB', 'minRamGiB', 'minDataDiskGiB']) {
      const value = optionalNumber(key);
      if (value !== undefined) payload[key] = value;
    }
    if (mode === 'clone' || mode === 'power_on') {
      const target = text('targetInstanceId');
      if (target) payload.targetInstanceId = target;
    }
    const packId = text('packId');
    if (packId) payload.packId = packId;
    if (Number.isFinite(deadline)) payload.deadlineAt = deadline;
    const reminder = optionalNumber('runtimeReminderMinutes');
    if (Number.isFinite(reminder)) payload.runtimeReminderMinutes = Math.round(reminder);

    return compact(payload);
  }

  function validatePayload(payload) {
    const problems = [];
    if (!view.healthy) problems.push('本地服务未连接，请先双击启动脚本。');
    if (!selectedRegions().length) problems.push('请至少选择一个地区。');
    if (payload.mode !== 'power_on' && !payload.gpuModels?.length) problems.push('请填写至少一个 GPU 精确型号。');
    if (payload.mode === 'create') {
      const imagePath = payload.imagePath || [];
      if (payload.cuda !== undefined && !CUDA_RE.test(payload.cuda))
        problems.push('CUDA 版本格式应形如 12.8（RTX 5090 等 Blackwell 卡需要 12.8+）。');
      if (imagePath.length && imagePath.length !== 4)
        problems.push('官方镜像四级路径必须是 4 段：框架 / 版本 / Python(系统) / CUDA，例如 PyTorch / 2.5.1 / 3.12(ubuntu22.04) / 12.8。');
      else if (!imagePath.length && payload.action === 'auto_once')
        problems.push('自动开机需要填「官方镜像四级路径」；留空只能选 observe 仅提醒。');
    }
    if (payload.mode === 'power_on' || payload.mode === 'clone') {
      const target = payload.targetInstanceId || '';
      if (!target) problems.push(payload.mode === 'power_on' ? '请填写要开机的精确实例 UUID。' : '请填写克隆源实例 ID。');
      else if (target.toUpperCase().includes(PLACEHOLDER_INSTANCE_ID)) problems.push('请把 targetInstanceId 里的占位符 REPLACE-WITH-YOUR-INSTANCE-ID 换成真实实例 UUID。');
      else if (!UUID_RE.test(target)) problems.push('实例 ID 必须是合法 UUID（8-4-4-4-12 位十六进制），请从 AutoDL 控制台整段复制。');
    }
    if (!Number.isFinite(payload.pollSeconds) || payload.pollSeconds < POLL.min || payload.pollSeconds > POLL.max)
      problems.push(`检查间隔需在 ${POLL.min}–${POLL.max} 秒之间。`);
    if (deadlineMs() === null) problems.push('监测截止时间格式无效，请重新选择。');
    if (payload.runtimeReminderMinutes !== undefined && payload.runtimeReminderMinutes < 1)
      problems.push('运行提醒分钟数需大于 0。');
    if (payload.action === 'auto_once') {
      if (!capsComplete()) problems.push('自动开机要求三项价格上限都填完整；否则只能选 observe 仅提醒。');
      if (payload.paidConsent !== true) problems.push('自动开机必须勾选付费确认（paidConsent）。');
      if (!loginReady()) problems.push('请先检查浏览器的 AutoDL 登录状态。');
    }
    // 与后台一致：填了就必须大于 0（留空表示不设限，只允许 observe）。
    for (const [key, label] of [['maxGpuHourly', '单卡每小时'], ['maxTotalHourly', '整机每小时'], ['maxStorageDaily', '磁盘每天']]) {
      const value = payload[key];
      if (value !== undefined && (!Number.isFinite(value) || value <= 0)) problems.push(`${label}价格上限必须大于 0（不设限就留空）。`);
    }
    for (const [key, label] of [['minVramGiB', '最低显存'], ['minRamGiB', '最低内存'], ['minDataDiskGiB', '最低数据盘']]) {
      const value = payload[key];
      if (value !== undefined && (!Number.isFinite(value) || value <= 0)) problems.push(`${label}（${key}）必须大于 0 GiB（不限就留空）。`);
    }
    return problems;
  }

  /* ------------------------------------------------------------------ 登录态 */
  function loginSession() {
    const session = view.browser && view.browser.session ? view.browser.session : null;
    const state = String(session?.state || '').toLowerCase();
    return { session, state };
  }
  function loginReady() {
    const { session, state } = loginSession();
    return state === 'ready' && session?.browserOpen !== false;
  }

  /* ------------------------------------------------------------------ 灯光渲染 */
  function applyLight(node, tone) {
    if (node && node.dataset.light !== tone) node.dataset.light = tone;
  }
  function setText(node, value) {
    if (node && node.textContent !== value) node.textContent = value;
  }

  function renderLoginLight() {
    const step = $('#step-login');
    const { session, state } = loginSession();
    let tone;
    let label;
    if (!view.healthy) { tone = 'idle'; label = '本地服务未连接'; }
    else if (loginReady()) { tone = 'ok'; label = LOGIN_VIEW.ready.label; }
    else if (state === 'checking') { tone = 'wait'; label = LOGIN_VIEW.checking.label; }
    else { const entry = LOGIN_VIEW[state] || LOGIN_VIEW.unknown; tone = entry.tone; label = entry.label; }

    applyLight(step, tone);
    setText($('#login-label'), label);
    const detail = !view.healthy
      ? '请双击 启动监测台.cmd（或运行 start-watcher.ps1）后再打开本页。'
      : [session?.provider, session?.message || (loginReady() ? '会话可用，可以建立任务。' : '请打开 AutoDL 页面，再检查登录状态。'),
        session?.checkedAt ? `最近核验 ${time(session.checkedAt)}` : ''].filter(Boolean).join(' · ');
    setText($('#login-detail'), detail);
    $('#open-browser').disabled = view.busy || !view.healthy;
    $('#check-login').disabled = view.busy || !view.healthy;
  }

  function renderFilterLight() {
    const step = $('#step-filter');
    const models = parseModels(text('gpuModels'));
    const regions = selectedRegions();
    const caps = priceCaps();
    const missing = [];
    if (!Number.isFinite(caps.maxGpuHourly)) missing.push('单卡每小时');
    if (!Number.isFinite(caps.maxTotalHourly)) missing.push('整机每小时');
    if (!Number.isFinite(caps.maxStorageDaily)) missing.push('磁盘每天');
    const mode = currentMode();

    let tone = 'ok';
    let label = '条件已齐';
    if (!models.length && mode !== 'power_on') { tone = 'warn'; label = '缺 GPU 型号'; }
    if (!regions.length) { tone = 'warn'; label = '缺地区'; }
    if (missing.length) { tone = 'warn'; label = '仅允许 observe'; }
    if (mode === 'create') {
      const imagePath = parseImagePath(text('imagePath'));
      if (imagePath.length && imagePath.length !== 4) { tone = 'warn'; label = '镜像路径需 4 段'; }
    }

    applyLight(step, tone);
    setText($('#filter-label'), label);
    const capsText = capsFilled()
      ? `单卡 ¥${num(caps.maxGpuHourly)}/时 · 整机 ¥${num(caps.maxTotalHourly)}/时 · 磁盘 ¥${num(caps.maxStorageDaily)}/天`
      : '价格上限未填';
    const hint = missing.length
      ? `未填完整价格上限仅允许 observe 提醒（缺：${missing.join('、')}）。`
      : '价格上限完整，允许 auto_once。';
    setText($('#filter-detail'), `${capsText}。${hint}`);
    setText($('#caps-hint'), missing.length
      ? `还缺：${missing.join('、')} —— 未填完整价格上限仅允许 observe 提醒。`
      : '三项都已填写，可以在③里切换 auto_once。');
  }

  function renderModeLight() {
    const step = $('#step-mode');
    const action = currentAction();
    const consent = $('#paid-consent');
    const complete = capsComplete();
    consent.disabled = view.busy || action !== 'auto_once' || !complete;
    if (action !== 'auto_once' && consent.checked) consent.checked = false;
    if (action === 'auto_once' && !complete && consent.checked) consent.checked = false;
    $('#consent-row').dataset.disabled = consent.disabled ? 'true' : 'false';

    let tone = 'ok';
    let label = 'observe';
    let detail = '仅提醒：发现空闲只通知，不提交、不开机、不产生费用。';
    if (action === 'auto_once') {
      label = 'auto_once';
      if (!complete) { tone = 'warn'; detail = '价格上限未填完整，不能自动开机：请回填三项上限。'; }
      else if (!consent.checked) { tone = 'warn'; detail = '已选自动开机，但还没勾选付费确认，任务不会自动提交。'; }
      else { detail = '发现空闲时只开 1 台（gpuCount=1），开完即停手。'; }
    }
    applyLight(step, tone);
    setText($('#mode-label'), label);
    setText($('#mode-detail'), detail);
  }

  function renderLights() {
    renderLoginLight();
    renderFilterLight();
    renderModeLight();
  }

  /* ------------------------------------------------------------------ 型号芯片 */
  function renderModels() {
    const host = $('#models-chips');
    const models = parseModels(text('gpuModels'));
    if (!models.length) {
      host.innerHTML = '<span class="chips-empty">按优先级填写型号；第一次出现的排在最前。</span>';
      return;
    }
    host.innerHTML = models.map((model, index) =>
      `<span class="chip-model"><span class="chip-index">${index + 1}</span>${esc(model)}` +
      `<button type="button" class="chip-remove" data-model="${esc(model)}" aria-label="移除 ${esc(model)}">×</button></span>`
    ).join('');
  }

  /* ------------------------------------------------------------------ 地区 */
  function renderRegions(regions) {
    const list = (regions && regions.length ? regions : FALLBACK_REGIONS).filter(region => region !== MUSA_REGION);
    const signature = list.join('|');
    if (signature === view.regionsSignature) return;
    view.regionsSignature = signature;
    const keep1 = $('#region1').value;
    const keep2 = $('#region2').value;
    const options = selected => list.map(region =>
      `<option value="${esc(region)}"${region === selected ? ' selected' : ''}>${esc(region)}</option>`).join('');
    $('#region1').innerHTML = `<option value="">请选择地区</option>${options(keep1)}`;
    $('#region2').innerHTML = `<option value="">不选</option>${options(keep2)}`;
    if (!list.includes(keep1)) $('#region1').value = list[0] || '';
  }

  /* ------------------------------------------------------------------ 任务队列 */
  // 对齐后台真实任务枚举：绝不把 found 说成 server_ready。
  const STATE_VIEW = [
    { tone: 'warn', label: '已发现可用卡（仅提醒，未开机）', keys: ['found'] },
    { tone: 'ok', label: '实例已运行（请到 AutoDL 核对与关机）', keys: ['completed', 'server_ready', 'ready'] },
    { tone: 'warn', label: 'UNKNOWN · 仅对账', keys: ['reconciling', 'unknown', 'unverified'] },
    { tone: 'danger', label: 'NEEDS_HUMAN · 需人工处理', keys: ['attention', 'needs_human', 'human_required', 'error', 'failed'] },
    { tone: 'idle', label: '已暂停', keys: ['paused'] },
    { tone: 'idle', label: '已停止', keys: ['cancelled', 'canceled', 'expired', 'stopped'] },
    { tone: 'run', label: '监视中 / 执行中', keys: ['queued', 'watching', 'preparing', 'submitting', 'verifying', 'running', 'pending'] },
  ];
  function viewState(task) {
    const raw = String(task?.state || '').toLowerCase();
    const hit = STATE_VIEW.find(entry => entry.keys.includes(raw));
    if (hit) return hit;
    return { tone: 'warn', label: `UNKNOWN · ${raw || '未知状态'}（仅对账）` };
  }
  const taskStateOf = task => String(task?.state || '').toLowerCase();
  const actionText = action => action === 'auto_once' ? 'auto_once 单台自动开机' : 'observe 仅提醒';
  const modeText = { create: 'create 新建', clone: 'clone 克隆', power_on: 'power_on 开机' };

  function taskAlert(task) {
    const state = taskStateOf(task);
    if (state === 'found') return '已发现可用卡（仅提醒，未开机）：要开机请自己到 AutoDL 控制台操作。';
    if (state === 'completed' || state === 'server_ready')
      return '实例已运行：用完请到 AutoDL 控制台关机；停止本地监测不会停止计费。';
    if (RECONCILE_STATES.includes(state)) return '状态无法确认（UNKNOWN）：请到 AutoDL 控制台核对，再点“重新核对”让后台只读对账。';
    return '';
  }

  function hasUnboundSubmit(task) {
    const op = task?.operation;
    return !!op && ['click_started', 'accepted'].includes(op.stage) && !op.receipt?.instanceId;
  }

  function taskButtons(task) {
    const state = taskStateOf(task);
    const id = esc(task.id);
    const buttons = [];
    const unbound = hasUnboundSubmit(task);
    if (unbound && ['reconciling', 'attention', 'paused', 'cancelled'].includes(state)) {
      buttons.push(`<button type="button" class="button small subtle" data-task-action="recheck" data-task-id="${id}">重新核对</button>`);
    }
    // cancelled / completed 等终态不渲染启动/停止按钮；但若有未绑定提交，上面已保留“重新核对”。
    if (TERMINAL_STATES.includes(state) || RECONCILE_STATES.includes(state)) return buttons;
    if (RUNNING_STATES.includes(state)) {
      buttons.push(`<button type="button" class="button small subtle" data-task-action="pause" data-task-id="${id}">暂停</button>`);
    } else if (state === 'paused' || state === 'attention') {
      buttons.push(`<button type="button" class="button small subtle" data-task-action="resume" data-task-id="${id}">继续监测</button>`);
    }
    buttons.push(`<button type="button" class="button small danger" data-task-action="cancel" data-task-id="${id}" title="已停止本地监测，云端实例不受影响">停止任务</button>`);
    return buttons;
  }

  function taskCard(task) {
    const st = viewState(task);
    const config = task?.config || {};
    const models = (Array.isArray(config.gpuModels) && config.gpuModels.length ? config.gpuModels : [config.gpuModel])
      .filter(Boolean).map(esc).join(' / ') || '—';
    const regions = (config.regions || []).map(esc).join(' → ') || '—';
    const instanceId = task?.operation?.receipt?.instanceId || config.targetInstanceId || '';
    const caps = [
      Number.isFinite(config.maxGpuHourly) ? `单卡 ¥${num(config.maxGpuHourly)}/时` : '',
      Number.isFinite(config.maxTotalHourly) ? `整机 ¥${num(config.maxTotalHourly)}/时` : '',
      Number.isFinite(config.maxStorageDaily) ? `磁盘 ¥${num(config.maxStorageDaily)}/天` : '',
    ].filter(Boolean).join(' · ') || '价格上限未记录';
    const cuda = config.cuda || (Array.isArray(config.imagePath) ? config.imagePath[3] : '') || '';
    const buttons = taskButtons(task);
    const alert = taskAlert(task);
    const recheck = view.recheckResults.get(task.id);
    const candidates = Array.isArray(recheck?.extra) ? recheck.extra : Array.isArray(recheck?.candidates) ? recheck.candidates : [];
    const candidateHtml = (RECONCILE_STATES.includes(taskStateOf(task)) || hasUnboundSubmit(task)) && candidates.length
      ? `<div class="task-actions">${candidates.map(cid => {
        const idStr = typeof cid === 'string' ? cid : cid?.id || '';
        return idStr ? `<button type="button" class="button small subtle" data-task-action="attach" data-task-id="${esc(task.id)}" data-instance-id="${esc(idStr)}">绑定候选 ${esc(idStr)}</button>` : '';
      }).join('')}</div>` : '';
    return `<article class="task" data-tone="${st.tone}">
      <div class="task-head">
        <h3>${esc(task?.config?.name || task?.id || '未命名任务')}</h3>
        <span class="task-state" data-tone="${st.tone}">${esc(st.label)}</span>
      </div>
      <dl class="task-meta">
        <div><dt>类型</dt><dd>${esc(modeText[config.mode] || config.mode || '—')} · ${esc(actionText(config.action))}</dd></div>
        <div><dt>型号</dt><dd class="mono">${models}</dd></div>
        <div><dt>地区</dt><dd>${regions}</dd></div>
        <div><dt>镜像</dt><dd class="mono">${esc(cuda ? `CUDA ${cuda}` : '—')}</dd></div>
        <div><dt>价格</dt><dd>${esc(caps)}</dd></div>
        <div><dt>间隔</dt><dd>${Number.isFinite(config.pollSeconds) ? esc(String(config.pollSeconds)) + ' 秒' : '—'}</dd></div>
        <div><dt>建立</dt><dd>${esc(time(task?.createdAt))}</dd></div>
        ${instanceId ? `<div class="task-instance"><dt>实例</dt><dd class="mono">${esc(instanceId)}</dd></div>` : ''}
      </dl>
      ${alert ? `<p class="task-alert">${esc(alert)}</p>` : ''}
      ${task?.lastError ? `<p class="task-error">最近错误：${esc(task.lastError)}</p>` : ''}
      ${candidateHtml}
      ${buttons.length ? `<div class="task-actions">${buttons.join('')}</div>` : ''}
    </article>`;
  }

  function renderQueue() {
    const tasks = Array.isArray(view.tasks) ? view.tasks : [];
    setText($('#queue-count'), String(tasks.length));
    $('#queue-empty').hidden = tasks.length > 0;
    if (!tasks.length) { $('#queue').innerHTML = ''; return; }
    $('#queue').innerHTML = tasks.map(taskCard).join('');
  }

  /* ------------------------------------------------------------------ 回执 */
  function receiptList(data) {
    if (Array.isArray(data)) return data;
    for (const key of ['readyReceipts', 'receipts', 'items', 'list', 'data']) {
      if (Array.isArray(data?.[key])) return data[key];
    }
    return [];
  }

  function renderReceipts() {
    const host = $('#receipts');
    const note = $('#receipts-note');
    if (view.receiptsState === 'missing') {
      note.textContent = '本地后台没有提供 /api/receipts（旧版或仅对账模式）；任务仍可照常监测。';
      host.innerHTML = '<p class="empty">暂无回执接口。</p>';
      return;
    }
    if (view.receiptsState === 'error') {
      note.textContent = '回执读取失败，可点“刷新回执”重试。';
      host.innerHTML = '<p class="empty">读取失败。</p>';
      return;
    }
    note.textContent = '回执来自 GET /api/receipts，可直接复制 JSON 存档。';
    if (!view.receipts.length) { host.innerHTML = '<p class="empty">还没有就绪回执。开机成功后这里会出现 compute_ready_v1。</p>'; return; }
    host.innerHTML = view.receipts.map((receipt, index) => {
      const schema = receipt?.schema || receipt?.type || 'compute_ready_v1';
      const at = receipt?.verified_at || receipt?.createdAt || receipt?.at || receipt?.time;
      const json = JSON.stringify(receipt, null, 2);
      return `<article class="receipt">
        <div class="receipt-head">
          <span class="tag mono" data-tone="ok">${esc(schema)}</span>
          <span class="receipt-time">${esc(time(at))}</span>
          <button type="button" class="button small subtle" data-copy-receipt="${index}">复制 JSON</button>
        </div>
        <pre class="mono">${esc(json)}</pre>
      </article>`;
    }).join('');
  }

  /* ------------------------------------------------------------------ 提醒通知 */
  const NOTIF_TIME = item => {
    const raw = item?.createdAt || item?.at || item?.time || item?.timestamp;
    const ms = typeof raw === 'string' ? Date.parse(raw) : raw;
    return Number.isFinite(ms) && ms > 0 ? ms : NaN;
  };
  const notifUnread = item => item?.read === false || item?.unread === true;
  const notifText = item => String(item?.message || item?.text || item?.title || item?.body || item?.kind || '（无内容）');
  const NOTIF_OK = ['ok', 'success', 'info', 'completed', 'ready'];

  function notificationList() {
    const list = Array.isArray(view.notifications) ? view.notifications.slice() : [];
    const newestFirst = list.length > 1 && list.every(item => Number.isFinite(NOTIF_TIME(item)));
    if (newestFirst) list.sort((a, b) => NOTIF_TIME(b) - NOTIF_TIME(a));
    return list.slice(0, 12);
  }

  function renderNotifications() {
    const panel = $('#notifications-panel');
    const host = $('#notifications-list');
    if (!panel || !host) return;
    const all = Array.isArray(view.notifications) ? view.notifications : [];
    const unread = all.filter(notifUnread).length;
    panel.hidden = all.length === 0;
    if (!all.length) { host.innerHTML = ''; return; }
    setText($('#notifications-count'), String(unread || all.length));
    setText($('#notifications-note'), unread
      ? `有 ${unread} 条未读（observe 命中、运行提醒到时都会出现在这里）。`
      : '全部已读（observe 命中、运行提醒到时都会出现在这里）。');
    host.innerHTML = notificationList().map(item => {
      const tone = String(item?.level || item?.tone || item?.kind || '').toLowerCase();
      const kind = NOTIF_OK.includes(tone) ? 'ok' : notifUnread(item) ? 'warn' : 'idle';
      const at = NOTIF_TIME(item);
      return `<li class="notice-item" data-tone="${kind}">
        <span class="notice-text">${esc(notifText(item))}</span>
        <span class="notice-time mono">${esc(Number.isFinite(at) ? time(at) : '—')}</span>
      </li>`;
    }).join('');
  }

  /* ------------------------------------------------------------------ 顶部状态 */
  function renderServer() {
    const chip = $('#server-chip');
    const server = view.state?.server || {};
    if (!view.healthy) { chip.dataset.tone = 'bad'; setText(chip, '本地服务未连接'); }
    else if (server.codeChanged === true) { chip.dataset.tone = 'warn'; setText(chip, '后台运行旧代码'); }
    else { chip.dataset.tone = 'ok'; setText(chip, '本地服务正常'); }
    const stale = $('#stale-banner');
    stale.hidden = !(view.healthy && server.codeChanged === true);
    if (!stale.hidden) setText(stale, '磁盘上的程序已更新，但后台仍在运行旧版本。请核对正在进行的任务后，在命令行窗口按 Ctrl+C 停止并重新双击启动。');
    setText($('#footer-port'), location.port ? `:${location.port}` : '');
  }

  function render() {
    renderServer();
    renderNotifications();
    renderLights();
    renderModels();
    renderQueue();
    renderReceipts();
  }

  /* ------------------------------------------------------------------ 数据刷新 */
  async function refreshState() {
    if (view.stateRequest) return view.stateRequest;
    view.stateRequest = (async () => {
      try {
        const data = await request(ENDPOINTS.state);
        view.healthy = true;
        view.state = data || {};
        view.browser = data?.browser || {};
        view.tasks = Array.isArray(data?.tasks) ? data.tasks : [];
        view.notifications = Array.isArray(data?.notifications) ? data.notifications : [];
        renderRegions(Array.isArray(data?.regions) ? data.regions : []);
      } catch (error) {
        // 只在“本来正常 → 掉线”时提示一次，避免每 5 秒刷一条。
        if (view.healthy) toast(`本地服务未连接：${error.message}`, true);
        view.healthy = false;
        view.browser = {};
      } finally {
        view.stateRequest = null;
        render();
      }
    })();
    return view.stateRequest;
  }

  async function refreshReceipts() {
    if (view.receiptsRequest) return view.receiptsRequest;
    view.receiptsRequest = (async () => {
      try {
        const data = await request(ENDPOINTS.receipts);
        view.receipts = receiptList(data);
        view.receiptsState = 'ok';
      } catch (error) {
        view.receipts = [];
        view.receiptsState = isNotFound(error) ? 'missing' : 'error';
        if (view.receiptsState === 'error') toast(`回执读取失败：${error.message}`, true);
      } finally {
        view.receiptsRequest = null;
        renderReceipts();
      }
    })();
    return view.receiptsRequest;
  }

  /* ------------------------------------------------------------------ 交互 */
  let toastTimer = null;
  function toast(message, isError = false) {
    const node = $('#toast');
    clearTimeout(toastTimer);
    node.textContent = message;
    node.classList.toggle('error', isError === true);
    node.hidden = false;
    toastTimer = setTimeout(() => { node.hidden = true; }, 7000);
  }

  async function copyText(value) {
    try { await navigator.clipboard.writeText(value); return true; } catch { /* 回退到选区复制 */ }
    try {
      const helper = document.createElement('textarea');
      helper.value = value;
      helper.setAttribute('readonly', '');
      helper.className = 'visually-hidden';
      document.body.append(helper);
      helper.select();
      const ok = document.execCommand('copy');
      helper.remove();
      return ok;
    } catch { return false; }
  }

  function setBusy(busy) {
    view.busy = busy === true;
    $('#submit-task').disabled = view.busy;
    $('#submit-task').textContent = view.busy ? '正在提交…' : '建立监测任务';
    $('#open-browser').disabled = view.busy || !view.healthy;
    $('#check-login').disabled = view.busy || !view.healthy;
    renderModeLight();
  }

  async function submitTask(event) {
    event.preventDefault();
    if (view.busy) return;
    const payload = buildPayload();
    const problems = validatePayload(payload);
    if (problems.length) { toast(problems[0], true); return; }
    setBusy(true);
    try {
      await request(ENDPOINTS.tasks, { method: 'POST', body: payload });
      toast(payload.action === 'observe' ? '任务已建立：仅提醒，不会自动开机。' : '任务已建立：发现空闲只开 1 台。');
      await refreshState();
      await refreshReceipts();
    } catch (error) {
      toast(`建立任务失败：${error.message}`, true);
    } finally {
      setBusy(false);
    }
  }

  function applyPreset(name) {
    const preset = PRESETS[name];
    if (!preset) return;
    if (preset.mode) field('mode').value = preset.mode;
    if (Array.isArray(preset.models)) $('#models-input').value = preset.models.join(', ');
    if (preset.mode === 'power_on') {
      for (const key of ['minVramGiB', 'minRamGiB', 'minDataDiskGiB']) field(key).value = '';
    }
    if (Number.isFinite(preset.minVramGiB)) field('minVramGiB').value = String(preset.minVramGiB);
    if (Number.isFinite(preset.minRamGiB)) field('minRamGiB').value = String(preset.minRamGiB);
    if (Number.isFinite(preset.minDataDiskGiB)) field('minDataDiskGiB').value = String(preset.minDataDiskGiB);
    // 价格上限永远不动：模板绝不替用户猜预算。
    updateModeVisibility();
    render();
    toast(capsFilled()
      ? '模板已填入；已保留你自己填的价格上限。'
      : '模板已填入。价格上限请自己填（例如 4.0）——程序不替你猜预算。');
    $(preset.focus === 'targetInstanceId' ? '#task-form [name="targetInstanceId"]' : '#models-input')?.focus();
  }

  function updateModeVisibility() {
    const mode = currentMode();
    const isCreate = mode === 'create';
    // 镜像 / CUDA 只在 create 下有效；硬件门槛在 power_on 下保持可见以便用户查看/可选填写。
    $('#image-fields').hidden = !isCreate;
    $('#hardware-fields').hidden = false;
    $('#target-fields').hidden = isCreate;
    // 非 create 只发 1 个地区：隐藏并清空备选地区。
    $('#region2-field').hidden = !isCreate;
    if (!isCreate && $('#region2').value) $('#region2').value = '';
    if (!isCreate) {
      for (const key of ['cuda', 'imagePath', 'imageId', 'imageVersion']) {
        const node = field(key);
        if (node && node.value) node.value = '';
      }
    } else {
      const cuda = field('cuda');
      if (cuda && !cuda.value) cuda.value = DEFAULT_CUDA;
    }
    setText($('#target-legend'), mode === 'power_on' ? '要开机的已有实例' : '克隆源实例');
    setText($('#target-label'), mode === 'power_on' ? '精确实例 UUID（要开机的机器）' : '源实例 ID（clone 源）');
    const target = field('targetInstanceId');
    if (target) target.placeholder = mode === 'power_on'
      ? 'AutoDL 控制台里那台已关机/已预热的机器 UUID'
      : 'AutoDL 控制台里那台源机器 ID';
    $('#caps-hint').dataset.mode = mode;
  }

  /* 导出：白名单导出，避免任何令牌/账号/实例信息外泄 */
  const EXPORT_FIELDS = ['mode', 'action', 'gpuModels', 'gpuModel', 'regions', 'cuda', 'imagePath', 'imageId', 'imageVersion',
    'minVramGiB', 'minRamGiB', 'minDataDiskGiB', 'maxGpuHourly', 'maxTotalHourly', 'maxStorageDaily',
    'pollSeconds', 'packId', 'runtimeReminderMinutes'];
  const IMPORT_FIELDS = new Set([...EXPORT_FIELDS, 'paidConsent', 'deadlineAt', 'targetInstanceId', 'scanMethod',
    'pricePolicy', 'gpuCount', 'provider', 'name']);

  function exportConfig() {
    const payload = buildPayload();
    const out = {};
    for (const key of EXPORT_FIELDS) {
      if (key === 'gpuModel') continue;
      if (payload[key] !== undefined) out[key] = payload[key];
    }
    // 模板永不带付费授权与实例 ID，导入后必须自己重新勾选。
    out.action = 'observe';
    out.paidConsent = false;
    out.exportedAt = new Date().toISOString();
    out.schema = 'autodl_watch_task_template_v1';
    const blob = new Blob([JSON.stringify(out, null, 2) + '\n'], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `autodl-watch-template-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    toast('已导出模板 JSON（不含令牌、账号、实例 ID；action 固定为 observe）。');
  }

  // 导入前先清空上一次填过的值，避免旧值残留泄漏到导入结果里。
  const RESET_FIELDS = ['name', 'gpuModels', 'cuda', 'imagePath', 'imageId', 'imageVersion',
    'minVramGiB', 'minRamGiB', 'minDataDiskGiB', 'maxGpuHourly', 'maxTotalHourly', 'maxStorageDaily',
    'packId', 'targetInstanceId', 'runtimeReminderMinutes', 'deadlineAt'];
  function resetFormValues() {
    for (const key of RESET_FIELDS) {
      const node = field(key);
      if (node) node.value = '';
    }
    for (const key of ['region1', 'region2']) {
      const node = document.getElementById(key);
      if (node) node.value = '';
    }
    field('pollSeconds').value = String(POLL.def);
  }

  function applyImportedConfig(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('文件内容不是 JSON 对象');
    const clean = {};
    for (const [key, value] of Object.entries(data)) if (IMPORT_FIELDS.has(key)) clean[key] = value;

    resetFormValues();

    if (['create', 'clone', 'power_on'].includes(clean.mode)) field('mode').value = clean.mode;
    const isCreate = clean.mode === 'create' || (!clean.mode && currentMode() === 'create');
    const models = Array.isArray(clean.gpuModels) ? clean.gpuModels
      : typeof clean.gpuModel === 'string' ? [clean.gpuModel] : [];
    if (models.length) $('#models-input').value = parseModels(models.join(', ')).join(', ');
    if (Array.isArray(clean.regions)) {
      const regions = clean.regions.filter(region => typeof region === 'string' && region);
      if (regions[0]) $('#region1').value = regions[0];
      if (isCreate && regions[1]) $('#region2').value = regions[1];
    }
    for (const key of ['imageId', 'imageVersion', 'packId', 'targetInstanceId']) {
      if (typeof clean[key] === 'string') field(key).value = clean[key];
    }
    if (typeof clean.cuda === 'string') field('cuda').value = clean.cuda;
    if (Array.isArray(clean.imagePath)) field('imagePath').value = clean.imagePath.join(' / ');
    else if (typeof clean.imagePath === 'string') field('imagePath').value = clean.imagePath;
    for (const key of ['minVramGiB', 'minRamGiB', 'minDataDiskGiB', 'maxGpuHourly', 'maxTotalHourly',
      'maxStorageDaily', 'runtimeReminderMinutes']) {
      if (Number.isFinite(clean[key])) field(key).value = String(clean[key]);
    }
    if (Number.isFinite(clean.pollSeconds)) field('pollSeconds').value = String(clampPoll(clean.pollSeconds));
    if (Number.isFinite(clean.deadlineAt)) {
      const date = new Date(clean.deadlineAt);
      if (Number.isFinite(date.getTime())) {
        const pad = n => String(n).padStart(2, '0');
        field('deadlineAt').value = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
      }
    }
    // 执行模式与付费确认一律回到最保守状态：导入模板绝不替你授权付费。
    $$('input[name="action"]').forEach(node => { node.checked = node.value === 'observe'; });
    $('#paid-consent').checked = false;
    updateModeVisibility();
    render();
    const complete = capsComplete();
    toast(complete
      ? '模板已导入（action 已回到 observe）。要自动开机请再手动切到 auto_once 并勾选付费确认。'
      : '模板已导入（action 已回到 observe）。价格上限还没填完整，只能 observe 提醒。');
  }

  async function readImportFile(file) {
    if (!file) return;
    if (file.size > 200_000) { toast('文件过大，请确认是导出的模板 JSON。', true); return; }
    const content = await file.text();
    applyImportedConfig(JSON.parse(content));
  }

  /* ------------------------------------------------------------------ 绑定 */
  function bind() {
    $('#task-form').addEventListener('submit', submitTask);
    $('#task-form').addEventListener('input', render);
    $('#task-form').addEventListener('change', () => { updateModeVisibility(); render(); });
    $$('input[name="action"]').forEach(node => node.addEventListener('change', render));
    $('#paid-consent').addEventListener('change', render);

    $('#models-chips').addEventListener('click', event => {
      const button = event.target.closest('[data-model]');
      if (!button) return;
      const removed = button.getAttribute('data-model');
      const kept = parseModels(text('gpuModels')).filter(model => model !== removed);
      $('#models-input').value = kept.join(', ');
      render();
      $('#models-input').focus();
    });

    $$('[data-preset]').forEach(node => node.addEventListener('click', () => applyPreset(node.dataset.preset)));

    $('#open-browser').addEventListener('click', async () => {
      setBusy(true);
      try {
        const result = await request(ENDPOINTS.openBrowser, { method: 'POST', body: {}, timeout: 60000 });
        toast(result.session?.state === 'ready' ? 'AutoDL 连接可用。' : '请查看 AutoDL 页面，处理完成后点“重新检查登录”。');
      } catch (error) { toast(`打开 AutoDL 页面失败：${error.message}`, true); }
      finally { setBusy(false); await refreshState(); }
    });

    $('#check-login').addEventListener('click', async () => {
      setBusy(true);
      try {
        await request(ENDPOINTS.checkLogin, { method: 'POST', body: {}, timeout: 60000 });
        toast('登录状态已核验。');
      } catch (error) { toast(`检查登录失败：${error.message}`, true); }
      finally { setBusy(false); await refreshState(); }
    });

    $('#queue').addEventListener('click', async event => {
      const button = event.target.closest('[data-task-action]');
      if (!button) return;
      const action = button.getAttribute('data-task-action');
      const id = button.getAttribute('data-task-id');
      if (action === 'cancel' && !window.confirm('停止这个任务？只会停止本地监测，云端实例不受影响，也不会停止 AutoDL 计费。')) return;
      const ACTION_TOAST = {
        resume: '已恢复本地监测。',
        pause: '已暂停本地监测。',
        cancel: '已停止本地监测（云端实例不受影响，请到 AutoDL 控制台核对与关机）。',
        recheck: '已完成只读重新核对。',
        attach: '已绑定目标实例，后台继续只读核对。',
      };
      button.disabled = true;
      try {
        const instanceId = button.getAttribute('data-instance-id') || undefined;
        const resp = await taskAction(id, action, instanceId ? { instanceId } : {});
        if (action === 'recheck') {
          const result = resp?.result || {};
          view.recheckResults.set(id, result);
          const found = Array.isArray(result.extra) ? result.extra : Array.isArray(result.candidates) ? result.candidates : [];
          toast(found.length
            ? `重新核对发现 ${found.length} 个新增候选实例，请核对后在任务卡片点“绑定候选”。`
            : '重新核对完成：暂未看到新增实例，提交记录已保留（不会自动重开）。');
        } else {
          if (action === 'attach') view.recheckResults.delete(id);
          toast(ACTION_TOAST[action] || '操作已提交。');
        }
        await refreshState();
      } catch (error) {
        toast(`操作失败：${error.message}`, true);
        button.disabled = false;
      }
    });

    $('#mark-notifications-read').addEventListener('click', async event => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        await request(ENDPOINTS.notificationsRead, { method: 'POST', body: {} });
        await refreshState();
        toast('提醒通知已全部标为已读。');
      } catch (error) {
        toast(`标记已读失败：${error.message}`, true);
      } finally {
        button.disabled = false;
      }
    });

    $('#refresh-receipts').addEventListener('click', () => { void refreshReceipts(); });
    $('#receipts').addEventListener('click', async event => {
      const button = event.target.closest('[data-copy-receipt]');
      if (!button) return;
      const receipt = view.receipts[Number(button.getAttribute('data-copy-receipt'))];
      const ok = await copyText(JSON.stringify(receipt, null, 2));
      toast(ok ? '回执 JSON 已复制。' : '复制失败，请手动选择文本复制。', !ok);
    });

    $('#export-config').addEventListener('click', exportConfig);
    $('#import-config').addEventListener('click', () => $('#import-file').click());
    $('#import-file').addEventListener('change', async event => {
      const file = event.target.files?.[0];
      try { await readImportFile(file); }
      catch (error) { toast(`导入失败：${error.message}`, true); }
      finally { event.target.value = ''; }
    });

    document.addEventListener('visibilitychange', () => { if (!document.hidden) void refreshState(); });
  }

  /* ------------------------------------------------------------------ 启动 */
  function startClock() {
    const tick = () => setText($('#clock'), new Date().toLocaleTimeString('zh-CN', { hour12: false }));
    tick();
    setInterval(tick, 1000);
  }

  function init() {
    startClock();
    updateModeVisibility();
    render();
    bind();
    void refreshState();
    void refreshReceipts();
    setInterval(() => { if (!document.hidden) void refreshState(); }, 5000);
    setInterval(() => { if (!document.hidden) void refreshReceipts(); }, 15000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
