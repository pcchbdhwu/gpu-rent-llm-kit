// P0 专属验收测试：零误付费、最便宜优先、单开单点击、点击前核验、落盘先于点击、
// 人工暂停、精确 UUID 开机、私密接口禁用、名额消耗、脱敏回执与便携路径。
// 全部使用内存替身与临时运行目录：不连外网、不启动真实浏览器、不产生任何平台请求或费用。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { normalizeConfig, normalizeNotifications, canAutoOnce, migrateTaskConfig,
  DISABLED_BY_P0_POLICY, p0Policy, INSTANCE_UUID } from '../src/config.mjs';
import { selectCandidate, candidateReasons, verifyQuote } from '../src/matching.mjs';
import { Store } from '../src/store.mjs';
import { Engine } from '../src/engine.mjs';
import { buildReadyReceipt, publicReadyReceipt } from '../src/receipt.mjs';
import { AppError } from '../src/errors.mjs';
import { pageApiRequest } from '../src/adapters/autodl-api.mjs';
import { parseInstanceRow } from '../src/adapters/dom.mjs';
import { AutoDLBrowserAdapter } from '../src/adapters/autodl.mjs';
import { createApplication, ROOT } from '../src/server.mjs';

const UUID = '6be48608-fef7-44aa-9502-24493926221a';
const IMAGE_128 = ['PyTorch', '2.4.0', '3.12(ubuntu22.04)', '12.8'];

// —— 合成配置/主机/报价 ——
const paidInput = overrides => ({ provider: 'autodl', mode: 'create', action: 'auto_once', paidConsent: true,
  scanMethod: 'page', pricePolicy: 'limits', gpuModel: 'RTX 4090', gpuCount: 1, regions: ['北京B区'],
  cuda: '12.8', imagePath: [...IMAGE_128], maxGpuHourly: 3, maxTotalHourly: 4, maxStorageDaily: 5, ...overrides });
const paidConfig = overrides => normalizeConfig(paidInput(overrides));
const observeConfig = overrides => normalizeConfig(paidInput({ action: 'observe', paidConsent: false, ...overrides }));

const host = (overrides = {}) => ({ id: 'synthetic-host', number: '合成922机', region: '北京B区',
  gpuModel: 'RTX 4090', available: 8, driver: '580.76', maxCuda: '12.8', price: 1.98,
  expandableGB: 4096, disabled: false, vramGiB: 32, ramGiB: 90, dataDiskGiB: 50, ...overrides });
const quoteFor = (config, hostValue, overrides = {}) => ({ host: hostValue, gpuCount: config.gpuCount,
  hourly: hostValue.price, storageDaily: 0.46, unitHourly: hostValue.price, extraDiskGB: 0,
  copyDataDisk: false, imageVerified: true, baselineIds: [], preparedAt: Date.now(), ...overrides });

// 全内存适配器：probe/prepare/submit/reconcile 都是合成数据，submit 只在 mark() 成功后才算“点击”。
class StubAdapter {
  constructor({ clock = () => Date.now(), hosts, quote = {}, submit, reconcile } = {}) {
    this.clock = clock; this.submitCalls = 0; this.clicks = 0; this.probes = 0;
    this.hostsFor = hosts ?? (config => [host({ gpuModel: config.gpuModel })]);
    this.quote = quote; this.submitImpl = submit; this.reconcileImpl = reconcile;
    this.recheck = async () => ({ extra: [], notCreated: true });
  }
  async probe(task) {
    this.probes++;
    return { hosts: this.hostsFor(task.config), scope: 'full', complete: true, summary: '合成扫描：全部地区与型号' };
  }
  async prepare(task, hostValue) {
    const extra = typeof this.quote === 'function' ? this.quote(task, hostValue) : this.quote;
    return quoteFor(task.config, hostValue, extra);
  }
  async submit(task, quote, mark) {
    this.submitCalls++;
    if (this.submitImpl) return this.submitImpl.call(this, task, quote, mark);
    mark();
    this.clicks++;
    return { instanceId: `synthetic-${task.id.slice(0, 8)}`, acceptedAt: this.clock() };
  }
  async reconcile(task) {
    if (this.reconcileImpl) return this.reconcileImpl.call(this, task);
    const receipt = task.operation?.receipt;
    if (!receipt) return { ambiguous: true, reason: '合成实例列表暂未出现新实例' };
    return { instance: { id: receipt.instanceId, running: true, gpuVerified: true,
      region: task.config.regions[0], gpuModel: task.config.gpuModel } };
  }
  async recheckSubmission() { return this.recheck(); }
  async close() {}
}

function tempDir(t, prefix = 'autodl-p0-isolated-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    const resolved = path.resolve(dir), base = path.resolve(os.tmpdir()) + path.sep;
    if (!resolved.startsWith(base) || !path.basename(resolved).startsWith(prefix)) throw Error('invalid cleanup target');
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  return dir;
}

function harness(t, { configs = [], adapter } = {}) {
  let now = Date.now();
  const clock = () => now;
  const store = new Store(tempDir(t), { clock });
  const tasks = configs.map(config => store.create(config));
  const stub = adapter ?? new StubAdapter({ clock });
  const engine = new Engine(store, { autodl: stub }, { flush: async () => {} }, { clock, random: () => 0 });
  return { store, tasks, adapter: stub, engine, clock,
    advance(ms) { now += ms; },
    async tick() { await engine.tick(); } };
}

function gate() { let resolve; const promise = new Promise(done => resolve = done); return { promise, resolve }; }

// =====================================================================================
// 1. 零误付费防线
// =====================================================================================
test('1. 零误付费：canAutoOnce 对观察模式、缺失任一价格上限、未授权、api/official 一律不放行', () => {
  const paid = paidConfig();
  assert.equal(canAutoOnce(paid), true, '完整授权的自动付费配置应放行一次');
  assert.equal(canAutoOnce({ ...paid, mode: 'clone', action: 'observe', paidConsent: false }), false, '观察模式永不付费');
  assert.equal(canAutoOnce({ ...paid, action: 'observe', paidConsent: false }), false);
  assert.equal(canAutoOnce({ ...paid, paidConsent: false }), false);
  for (const cap of ['maxGpuHourly', 'maxTotalHourly', 'maxStorageDaily']) {
    assert.equal(canAutoOnce({ ...paid, [cap]: null }), false, cap + ' 缺失时必须拒绝');
    assert.equal(canAutoOnce({ ...paid, [cap]: 0 }), false, cap + ' 为 0 时必须拒绝');
    assert.equal(canAutoOnce({ ...paid, [cap]: undefined }), false, cap + ' 未知时必须拒绝');
  }
  assert.equal(canAutoOnce({ ...paid, scanMethod: 'api' }), false, '接口扫描不得自动付费');
  assert.equal(canAutoOnce({ ...paid, pricePolicy: 'official' }), false, '官方价策略不得自动付费');
  assert.equal(canAutoOnce({ ...paid, gpuCount: 2 }), false);
});

test('1. 零误付费：配置层直接拒绝（HTTP 400 / CONFIG），旧策略无法绕过', () => {
  const reject = (input, label) => assert.throws(() => normalizeConfig(input), error => error.code === 'CONFIG' && error.status === 400, label);
  reject(paidInput({ paidConsent: false }), 'auto_once 未设 paidConsent');
  reject(paidInput({ paidConsent: undefined }), 'auto_once 缺 paidConsent');
  reject(paidInput({ scanMethod: 'api' }), 'scanMethod=api');
  reject(paidInput({ pricePolicy: 'official' }), 'pricePolicy=official');
  for (const cap of ['maxGpuHourly', 'maxTotalHourly', 'maxStorageDaily']) {
    reject(paidInput({ [cap]: null }), '缺 ' + cap);
    reject(paidInput({ [cap]: undefined }), '缺 ' + cap);
  }
});

test('1. 零误付费：运行时再收紧也会停在付费点击之前（0 次提交）', async t => {
  const observe = harness(t, { configs: [observeConfig()] });
  await observe.tick();
  assert.equal(observe.tasks[0].state, 'found');
  assert.equal(observe.tasks[0].operation, null);
  assert.equal(observe.adapter.submitCalls, 0);
  assert.equal(observe.adapter.clicks, 0);

  // 旧记录恢复后即使写着 auto_once，只要任一价格上限未知就不再付费。
  for (const cap of ['maxGpuHourly', 'maxTotalHourly', 'maxStorageDaily']) {
    const f = harness(t, { configs: [paidConfig()] });
    const task = f.tasks[0];
    f.store.patch(task, { config: { ...task.config, [cap]: null } });
    await f.tick();
    assert.equal(f.adapter.submitCalls, 0, cap + ' 未知时不得提交');
    assert.equal(f.adapter.clicks, 0);
    assert.equal(task.state, 'found');
    assert.equal(task.operation, null);
  }
});

test('1. 零误付费：migrateTaskConfig 把旧 api/official/execute 状态改回只监测', () => {
  const base = observeConfig();
  for (const legacy of [{ scanMethod: 'api' }, { pricePolicy: 'official' }, { action: 'execute' }]) {
    const migrated = migrateTaskConfig({ ...base, ...legacy, paidConsent: true, action: legacy.action ?? 'auto_once',
      scanMethod: legacy.scanMethod ?? 'page', pricePolicy: legacy.pricePolicy ?? 'limits' });
    assert.equal(migrated.action, 'observe', JSON.stringify(legacy));
    assert.equal(migrated.paidConsent, false);
    assert.equal(migrated.scanMethod, 'page');
    assert.equal(migrated.pricePolicy, 'limits');
    assert.equal(migrated.minVramGiB, 24);
    assert.equal(migrated.minRamGiB, 28);
    assert.equal(migrated.minDataDiskGiB, 50);
    assert.equal(canAutoOnce(migrated), false);
  }
  const current = paidConfig();
  assert.equal(migrateTaskConfig(current), current, '当前合法配置必须原样保留');
});

test('1. 零误付费：磁盘上的旧状态恢复迁移后同样 0 次付费点击', async t => {
  const dir = tempDir(t);
  const now = Date.now();
  const legacy = { ...observeConfig(), action: 'execute', paidConsent: true, scanMethod: 'api', pricePolicy: 'official' };
  const state = { version: 1, tasks: [{ id: 'legacy-task', config: legacy, state: 'watching', createdAt: now,
    updatedAt: now, deadlineAt: now + 600000, nextCheckAt: now, attempts: 0, errors: 0, logs: [], operation: null, result: null }],
    notifications: [], settings: {}, createdAt: now };
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));

  const store = new Store(dir);
  const restored = store.get('legacy-task');
  assert.equal(restored.config.action, 'observe');
  assert.equal(restored.config.paidConsent, false);
  assert.equal(restored.config.scanMethod, 'page');
  assert.equal(restored.config.pricePolicy, 'limits');
  assert.equal(canAutoOnce(restored.config), false);

  const adapter = new StubAdapter();
  const engine = new Engine(store, { autodl: adapter }, { flush: async () => {} }, { random: () => 0 });
  await engine.tick();
  assert.equal(adapter.submitCalls, 0);
  assert.equal(adapter.clicks, 0);
  assert.equal(restored.state, 'found');
  assert.equal(restored.operation, null);
});

test('1. 零误付费：examples 里的自动付费样例未填价格上限，不会被当成授权', () => {
  const file = path.join(ROOT, 'examples', 'gpu-5090-4090-auto-once.example.json');
  const example = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(example.action, 'auto_once');
  assert.equal(canAutoOnce(example), false);
  assert.throws(() => normalizeConfig(example), error => error.code === 'CONFIG' && error.status === 400);
});

// =====================================================================================
// 2. 跨区跨型号最便宜优先 + 硬件下限
// =====================================================================================
const crossRegionHosts = () => [
  { ...host({ id: 'low-vram', gpuModel: 'RTX 4090', price: 2.5, vramGiB: 16 }), verifiedQuote: { hourly: 2.5, storageDaily: 0, unitHourly: 2.5 } },
  { ...host({ id: 'unknown-ram', gpuModel: 'RTX 4090', price: 2.6, ramGiB: undefined }), verifiedQuote: { hourly: 2.6, storageDaily: 0, unitHourly: 2.6 } },
  { ...host({ id: 'small-disk', region: '西北B区', gpuModel: 'vGPU-32GB', price: 2.7, dataDiskGiB: 40 }), verifiedQuote: { hourly: 2.7, storageDaily: 0, unitHourly: 2.7 } },
  { ...host({ id: 'h5090', gpuModel: 'RTX 5090', price: 2.98 }), verifiedQuote: { hourly: 2.98, storageDaily: 0, unitHourly: 2.98 } },
  { ...host({ id: 'hvgpu', region: '西北B区', gpuModel: 'vGPU-32GB', price: 3.2 }), verifiedQuote: { hourly: 3.2, storageDaily: 0, unitHourly: 3.2 } },
  { ...host({ id: 'h4090', region: '西北B区', gpuModel: 'RTX 4090', price: 3.4 }), verifiedQuote: { hourly: 3.4, storageDaily: 0, unitHourly: 3.4 } },
];
const multiModelConfig = (overrides = {}) => observeConfig({ gpuModels: ['RTX 5090', 'vGPU-32GB', 'RTX 4090'],
  regions: ['北京B区', '西北B区'], maxGpuHourly: 4, maxTotalHourly: 4, ...overrides });

test('2. 最便宜优先：多地区多型号里选 ¥2.98 的 RTX 5090，硬件不足或未知明确拒选', () => {
  const config = multiModelConfig();
  const hosts = crossRegionHosts();
  const floor = '显存、内存或可用数据盘容量不足或未知';
  for (const id of ['low-vram', 'unknown-ram', 'small-disk'])
    assert.deepEqual(candidateReasons(hosts.find(item => item.id === id), config), [floor], id);
  const eligible = hosts.filter(item => !candidateReasons(item, config).length).map(item => item.id);
  assert.deepEqual(eligible, ['h5090', 'hvgpu', 'h4090']);
  const chosen = selectCandidate(hosts, config);
  assert.equal(chosen.id, 'h5090');
  assert.equal(chosen.price, 2.98);
  // 全部候选都低于下限（或未知）时不选任何一台，不做“降级凑合”。
  const tooSmall = hosts.filter(item => ['low-vram', 'unknown-ram', 'small-disk'].includes(item.id));
  assert.equal(selectCandidate(tooSmall, config), null);
});

test('2. 最便宜优先：引擎完成一整轮跨区跨型号扫描后按 ¥2.98 选卡，且观察模式 0 次提交', async t => {
  const config = multiModelConfig();
  const hosts = crossRegionHosts();
  const adapter = new StubAdapter({ hosts: () => hosts });
  const f = harness(t, { configs: [config], adapter });
  await f.tick();
  const task = f.tasks[0];
  assert.equal(task.state, 'found');
  assert.equal(task.lastScan.count, hosts.length);
  assert.equal(task.lastScan.scope, 'full');
  assert.equal(task.lastScan.complete, true);
  assert.equal(task.lastScan.candidate.id, 'h5090');
  assert.equal(task.quote.hourly, 2.98);
  assert.equal(task.quote.host.gpuModel, 'RTX 5090');
  assert.equal(f.adapter.submitCalls, 0);
  assert.equal(f.adapter.clicks, 0);
});

// =====================================================================================
// 3. 全局单开单点击锁
// =====================================================================================
test('3. 全局单开单点击：两个不相交任务同时命中，只允许 1 次付费提交，另一个被暂停', async t => {
  const f = harness(t, { configs: [paidConfig({ gpuModel: 'RTX 4090' }), paidConfig({ gpuModel: 'RTX 5090' })] });
  await f.tick();
  const total = f.adapter.submitCalls;
  assert.equal(total, 1, '同一运行目录只允许一次付费提交');
  assert.equal(f.adapter.clicks, 1);
  const submitted = f.store.tasks().filter(task => task.operation);
  const paused = f.store.tasks().filter(task => task.state === 'paused');
  assert.equal(submitted.length, 1);
  assert.equal(paused.length, 1);
  assert.ok(['PAID_CLICK_LOCKED', 'PAID_SLOT_CONSUMED'].includes(paused[0].pauseReason), paused[0].pauseReason);
  // 后续多轮也不会补点第二张卡。
  f.advance(300000); await f.tick();
  f.advance(300000); await f.tick();
  assert.equal(f.adapter.submitCalls, 1);
  assert.equal(f.adapter.clicks, 1);
  assert.equal(f.store.tasks().filter(task => task.operation).length, 1);
});

test('3. 全局单开单点击：另一任务的点击结果仍待核对时为 PAID_CLICK_LOCKED，不并发点击', async t => {
  const f = harness(t, { configs: [paidConfig({ gpuModel: 'RTX 4090' }), paidConfig({ gpuModel: 'RTX 5090' })] });
  const [first, second] = f.tasks;
  f.store.patch(first, { state: 'reconciling', operation: { id: 'op-first', intent_id: 'op-first',
    stage: 'click_started', at: f.clock(), clickedAt: f.clock(), quote: quoteFor(first.config, host({ gpuModel: 'RTX 4090' })), baselineIds: [] } });
  await f.tick();
  assert.equal(second.state, 'paused');
  assert.equal(second.pauseReason, 'PAID_CLICK_LOCKED');
  assert.equal(f.adapter.submitCalls, 0);
  assert.equal(f.adapter.clicks, 0);
});

// =====================================================================================
// 4. 点击前最终核验防漂移
// =====================================================================================
test('4. 防漂移：准备后报价变动（仍低于上限）阻断，不产生付费提交', async t => {
  const f = harness(t, { configs: [observeConfig()] });
  const task = f.tasks[0];
  await f.tick();
  assert.equal(task.state, 'found');
  assert.equal(task.quote.hourly, 1.98);
  // 观察一轮已保存报价，再把任务恢复成授权状态：任何费用漂移都必须在点击前被发现。
  f.store.patch(task, { config: { ...task.config, action: 'auto_once', paidConsent: true } });
  f.adapter.quote = { hourly: 3.5 };            // 3.5 < maxTotalHourly 4，仍必须阻断
  f.engine.control(task, 'resume');
  await f.tick();
  assert.equal(task.state, 'attention');
  assert.match(task.lastError, /费用不一致/);
  assert.equal(task.operation, null);
  assert.equal(f.adapter.submitCalls, 0);
  assert.equal(f.adapter.clicks, 0);
});

test('4. 防漂移：镜像/卡数变化或费用字段未知时阻断点击', async t => {
  const cases = [
    [{ unknownCharges: true }, '未知费用项目'],
    [{ imageVerified: false }, '镜像/源环境未确认'],
    [{ gpuCount: 2 }, '结算 GPU 数量不符'],
  ];
  for (const [override, expected] of cases) {
    const f = harness(t, { configs: [paidConfig()] });
    f.adapter.quote = override;
    await f.tick();
    const task = f.tasks[0];
    assert.equal(f.adapter.submitCalls, 0, expected);
    assert.equal(f.adapter.clicks, 0, expected);
    assert.equal(task.operation, null, expected);
    assert.equal(task.state, 'attention', expected);
    assert.match(task.lastError, new RegExp(expected), expected);
  }
  // 核验函数本身也给出明确原因，不依赖引擎。
  const config = paidConfig();
  const base = quoteFor(config, host());
  assert.ok(verifyQuote({ ...base, unknownCharges: true }, config).includes('未知费用项目'));
  assert.ok(verifyQuote({ ...base, imageVerified: false }, config).includes('镜像/源环境未确认'));
  assert.ok(verifyQuote({ ...base, gpuCount: 2 }, config).includes('结算 GPU 数量不符'));
  assert.ok(verifyQuote({ ...base, hourly: Number.NaN }, config).includes('结算配置总价未知、无效或超限'));
});

// =====================================================================================
// 5. 落盘先于点击 + UNKNOWN 对账不重击
// =====================================================================================
test('5. 落盘先于点击：click_started 持久化失败直接阻断点击', async t => {
  const f = harness(t, { configs: [paidConfig()] });
  const task = f.tasks[0];
  const originalSave = f.store.save.bind(f.store);
  f.store.save = function save() {
    if (task.operation?.stage === 'click_started') throw Error('合成写入失败');
    return originalSave();
  };
  await f.tick();
  assert.equal(f.adapter.submitCalls, 1, '适配器被调用，但必须先落盘点击边界');
  assert.equal(f.adapter.clicks, 0, '落盘失败时不得点击付费按钮');
  assert.equal(task.operation, null);
  assert.equal(task.state, 'attention');
  assert.match(task.lastError, /合成写入失败/);
});

test('5. UNKNOWN 对账：点击后失联、列表延迟、重启恢复都不重复点击', async t => {
  const f = harness(t, { configs: [paidConfig()] });
  f.adapter.submitImpl = async function submit(task, quote, mark) {
    mark(); this.clicks++;
    throw new AppError('NETWORK', '合成网络在点击后中断', { retryable: true });
  };
  await f.tick();
  const task = f.tasks[0];
  assert.equal(f.adapter.clicks, 1);
  assert.equal(task.state, 'verifying');
  assert.equal(task.operation.stage, 'click_started');
  assert.equal(task.operation.receipt?.instanceId, undefined);
  assert.equal(task.nextCheckAt, (task.operation.clickedAt ?? task.operation.at) + 120000, '约 2 分钟后自动核对');

  await f.tick();
  assert.equal(f.adapter.clicks, 1, '未到核对时间不得再次点击');
  f.advance(60000);
  await f.tick();
  assert.equal(f.adapter.clicks, 1);

  // 列表延迟：对账只能进人工核对态，提交记录必须保留。
  f.advance(120000);
  await f.tick();
  assert.equal(task.state, 'reconciling');
  assert.equal(task.operation.stage, 'click_started');
  assert.equal(f.adapter.clicks, 1);

  // 重启恢复：原已进入人工核对态则保持 reconciling，绝不重新创建。
  const restarted = new Engine(f.store, { autodl: f.adapter }, { flush: async () => {} }, { clock: f.clock, random: () => 0 });
  assert.equal(task.state, 'reconciling');
  await restarted.tick();
  f.advance(300000);
  await restarted.tick();
  assert.equal(f.adapter.clicks, 1);
  assert.equal(f.adapter.submitCalls, 1);
  assert.equal(task.operation.stage, 'click_started');
  assert.ok(['verifying', 'reconciling', 'attention'].includes(task.state));
});

// =====================================================================================
// 6. 人工暂停与验证码/登录过期
// =====================================================================================
test('6. 人工暂停：准备期间暂停后不点击不提交', async t => {
  const f = harness(t, { configs: [paidConfig()] });
  const entered = gate(), release = gate();
  const prepare = f.adapter.prepare.bind(f.adapter);
  f.adapter.prepare = async (...args) => { entered.resolve(); await release.promise; return prepare(...args); };
  const round = f.tick();
  await entered.promise;
  f.engine.control(f.tasks[0], 'pause');
  release.resolve();
  await round;
  assert.equal(f.tasks[0].state, 'paused');
  assert.equal(f.adapter.submitCalls, 0);
  assert.equal(f.adapter.clicks, 0);
});

test('6. 人工暂停：验证码与登录过期都会清晰暂停等待人工处理', async t => {
  for (const [code, status, message] of [['HUMAN_REQUIRED', 400, '合成人机验证'], ['LOGIN_REQUIRED', 401, '合成登录已过期']]) {
    const f = harness(t, { configs: [paidConfig()] });
    f.adapter.prepare = async () => { throw new AppError(code, message, { status }); };
    await f.tick();
    const task = f.tasks[0];
    assert.equal(task.state, 'paused', code);
    assert.equal(task.pauseReason, code);
    assert.match(task.lastError, new RegExp(message));
    assert.equal(f.adapter.submitCalls, 0);
    assert.equal(f.adapter.clicks, 0);
    assert.equal(task.operation, null);
  }
});

// =====================================================================================
// 7. 精确 UUID power_on
// =====================================================================================
const tableRow = fields => ({ text: Object.values(fields).join('\n'),
  cells: Object.entries(fields).map(([header, text]) => ({ header, text })) });
const instanceFields = (overrides = {}) => ({ '实例 ID': UUID, 地区: '北京B区', 状态: '已关机',
  配置: 'RTX 4090 * 1卡\n显存：24 GB\n内存：90 GB\n数据盘：50 GB',
  计费: '单卡价格： ￥1.98 /时\n配置费用： ￥1.98 /时\n日常费用： ￥0.46 /日', ...overrides });
const powerOnConfig = (overrides = {}) => observeConfig({ mode: 'power_on', targetInstanceId: UUID,
  gpuModel: 'RTX 4090', regions: ['北京B区'], ...overrides });

test('7. 精确 UUID：只接受合法 UUID，模糊名称在配置层就拒绝', () => {
  assert.ok(INSTANCE_UUID.test(UUID));
  for (const name of ['我的训练机', 'synthetic001-abcdef01', '6be48608-fef7', UUID + '-extra']) {
    if (INSTANCE_UUID.test(name)) continue;
    assert.throws(() => powerOnConfig({ targetInstanceId: name }), error => error.code === 'CONFIG' && error.status === 400, name);
  }
  assert.throws(() => powerOnConfig({ targetInstanceId: null }), error => error.code === 'CONFIG');
});

test('7. 精确 UUID：仅接受同 UUID、同地区、同型号、单卡的实例', () => {
  const adapter = new AutoDLBrowserAdapter(tempDirSimple());
  const config = powerOnConfig();
  const instance = parseInstanceRow(tableRow(instanceFields()));
  assert.equal(instance.id, UUID);
  assert.equal(adapter.powerOnIdentity(instance, config), true);
  assert.equal(adapter.powerOnIdentity({ ...instance, id: '我的训练机' }, config), false, '模糊名称');
  assert.equal(adapter.powerOnIdentity({ ...instance, id: instance.id.replace(/.$/, '0') }, config), false, 'UUID 不同');
  assert.equal(adapter.powerOnIdentity({ ...instance, region: '西北B区' }, config), false, '跨地区');
  assert.equal(adapter.powerOnIdentity({ ...instance, gpuCount: 2 }, config), false, '多卡');
  assert.equal(adapter.powerOnIdentity({ ...instance, gpuModel: 'RTX 4090D' }, config), false, '型号不同');
});

test('7. 精确 UUID：无卡模式/下载活跃/状态未知时拒绝开机越界动作', () => {
  const unsafeStates = ['无卡模式', '已关机\n下载中', '状态未知'];
  for (const state of unsafeStates) {
    const instance = parseInstanceRow(tableRow(instanceFields({ 状态: state })));
    assert.equal(instance.powerOnSafe, false, state);
    assert.throws(() => new AutoDLBrowserAdapter(tempDirSimple()).powerOnQuote(instance, powerOnConfig()),
      error => error.code === 'SOURCE_GUARD', state);
  }
  const safe = parseInstanceRow(tableRow(instanceFields()));
  const quote = new AutoDLBrowserAdapter(tempDirSimple()).powerOnQuote(safe, powerOnConfig());
  assert.equal(quote.host.id, UUID);
  assert.equal(quote.hourly, 1.98);
  assert.equal(quote.storageDaily, 0.46);
  // 程序没有关机/释放等越界入口：只存在“开机”这一条精确目标动作。
  const adapter = new AutoDLBrowserAdapter(tempDirSimple());
  for (const name of ['shutdown', 'powerOff', 'poweroff', 'stopInstance', 'releaseInstance', 'deleteInstance'])
    assert.equal(typeof adapter[name], 'undefined', name);
  assert.equal(typeof adapter.submitPowerOn, 'function');
  assert.equal(typeof adapter.reconcilePowerOn, 'function');
});

test('7. 精确 UUID：对账只认同一个 UUID，模糊命中或状态不明一律 pending 不绑定', async () => {
  const adapter = new AutoDLBrowserAdapter(tempDirSimple());
  const config = powerOnConfig();
  const task = { config, operation: { stage: 'accepted', at: Date.now(), clickedAt: Date.now(),
    quote: { host: { gpuModel: 'RTX 4090' } }, baselineIds: [] } };
  const base = { region: '北京B区', gpuModel: 'RTX 4090', gpuCount: 1, running: true, starting: false,
    failed: false, noGpuPrep: false };
  const cases = [
    [[{ ...base, id: '我的训练机' }], '模糊名称不算目标'],
    [[{ ...base, id: UUID, region: '西北B区' }], '跨地区实例不算目标'],
    [[{ ...base, id: UUID, gpuModel: 'RTX 4090D' }], '型号与报价不符不算目标'],
    [[{ ...base, id: UUID, noGpuPrep: true }], '无卡准备状态不算开机成功'],
    [[], '列表未出现目标'],
  ];
  for (const [rows, label] of cases) {
    adapter.instances = async () => rows;
    const status = await adapter.reconcilePowerOn(task);
    assert.equal(status.pending, true, label);
    assert.equal(status.receipt, undefined, label);
  }
  adapter.instances = async () => [{ ...base, id: UUID }];
  const ok = await adapter.reconcilePowerOn(task);
  assert.equal(ok.receipt.instanceId, UUID);
  assert.equal(ok.instance.gpuVerified, true);
  adapter.instances = async () => [{ ...base, id: UUID, running: false, starting: true }];
  const starting = await adapter.reconcilePowerOn(task);
  assert.equal(starting.receipt.instanceId, UUID, '开机中可绑定同一个 UUID');
});

// =====================================================================================
// 8. 禁用私密 API 与敏感路由
// =====================================================================================
test('8. 禁用私密 API：autodl-api 与适配器的接口扫描/试读全部拒绝', async () => {
  const rejected = error => error.code === DISABLED_BY_P0_POLICY && error.status === 403;
  await assert.rejects(pageApiRequest, rejected);
  const adapter = new AutoDLBrowserAdapter(tempDirSimple());
  await assert.rejects(adapter.apiProbe(), rejected);
  await assert.rejects(adapter.apiTrial(), rejected);
  await assert.rejects(adapter.probe({ config: { scanMethod: 'api' } }), rejected);
  await assert.rejects(adapter.probe({ config: { scanMethod: 'page', pricePolicy: 'official' } }), rejected);
  assert.throws(() => normalizeNotifications(), rejected);
  assert.deepEqual({ ...p0Policy }, { scanMethod: 'page', pricePolicy: 'limits', apiDisabled: true,
    walletDisabled: true, aiDisabled: true, externalNotifyDisabled: true });
});

test('8. 敏感路由全部 403 DISABLED_BY_P0_POLICY；首页/状态/回执在合法令牌下 200', async t => {
  const dir = tempDir(t, 'autodl-p0-http-');
  const autodl = Object.assign(new StubAdapter(), {
    lastStatus: '合成会话可用',
    sessionStatus: () => ({ state: 'ready', label: '合成会话', message: '合成会话可用', browserOpen: true, checkedAt: 1 }),
    instances: async () => [],
  });
  const app = createApplication({ runtimeDir: dir, adapters: { autodl }, startEngine: false });
  t.after(async () => { await app.close(); });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const headers = { 'X-Local-Token': app.token };

  const disabled = ['/api/wallet/balance', '/api/wallet/summary', '/api/balance/current', '/api/ai/chat',
    '/api/support/answer', '/api/credentials', '/api/credentials/status', '/api/plan/advise',
    '/api/autodl/api-trial', '/api/notifications/settings', '/api/notifications/webhook'];
  for (const url of disabled) {
    const response = await fetch(base + url, { headers });
    assert.equal(response.status, 403, url);
    assert.deepEqual(await response.json(), { error: DISABLED_BY_P0_POLICY }, url);
  }

  const home = await fetch(base + '/', { headers });
  assert.equal(home.status, 200);
  assert.match(await home.text(), new RegExp(app.token));

  const state = await fetch(base + '/api/state', { headers });
  assert.equal(state.status, 200);
  const snapshot = await state.json();
  assert.deepEqual(snapshot.tasks, []);
  assert.equal(snapshot.p0Policy.apiDisabled, true);

  const receipts = await fetch(base + '/api/receipts', { headers });
  assert.equal(receipts.status, 200);
  const payload = await receipts.json();
  assert.deepEqual(payload.receipts, []);
  assert.deepEqual(payload.readyReceipts, []);

  // 配置层的零误付费在 HTTP 边界仍是 400，且不会留下任务。
  const baseInput = { provider: 'autodl', mode: 'clone', sourceId: UUID, gpuModel: 'RTX 4090',
    gpuCount: 1, regions: ['北京B区'] };
  const badBodies = [
    { ...baseInput, action: 'auto_once', paidConsent: false },
    { ...baseInput, action: 'auto_once', paidConsent: true, maxGpuHourly: 3, maxTotalHourly: 4 },
    { ...baseInput, action: 'observe', scanMethod: 'api' },
    { ...baseInput, action: 'observe', pricePolicy: 'official' },
  ];
  for (const body of badBodies) {
    const response = await fetch(base + '/api/tasks', { method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal((await response.json()).error, 'CONFIG');
  }
  assert.equal(app.store.tasks().length, 0);
});

// =====================================================================================
// 9. 单实例名额消耗规则
// =====================================================================================
test('9. 名额消耗：已受理任务即使处于 starting/error 也占用唯一付费名额', async t => {
  const f = harness(t, { configs: [paidConfig({ gpuModel: 'RTX 4090' }), paidConfig({ gpuModel: 'RTX 5090' })] });
  const [owner, other] = f.tasks;
  f.store.patch(owner, { state: 'attention', lastError: '合成实例启动中读取失败',
    lastProgress: '已提交；等待实例列表出现目标，GPU 运行状态待确认',
    operation: { id: 'op-accepted', intent_id: 'op-accepted', stage: 'accepted', at: f.clock(), clickedAt: f.clock(),
      quote: quoteFor(owner.config, host({ gpuModel: 'RTX 4090' })),
      receipt: { instanceId: 'synthetic-accepted-1', acceptedAt: f.clock() }, baselineIds: [] } });
  await f.tick();
  assert.equal(other.state, 'paused');
  assert.equal(other.pauseReason, 'PAID_SLOT_CONSUMED');
  assert.equal(f.adapter.submitCalls, 0);
  assert.equal(f.adapter.clicks, 0);
});

test('9. 名额消耗：仅当确证未创建（releaseSubmission）才重新开放', async t => {
  const f = harness(t, { configs: [paidConfig({ gpuModel: 'RTX 4090' }), paidConfig({ gpuModel: 'RTX 5090' })] });
  const [pending, other] = f.tasks;
  const quote = quoteFor(pending.config, host({ gpuModel: 'RTX 4090' }));
  f.store.patch(pending, { state: 'reconciling', operation: { id: 'op-pending', intent_id: 'op-pending',
    stage: 'click_started', at: f.clock() - 300000, clickedAt: f.clock() - 300000, quote, baselineIds: [] } });

  await f.tick();
  assert.equal(other.state, 'paused');
  assert.equal(other.pauseReason, 'PAID_CLICK_LOCKED');
  assert.equal(f.adapter.clicks, 0);

  // 未确认、ID 不符都不能解除保护。
  await assert.rejects(f.engine.releaseSubmission(pending, { confirmed: false, operationId: 'op-pending' }),
    error => error.code === 'CONFIRM' && error.status === 409);
  await assert.rejects(f.engine.releaseSubmission(pending, { confirmed: true, operationId: 'op-other' }),
    error => error.code === 'TASK_CHANGED' && error.status === 409);
  // 列表仍出现新实例时不能解除。
  f.adapter.recheck = async () => ({ extra: [{ id: 'synthetic-extra-1' }], notCreated: true });
  const notCleared = await f.engine.releaseSubmission(pending, { confirmed: true, operationId: 'op-pending' });
  assert.equal(notCleared.released, false);
  assert.equal(pending.operation.stage, 'click_started');

  // 确证未创建：解除记录后才重新开放名额。
  f.adapter.recheck = async () => ({ extra: [], notCreated: true });
  const released = await f.engine.releaseSubmission(pending, { confirmed: true, operationId: 'op-pending' });
  assert.equal(released.released, true);
  assert.equal(pending.operation, null);
  assert.equal(pending.state, 'paused');
  assert.equal(pending.releasedSubmissions.length, 1);

  f.engine.control(other, 'resume');
  await f.tick();
  assert.equal(f.adapter.submitCalls, 1, '名额重新开放后另一任务才可提交');
  assert.equal(f.adapter.clicks, 1);
});

// =====================================================================================
// 10. 脱敏就绪回执 + 便携无硬编码路径
// =====================================================================================
test('10. 脱敏回执：标准 compute_ready_v1，server_ready=false 且无敏感字段', () => {
  const task = { config: paidConfig(), operation: { id: 'op-ready', intent_id: 'intent-ready',
    quote: { hourly: 1.98, storageDaily: 0.46, host: {} }, receipt: { instanceId: 'synthetic-ready-1' } } };
  const instance = { id: 'synthetic-ready-1', running: true, failed: false, gpuVerified: true,
    region: '北京B区', gpuModel: 'RTX 4090' };
  const verifiedAt = Date.parse('2026-01-02T03:04:05.000Z');
  const receipt = buildReadyReceipt(task, instance, verifiedAt);
  assert.equal(receipt.schema, 'compute_ready_v1');
  assert.equal(receipt.provider, 'autodl');
  assert.equal(receipt.server_ready, false);
  assert.equal(receipt.observed_state, 'running');
  assert.equal(receipt.intent_id, 'intent-ready');
  assert.equal(receipt.instance_id, 'synthetic-ready-1');
  assert.equal(receipt.region, '北京B区');
  assert.equal(receipt.gpu_model, 'RTX 4090');
  assert.equal(receipt.hourly_price_cny, 1.98);
  assert.equal(receipt.storage_daily_cny, 0.46);
  assert.equal(receipt.pack_id, null);
  assert.equal(receipt.verified_at, new Date(verifiedAt).toISOString());
  assert.deepEqual(Object.keys(receipt).sort(), ['gpu_model', 'hourly_price_cny', 'instance_id', 'intent_id',
    'observed_state', 'pack_id', 'provider', 'region', 'schema', 'server_ready', 'storage_daily_cny', 'verified_at']);
  for (const key of ['token', 'cookie', 'authorization', 'password', 'config', 'browser', 'profile',
    'runtimeDir', 'logs', 'operation', 'receipt'])
    assert.equal(Object.hasOwn(receipt, key), false, key);
  assert.deepEqual(publicReadyReceipt(receipt), receipt, '公开回执可稳定重放');

  // 未就绪或字段不完整时绝不生成回执，也不泄露部分信息。
  const broken = [
    { ...receipt, observed_state: 'starting' },
    { ...receipt, hourly_price_cny: 0 },
    { ...receipt, storage_daily_cny: -1 },
    { ...receipt, verified_at: 'not-a-date' },
    { ...receipt, instance_id: '' },
    { ...receipt, schema: 'other' },
  ];
  for (const value of broken) assert.equal(publicReadyReceipt(value), null, JSON.stringify(value));
  assert.equal(buildReadyReceipt(task, { ...instance, running: false }, verifiedAt), null);
  assert.equal(buildReadyReceipt(task, { ...instance, id: 'synthetic-other' }, verifiedAt), null);
  assert.equal(buildReadyReceipt(task, { ...instance, failed: true }, verifiedAt), null);
});

function textFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...textFiles(full));
    else if (/\.(?:mjs|js|css|html|svg|json|md|cmd|ps1)$/i.test(entry.name)) files.push(full);
  }
  return files;
}

test('10. 便携：src/public/examples/说明/启动脚本零硬编码个人路径，三个样例价格上限为 null', () => {
  const targets = [
    ...textFiles(path.join(ROOT, 'src')),
    ...textFiles(path.join(ROOT, 'public')),
    ...textFiles(path.join(ROOT, 'examples')),
    path.join(ROOT, 'docs', '使用说明.md'),
    path.join(ROOT, 'docs', 'ROLLBACK.md'),
    path.join(ROOT, '启动监测台.cmd'),
    path.join(ROOT, 'start-watcher.ps1'),
  ];
  assert.ok(targets.length >= 40, '便携扫描目标数量异常：' + targets.length);
  for (const file of targets) {
    assert.ok(fs.existsSync(file), '缺少待扫描文件：' + file);
    const content = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(content, new RegExp(['C:', 'Users|D:', '01_Projects|D:', '04_Output'].join('\\\\'), 'i'), path.relative(ROOT, file));
  }

  const examplesDir = path.join(ROOT, 'examples');
  const names = fs.readdirSync(examplesDir).filter(name => name.endsWith('.json')).sort();
  assert.ok(names.length >= 5, 'examples 样例数量异常：' + names.join('、'));
  const parsed = new Map();
  for (const name of names) {
    const value = JSON.parse(fs.readFileSync(path.join(examplesDir, name), 'utf8'));
    assert.equal(typeof value, 'object');
    parsed.set(name, value);
  }
  for (const name of ['gpu-5090-4090-auto-once.example.json', 'gpu-24g-observe.example.json', 'warm-instance-power-on.example.json']) {
    const example = parsed.get(name);
    assert.ok(example, name + ' 缺失');
    for (const key of ['maxGpuHourly', 'maxTotalHourly', 'maxStorageDaily'])
      assert.equal(example[key], null, name + ' 的 ' + key + ' 必须为 null（需用户显式填写）');
  }
  // 启动脚本编码/换行/端口 8787 便携校验
  const cmdBuf = fs.readFileSync(path.join(ROOT, '启动监测台.cmd'));
  assert.equal(cmdBuf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, '启动监测台.cmd 不得带 UTF-8 BOM');
  assert.equal(cmdBuf.toString('utf8').replace(/\r\n/g, '').includes('\n'), false, '启动监测台.cmd 必须全 CRLF');
  assert.match(cmdBuf.toString('utf8'), /8787/);
  const ps1Buf = fs.readFileSync(path.join(ROOT, 'start-watcher.ps1'));
  assert.equal(ps1Buf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), true, 'start-watcher.ps1 必须带 UTF-8 BOM（兼容 Windows PowerShell 5.1）');
  assert.equal(ps1Buf.toString('utf8').replace(/\r\n/g, '').includes('\n'), false, 'start-watcher.ps1 必须全 CRLF');
  assert.match(ps1Buf.toString('utf8'), /8787/);
  assert.match(ps1Buf.toString('utf8'), /npx\.cmd/);
});

test('11. 回归：RTX 5090 未传 cuda 时自动用 12.8；power_on 允许空 gpuModels 且不同 UUID 不冲突；pollSeconds 不截断到 120s', async t => {
  const { sameTaskResource } = await import('../src/task-conflicts.mjs');
  const autodlApi = await import('../src/adapters/autodl-api.mjs');
  // RTX 5090 未传 cuda 自动取 12.8，不静默降级 12.1 跳过 5090
  const cfg5090 = normalizeConfig({ provider: 'autodl', mode: 'create', action: 'observe', gpuModels: ['RTX 5090', 'RTX 4090'], regions: ['北京B区', '西北B区'] });
  assert.equal(cfg5090.cuda, '12.8');
  assert.deepEqual(candidateReasons(host({ gpuModel: 'RTX 5090', price: 2.98, maxCuda: '13.2' }), cfg5090), []);

  // power_on 允许空 gpuModels 且不强加默认 24/28/50 硬件下限；两台不同 UUID 不冲突
  const uuid2 = '11111111-2222-3333-4444-555555555555';
  const p1 = normalizeConfig({ provider: 'autodl', mode: 'power_on', action: 'observe', targetInstanceId: UUID, gpuModels: [], regions: ['北京B区'] });
  const p2 = normalizeConfig({ provider: 'autodl', mode: 'power_on', action: 'observe', targetInstanceId: uuid2, gpuModels: [], regions: ['北京B区'] });
  assert.deepEqual(p1.gpuModels, []);
  assert.equal(p1.minVramGiB, null);
  assert.equal(p1.minRamGiB, null);
  assert.equal(p1.minDataDiskGiB, null);
  assert.match(p1.name, /已有实例开机/);
  assert.equal(sameTaskResource({ config: p1 }, p2), false);
  assert.equal(sameTaskResource({ config: p1 }, p1), true);
  assert.deepEqual(candidateReasons({ id: UUID, region: '北京B区', gpuModel: 'RTX 3090', gpuCount: 1, stopped: true, progress: '' }, p1), []);

  // pollSeconds=240 真实调度间隔不被截断到 120s
  const f = harness(t, { configs: [observeConfig({ pollSeconds: 240 })] });
  const before = f.clock();
  f.engine.schedule(f.tasks[0]);
  assert.equal(f.tasks[0].nextCheckAt - before, 240000);

  // autodl-api 全部导出均干净抛出 DISABLED_BY_P0_POLICY
  for (const fn of ['apiFailure', 'regionSigns', 'machineQuery', 'hostRoute', 'regionSignMap', 'machinePage', 'hostFromMachine', 'compareHosts']) {
    assert.throws(() => autodlApi[fn](), error => error.code === DISABLED_BY_P0_POLICY && error.status === 403, fn);
  }
});

test('12. 终审对抗回归：未知附加费/月付阻断、不完整扫描不付费、5090换行显存、无卡否决运行、已关机GPU充足放行、UUID大小写去重', async t => {
  const { parseHostRow, parseQuoteText } = await import('../src/adapters/dom.mjs');
  const { sameTaskResource } = await import('../src/task-conflicts.mjs');

  // 1) 有效报价旁附「公网流量 ￥8/GB」或另列「配置费用：￥60/月」必须触发 unknownCharges 并阻断 verifyQuote
  const qTraffic = parseQuoteText('配置费用：￥2.98/时\n日常费用：￥0.46/日\n公网流量 ￥8/GB');
  assert.equal(qTraffic.unknownCharges, true);
  assert.ok(verifyQuote({ ...quoteFor(paidConfig(), host()), ...qTraffic }, paidConfig()).includes('未知费用项目'));
  const qMonthly = parseQuoteText('配置费用：￥2.98/时\n日常费用：￥0.46/日\n配置费用：￥60/月');
  assert.equal(qMonthly.unknownCharges, true);
  assert.ok(verifyQuote({ ...quoteFor(paidConfig(), host()), ...qMonthly }, paidConfig()).includes('未知费用项目'));

  // 1b) 合法多行标签+金额报价不被误判为未知费用
  const qMulti = parseQuoteText('配置费用：\n￥2.98/时\n日常费用：\n￥0.46/日');
  assert.equal(qMulti.hourly, 2.98);
  assert.equal(qMulti.storageDaily, 0.46);
  assert.equal(qMulti.unknownCharges, undefined);
  assert.deepEqual(verifyQuote({ ...quoteFor(paidConfig(), host()), ...qMulti }, paidConfig()), []);

  // 2) 不完整扫描 (complete: false) 对 create/clone/power_on 均不得进入自动付费提交
  const partialAdapter = new StubAdapter();
  partialAdapter.probe = async task => ({ hosts: [host({ gpuModel: task.config.gpuModel })], candidate: { id: UUID, region: '北京B区', gpuModel: 'RTX 4090', gpuCount: 1, stopped: true, powerOnSafe: true }, scope: 'full', complete: false, summary: '部分页未读完' });
  const fp = harness(t, { configs: [paidConfig(), paidConfig({ mode: 'power_on', targetInstanceId: UUID, gpuModels: [] })], adapter: partialAdapter });
  await fp.tick();
  await fp.tick();
  assert.equal(partialAdapter.submitCalls, 0);
  assert.equal(partialAdapter.clicks, 0);
  assert.equal(fp.tasks[0].operation, null);
  assert.equal(fp.tasks[1].operation, null);

  // 3) RTX 5090\n32GB 换行格式正确解析 vramGiB=32 并通过 24GiB 门槛
  const r5090 = parseHostRow({ id: 'b7329f1e0a', cells: ['b7329f1e0a', '327机', 'RTX 5090\n32GB', '1 / 8', 'CPU：25核\n内存：90GB', 'Xeon', '数据盘：50GB\n可扩容：220GB', '驱动：580.76\nCUDA：13.0', '￥2.98/时'] }, '北京B区');
  assert.equal(r5090.vramGiB, 32);
  assert.deepEqual(candidateReasons(r5090, normalizeConfig({ provider: 'autodl', mode: 'create', action: 'observe', gpuModels: ['RTX 5090'], regions: ['北京B区'], maxGpuHourly: 4 })), []);

  // 4) 「运行中（无卡）」必须否决 running 与 gpuVerified
  const noGpu = parseInstanceRow(tableRow(instanceFields({ 状态: '运行中（无卡）' })));
  assert.equal(noGpu.noGpuPrep, true);
  assert.equal(noGpu.running, false);

  // 5) 「已关机\nGPU充足」合法放行 powerOnSafe，但含下载中仍拒止
  const readyStop = parseInstanceRow(tableRow(instanceFields({ 状态: '已关机\nGPU充足' })));
  assert.equal(readyStop.stopped, true);
  assert.equal(readyStop.powerOnSafe, true);
  const dlStop = parseInstanceRow(tableRow(instanceFields({ 状态: '已关机\n下载中' })));
  assert.equal(dlStop.powerOnSafe, false);

  // 6) UUID 大小写规范化去重冲突（含历史遗留大写配置）
  const pLower = normalizeConfig({ provider: 'autodl', mode: 'power_on', action: 'observe', targetInstanceId: UUID.toLowerCase(), gpuModels: [], regions: ['北京B区'] });
  const pUpper = normalizeConfig({ provider: 'autodl', mode: 'power_on', action: 'observe', targetInstanceId: UUID.toUpperCase(), gpuModels: [], regions: ['北京B区'] });
  assert.equal(pLower.targetInstanceId, pUpper.targetInstanceId);
  assert.equal(sameTaskResource({ config: pLower }, pUpper), true);
  assert.equal(sameTaskResource({ config: { ...pLower, targetInstanceId: UUID.toUpperCase() } }, pLower), true);

  // 7) 全部样例（含旧 observe 样例）均为 limits 且 pollSeconds >= 60
  for (const name of ['create-observe.json', 'clone-observe.json']) {
    const ex = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples', name), 'utf8'));
    assert.equal(ex.pricePolicy, 'limits', name);
    assert.ok(ex.pollSeconds >= 60, name);
  }
});

// 仅用于不需要清理的合成适配器实例：不创建目录、不接触浏览器。
function tempDirSimple() { return path.join(os.tmpdir(), 'autodl-p0-synthetic-profile'); }
