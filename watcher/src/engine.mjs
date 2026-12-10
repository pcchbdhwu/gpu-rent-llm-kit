import { randomUUID } from 'node:crypto';
import { AppError, messageOf, redact, fail } from './errors.mjs';
import { selectCandidate, verifyQuote, assessInstance, gpuModelsOf, sameHostIdentity, sameQuoteFees } from './matching.mjs';
import { coolHost, isCooled, cooldownNote, carryRejections } from './host-cooldown.mjs';
import { stoppedCloneTargetId, hasConfirmedCloneRelease } from './task-conflicts.mjs';
import { canAutoOnce, migrateTaskConfig, pageFullSeconds } from './config.mjs';
import { buildReadyReceipt } from './receipt.mjs';
const ACTIVE = new Set(['queued', 'watching', 'preparing', 'submitting', 'verifying']);
const stopped = t => ['paused', 'cancelled'].includes(t.state);
// 人工要求重新核对点击结果前，距点击至少经过的时间。
const RECHECK_MIN_AGE = 2 * 60000;
// 点击结果核对从实际点击时算起（意图落盘到点击之间可能有余额刷新、源实例复核等十几秒）；旧记录没有点击时间时用意图时间。
const clickTime = op => op?.clickedAt ?? op?.at;
// 已提交任务等待运行/复制完成的 30 分钟从点击算起；用户恢复任务时重新计时。
const verifySince = t => t.verifySince ?? clickTime(t.operation);
const VERIFY_TIMEOUT = 30 * 60000;
const HUMAN_PAUSE = new Set(['LOGIN_REQUIRED', 'HUMAN_REQUIRED', 'LOGIN_CHECK_REQUIRED', 'BROWSER_NETWORK_DENIED', 'RESOURCE_FORM_DENIED', 'INSTANCE_LIST_UNAVAILABLE']);
const CLAIM_CONFLICT = '目标实例也被其他任务绑定，请到 AutoDL 核对归属。提交记录已保留';
// 配置核验的各步用时（秒），用来看准备慢在哪一步。报价里没有分步时间时只写总用时。
function prepareTiming(timing, mode) {
  if (!Number.isFinite(timing?.totalMs)) return '配置核验完成';
  const s = ms => (ms / 1000).toFixed(1);
  const steps = [[timing.reused ? '沿用扫描页面' : '打开页面', timing.openMs], ['筛选', timing.filterMs], ['找主机', timing.hostMs],
    [mode === 'clone' ? '扩容' : '扩容与镜像', timing.setupMs], ['读实例列表', timing.baselineMs], ['核对', timing.checkMs]];
  if (!steps.every(([, ms]) => Number.isFinite(ms))) return `配置核验用时 ${s(timing.totalMs)} 秒`;
  return `配置核验用时 ${s(timing.totalMs)} 秒（${steps.map(([name, ms]) => name + ' ' + s(ms)).join('、')}）`;
}
export class Engine {
  #controlRevisions = new WeakMap();
  constructor(store, adapters, notifier, { clock = () => Date.now(), random = Math.random } = {}) {
    this.store = store; this.adapters = adapters; this.notifier = notifier; this.clock = clock; this.random = random;
    this.busy = false; this.timer = null; this.stopping = false;
    // 适配器对账时排除别的任务已绑定的实例，避免把别的任务新建的实例当成本任务的。
    for (const adapter of Object.values(adapters || {})) if (adapter && typeof adapter === 'object') adapter.claimedIds = t => this.claimedIds(t);
    this.recover();
  }
  claimedIds(t) {
    return new Set(this.store.tasks().filter(o => o.id !== t.id).map(o => o.operation?.receipt?.instanceId).filter(Boolean));
  }
  stopOnClaimConflict(t, id) {
    if (!id || !this.claimedIds(t).has(id)) return false;
    const state = t.operation.receipt?.instanceId ? 'attention' : 'reconciling';
    this.store.patch(t, { state: stopped(t) ? t.state : state, lastError: CLAIM_CONFLICT });
    this.store.log(t, 'warn', CLAIM_CONFLICT);
    this.alert(t, 'instance-claimed', CLAIM_CONFLICT);
    return true;
  }
  paidOwner(task) {
    return this.store.tasks().find(other => other !== task && other.config.provider === 'autodl' && other.operation);
  }
  pauseForPaidSlot(task, owner) {
    const pauseReason = owner.operation.stage === 'accepted' ? 'PAID_SLOT_CONSUMED' : 'PAID_CLICK_LOCKED';
    const lastError = owner.operation.stage === 'accepted' ? '本运行目录的一次性付费名额已使用' : '另一任务的付费提交仍待核对';
    this.store.patch(task, { state: 'paused', pauseReason, lastError });
  }
  stopOtherPaidTasks(owner) {
    for (const task of this.store.tasks())
      if (task !== owner && !task.operation && ACTIVE.has(task.state) && canAutoOnce(task.config))
        this.pauseForPaidSlot(task, owner);
  }
  // 此前有被拒绝或确认未创建的点击之后，另一台主机出现了与任务相符的新实例：可能多租了一台，提醒一次。
  notePossibleDuplicates(t, ids) {
    const fresh = (Array.isArray(ids) ? ids : []).filter(id => !(t.duplicateSuspectIds || []).includes(id));
    if (!fresh.length) return;
    this.store.patch(t, { duplicateSuspectIds: [...(t.duplicateSuspectIds || []), ...fresh].slice(-10) });
    const message = '此前有一次点击被平台拒绝或确认未创建，之后实例列表又出现了与本任务相符的新实例 ' + fresh.slice(0, 3).join('、')
      + '，可能是平台延迟创建，等于多租了一台。请到 AutoDL 核对，不需要的实例请自行释放（本程序不会释放实例）';
    this.store.log(t, 'warn', message); this.alert(t, 'possible-duplicate', message);
  }
  recover() {
    for (const t of this.store.tasks()) {
      if (t.config.provider!=='autodl') continue;
      const config = migrateTaskConfig(t.config);
      if (config !== t.config) this.store.patch(t, { config });
      // 只落盘了操作意图、还没进入点击：不论任务此时是暂停、已停止还是进行中，都清除这条记录（适配器必须在 mark 之后才点击）。
      // 否则暂停后进程被强行结束，这条意图会永久挡住恢复、重新核对和同型号/同源的新任务。
      if (t.operation?.stage === 'intent') {
        const wasActive = ACTIVE.has(t.state);
        this.store.patch(t, { state: wasActive ? 'paused' : t.state, operation: null });
        this.store.log(t, 'warn', wasActive ? '服务重启：此前尚未进入提交点击，任务已暂停，可恢复重新检查' : '服务重启：清除了尚未进入点击的操作意图（没有点击付费按钮）');
        continue;
      }
      if (!ACTIVE.has(t.state)) continue;
      if (t.operation) {
        const known = !!t.operation.receipt?.instanceId, unclear = !known && t.operation.stage === 'click_started';
        // 点击结果不明的提交：保留记录，到点击约2分钟后自动读取实例列表核对，不需要先手动处理。
        this.store.patch(t, { state: known || unclear ? 'verifying' : 'reconciling', nextCheckAt: unclear ? clickTime(t.operation) + RECHECK_MIN_AGE : this.clock() });
        this.store.log(t, 'warn', known
          ? '服务重启：仅继续验证已绑定目标实例，不会重新创建'
          : unclear ? '服务重启：保留点击结果不明的提交记录，将在点击约2分钟后自动核对实例列表，绝不重复创建'
          : '服务重启：保留提交记录，需先核对目标实例，绝不重复创建');
        if (!known && !unclear) this.alert(t, 'restart-reconcile', '服务重启，检测到先前的提交记录，请核对或绑定目标实例');
      } else this.store.patch(t, { state: 'watching', nextCheckAt: this.clock() });
    }
  }
  start() { if (!this.timer) this.timer = setInterval(() => this.tick().catch(e => console.error(redact(messageOf(e)))), 500); }
  async stop() { this.stopping = true; clearInterval(this.timer); this.timer = null;
    while (this.busy) await new Promise(resolve => setTimeout(resolve, 50)); }
  alert(t, event, message, options) { this.store.enqueueNotification(t, event, message, options); }
  scanScope(t) {
    return Number.isFinite(t.lastFullScanAt) && this.clock() - t.lastFullScanAt < pageFullSeconds(t.config) * 1000
      ? 'first-page' : 'full';
  }
  schedule(t, { error = false } = {}) {
    const base = Math.min(300, Math.max(60, t.config.pollSeconds ?? 60));
    const seconds = error ? (t.errors > 1 ? 300 : 120) : Math.min(300, base + this.random() * 6);
    this.store.patch(t, { nextCheckAt: this.clock() + Math.round(seconds * 1000) });
  }
  async tick() {
    if (this.busy || this.stopping) return;
    this.busy = true;
    try {
      const now = this.clock();
      for (const task of this.store.tasks()) if (task.runtimeReminderAt && task.runtimeReminderAt <= now) {
        this.alert(task, 'runtime-reminder', '已到设置的运行提醒时间，请在 AutoDL 核对实例状态和费用', { oncePerTask: true });
        this.store.patch(task, { runtimeReminderAt: null });
      }
      const task = this.store.tasks().filter(t => t.config.provider==='autodl' && ACTIVE.has(t.state) && t.nextCheckAt <= now).sort((a,b) => a.nextCheckAt - b.nextCheckAt)[0];
      if (task) await this.step(task);
    } finally { this.busy = false; }
    // 通知不占用 GPU 资源检查的互斥锁。
    if (!this.stopping) void this.notifier.flush().catch(e => console.error(redact(messageOf(e))));
  }
  async step(t) {
    if(t.config.provider!=='autodl') return;
    const adapter = this.adapters[t.config.provider];
    const revision = this.#controlRevisions.get(t);
    // 暂停后立即恢复也会开启新一轮；等待中的旧页面结果不能用于这次恢复。
    const canContinue = () => !this.stopping && !stopped(t) && this.#controlRevisions.get(t) === revision;
    let roundStart = this.clock(), clickedAt = null, phase = 'probe', candidateHost = null, intent = null;
    try {
      if (t.operation) { phase = 'check'; await this.checkResult(t, adapter, canContinue); return; }
      if (this.clock() >= t.deadlineAt) {
        this.store.patch(t, { state: 'expired' }); this.alert(t, 'expired', '监测时限已到，尚未提交租用'); return;
      }
      const paid = canAutoOnce(t.config);
      const owner = paid && this.paidOwner(t);
      if (owner) { this.pauseForPaidSlot(t, owner); return; }
      roundStart = this.clock();
      this.store.patch(t, { state: 'watching', attempts: t.attempts + 1 });
      const scope = this.scanScope(t);
      // 最近被平台拒绝下单的主机本轮不选（例如“当前主机存储库存已满”，列表上仍显示有空闲 GPU）。
      const cooled = host => isCooled(t.hostCooldowns, host, this.clock());
      const observation = await adapter.probe(t, { scope, skip: cooled });
      if (!canContinue()) return;
      if (observation.source) {
        // 克隆的环境来自源实例：首次读到或有变化时写一条日志，说明按什么筛选目标主机。
        const before = t.source, now = observation.source;
        if (!before || before.sourceCuda !== now.sourceCuda || before.extraDiskGB !== now.extraDiskGB)
          this.store.log(t, 'info', `已只读读取源实例：${now.gpuModel || '型号未知'} × ${now.gpuCount ?? '?'}，镜像 CUDA ${now.sourceCuda || '未知'}`
            + (t.config.copyDataDisk !== false ? `，数据盘扩容 ${now.extraDiskGB ?? 0} GB` : '') + `；目标 ${gpuModelsOf(t.config).join(' / ')} × ${t.config.gpuCount}，按源环境 CUDA 筛选宿主驱动`);
        this.store.patch(t, { source: observation.source });
      }
      const usable = observation.hosts.filter(h => !cooled(h)), skipped = observation.hosts.length - usable.length;
      const host = t.config.mode === 'power_on' ? observation.candidate : selectCandidate(usable, t.config, observation.source); candidateHost = host;
      const note = skipped ? cooldownNote(t.hostCooldowns, this.clock()) : '';
      const summary = [observation.summary, note].filter(Boolean).join('；');
      this.store.patch(t, { lastScan: { at: this.clock(), count: observation.hosts.length, scope: observation.scope || 'full',
        complete: observation.complete === true, partial: observation.complete !== true, summary, candidate: host || null }, lastError: null,
        ...(t.config.mode !== 'power_on' && observation.complete === true ? { lastFullScanAt: this.clock() } : {}) });
      if (!host) {
        this.store.patch(t, { retryStreak: 0, errors: 0 });
        this.store.log(t, 'info', summary || '暂无同时满足型号、镜像环境、容量及预算的 GPU');
        this.schedule(t); return;
      }
      if (paid && observation.complete === false) {
        this.store.patch(t, { retryStreak: 0, errors: 0 });
        this.store.log(t, 'info', (summary || '本轮扫描未读完所有地区或页面') + '；为保证跨区跨型号最便宜优先，本轮不进入自动付费，等待完整覆盖');
        this.schedule(t); return;
      }
      this.store.log(t, 'info', (summary || '找到合格候选') + '。候选：' + host.region + ' ' + host.gpuModel + '，开始核验完整报价');
      this.store.patch(t, { state: 'preparing' });
      const quote = await adapter.prepare(t, host, observation.source, { previewOnly: !paid });
      if (!canContinue()) return;
      const reasons = verifyQuote(quote, t.config, observation.source);
      const previous = t.quote;
      if (paid && previous && sameHostIdentity(previous.host, quote.host) && !sameQuoteFees(previous, quote))
        fail('QUOTE_CHANGED', '候选与已保存报价的费用不一致，未提交');
      if (!sameHostIdentity(quote.host, host)) reasons.push('报价不是这次扫描命中的 GPU 和主机');
      if (reasons.length) throw new AppError('QUOTE', `提交前校验未通过：${reasons.join('、')}`);
      // 报价完成不代表本轮提交守卫通过。点击前的有限重试必须跨轮累计。
      this.store.patch(t, { quote });
      const prepared = prepareTiming(quote.timing, t.config.mode);
      if (!paid) {
        this.store.patch(t, { state: 'found', retryStreak: 0, errors: 0 }); this.store.log(t, 'info', `${prepared}；发现符合条件的 GPU，已停止在付费提交之前`);
        this.alert(t, 'found', `找到 ${host.region} ${host.gpuModel} × ${t.config.gpuCount}，配置报价 ¥${quote.hourly}/时，磁盘 ¥${quote.storageDaily}/日；当前为仅监测任务，未租用`); return;
      }
      if (!Array.isArray(quote.baselineIds) || quote.baselineIds.some(id => typeof id !== 'string' || !id))
        fail('BASELINE', '无法核实提交前实例 ID 基线，未提交');
      if (t.operation) return;
      const existing = this.paidOwner(t);
      if (existing) { this.pauseForPaidSlot(t, existing); return; }
      const c = t.config, intent_id = randomUUID();
      const op = {
        id: intent_id, intent_id, stage: 'intent', at: this.clock(), quote,
        action: c.action, mode: c.mode, candidateId: host.id, targetInstanceId: c.targetInstanceId ?? null,
        configSummary: { gpuModel: quote.host.gpuModel, gpuCount: c.gpuCount, region: quote.host.region,
          imageId: c.imageId, imageVersion: c.imageVersion, minVramGiB: c.minVramGiB, minRamGiB: c.minRamGiB,
          minDataDiskGiB: c.minDataDiskGiB, packId: c.packId },
        priceLimits: { maxGpuHourly: c.maxGpuHourly, maxTotalHourly: c.maxTotalHourly, maxStorageDaily: c.maxStorageDaily },
        baselineIds: [...new Set(quote.baselineIds)], sourceId: c.sourceId,
      };
      this.store.patch(t, { operation: op, state: 'submitting' });
      intent = op;
      this.store.log(t, 'info', `${prepared}；操作意图已落盘，准备一次性提交`);
      phase = 'submit';
      const markRejected = () => {
        const operation = t.operation;
        if (operation?.id !== op.id || operation.stage !== 'click_started')
          fail('ADAPTER_MARK', '提交记录已经变化，无法保存平台拒绝标记');
        this.store.patch(t, { operation: { ...operation, noAutoBind: true } });
      };
      const { initialInstance, ...receipt } = await adapter.submit(t, quote, () => {
        if (this.stopping) throw new AppError('ENGINE_STOPPING', '后台正在停止，未点击付费按钮');
        if (!canContinue()) fail('STOPPED', '本轮已被任务操作中止，未点击付费按钮');
        if (t.operation !== op || t.state !== 'submitting') fail('ADAPTER_MARK', '操作意图已变化，已停止提交');
        const now = this.clock();
        if (now >= t.deadlineAt) fail('TASK_EXPIRED', '监测时限已到，尚未提交租用');
        if (!canAutoOnce(t.config) || this.paidOwner(t)) fail('CONSENT', '一次性付费权限或全局名额已变化，未提交');
        if (t.operation.quote !== quote || !sameQuoteFees(t.quote, quote)) fail('QUOTE_CHANGED', '持久化报价已变化，未提交');
        this.store.patch(t, { operation: { ...op, stage: 'click_started', clickedAt: now }, retryStreak: 0 });
        clickedAt = now;
      }, undefined, { markRejected });
      if (t.operation?.stage !== 'click_started') throw new AppError('ADAPTER_MARK', '适配器未确认持久化提交边界，已停止');
      if (!receipt.instanceId && !Number.isFinite(receipt.acceptedAt)) fail('SUBMIT_UNCLEAR', '没有可确认的受理证据，保留操作记录');
      if (receipt?.instanceId && this.claimedIds(t).has(receipt.instanceId)) {
        this.store.patch(t, { operation: { ...t.operation, stage: 'accepted', receipt: {
          acceptedAt: receipt.acceptedAt, instanceId: null, evidence: 'accepted-with-target-conflict',
        } } });
        this.stopOtherPaidTasks(t);
        this.stopOnClaimConflict(t, receipt.instanceId);
        return;
      }
      const cloning = t.config.mode === 'clone';
      const submitted = `${cloning ? '克隆' : t.config.mode === 'power_on' ? '开机' : '新建'}请求已提交`;
      const target = receipt.instanceId ? `已找到目标实例 ${receipt.instanceId}` : '等待实例列表出现目标';
      this.store.patch(t, { operation: { ...t.operation, stage: 'accepted', receipt }, state: stopped(t) ? t.state : 'verifying',
        errors: 0, unclearStreak: 0, lastProgress: `${submitted}；${target}，GPU 运行状态待确认` });
      this.stopOtherPaidTasks(t);
      this.notePossibleDuplicates(t, receipt.lateIds);
      this.alert(t, 'submitted', `${submitted}；${target}${cloning ? (t.config.copyDataDisk !== false ? '；请勿在复制完成前写入目标数据盘' : '；本次不复制数据盘') : ''}`);
      this.store.log(t, 'info', `${submitted}（本轮开始到点击 ${((clickedAt - roundStart) / 1000).toFixed(1)} 秒）；${target}`);
      // 受理后首次实例列表若已核实同一个目标，直接使用该快照，不必等下一轮轮询。
      if (canContinue() && receipt.instanceId && initialInstance?.id === receipt.instanceId) this.#recordInstanceProgress(t, initialInstance);
      else this.schedule(t);
    } catch (error) {
      if (error.code === 'TASK_EXPIRED' && intent && t.operation === intent) {
        this.store.patch(t, { operation: null, state: 'expired' });
        this.store.log(t, 'info', error.message); this.alert(t, 'expired', error.message);
        return;
      }
      if (intent && t.operation === intent) this.store.patch(t, { operation: null });
      // 后台正常停止发生在点击之前：不改任务状态、不发通知，重启后照常继续监测。
      if (error.code === 'ENGINE_STOPPING') { this.store.log(t, 'warn', '后台正在停止，本轮未点击付费按钮；重启后继续监测'); return; }
      // 点击后的回执或异常仍需保存；只丢弃过期的扫描、准备和只读核对结果。
      if (clickedAt === null && !canContinue()) return;
      // 延迟创建保护停下任务时记住这些新实例：用户核对后恢复或重建任务，只放过这些，不清除其余拒绝证据。
      if (error.code === 'SUBMIT_LATE' && Array.isArray(error.lateIds)) this.store.patch(t, { lateInstanceIds: error.lateIds });
      if (!stopped(t) && (HUMAN_PAUSE.has(error.code) || error.status === 401 || error.status === 403)) {
        const lastError = redact(messageOf(error));
        this.store.patch(t, { state: 'paused', pauseReason: error.code ?? 'ACCESS_DENIED', lastError });
        this.alert(t, 'attention', lastError);
        return;
      }
      const clickNote = clickedAt ? `（本轮开始到点击 ${((clickedAt - roundStart) / 1000).toFixed(1)} 秒）` : '';
      // 点击后平台明确拒绝，且两次读取实例列表都没有新实例：清除提交记录，保留拒绝证据，供后续检查延迟创建。
      if (phase === 'submit' && t.operation?.stage === 'click_started' && error.notCreated === true && error.unrecognized !== true) {
        const rejection = { at: this.clock(), message: redact(messageOf(error)).slice(0, 300), operationId: t.operation.id,
          baselineIds: t.operation.baselineIds || [], hostNumber: t.operation.quote?.host?.number || '' };
        // 与主机有关的拒绝（不含账户问题、GPU 架构不符）：这台主机暂时不选，下一轮试其他主机。
        const cool = error.race === true ? coolHost(t.hostCooldowns, t.operation.quote?.host, messageOf(error), this.clock()) : null;
        this.store.patch(t, { operation: null, submitRejections: [...(t.submitRejections || []), rejection].slice(-5),
          ...(cool?.record ? { hostCooldowns: cool.list } : {}) });
        this.store.log(t, 'warn', `点击后平台明确拒绝创建${clickNote}，两次核对实例列表均无新实例，已保留拒绝证据`
          + (cool?.record ? `；${cool.record.hostNumber || '该主机'}约 ${Math.round((cool.record.until - cool.record.at) / 60000)} 分钟内不再选择，先试其他主机` : ''));
      }
      // 即使任务已暂停或取消，也要让拒绝证据随提交记录保留到下次核对。
      if (t.operation?.stage === 'click_started' && error.noAutoBind === true && !t.operation.noAutoBind) {
        this.store.patch(t, { operation: { ...t.operation, noAutoBind: true } });
      }
      if (t.operation?.stage === 'accepted' && t.operation.receipt?.acceptedAt && error.retryable === true && !stopped(t)) {
        // 已提交任务只重试读取结果，不再次执行付费提交。
        this.store.patch(t, { errors: t.errors + 1, lastError: redact(messageOf(error)) });
        this.store.log(t, 'warn', redact(messageOf(error)));
        if (this.clock() - verifySince(t) >= VERIFY_TIMEOUT) {
          this.store.patch(t, { state: 'attention' });
          this.alert(t, 'verify-timeout', '已提交实例的状态持续无法确认，请检查 AutoDL；任务不会再次创建');
        } else {
          this.store.patch(t, { state: 'verifying' }); this.schedule(t, { error: true });
        }
      } else if (t.operation) {
        const op = t.operation, unclear = op.stage === 'click_started' && !op.receipt?.instanceId;
        const failures = phase === 'check' ? (op.recheckFailures || 0) + 1 : 0;
        if (unclear && !stopped(t) && failures < 3) {
          // 点击结果不明：保留提交记录，约2分钟后自动读取完整实例列表核对，不再次创建，也不需要手动点“重新核对”。
          const progress = phase === 'check' ? '自动核对实例列表未完成，退避后再试；不会再次创建' : '点击结果暂不明确，约 2 分钟后自动核对实例列表；不会再次创建';
          this.store.patch(t, { state: 'verifying', lastError: null, lastProgress: progress, operation: { ...op, recheckFailures: failures },
            nextCheckAt: phase === 'check' ? this.clock() + (failures > 1 ? 300000 : 120000) : Math.max(this.clock(), clickTime(op)) + RECHECK_MIN_AGE });
          this.store.log(t, 'warn', `${phase === 'check' ? '自动核对实例列表未完成' : '点击后结果暂不明确' + clickNote}：${redact(messageOf(error))}。${progress}`);
        } else if (op.receipt?.instanceId) {
          const message = redact(messageOf(error));
          this.store.patch(t, { state: stopped(t) ? t.state : 'attention', lastError: message });
          this.store.log(t, 'error', `无法核对已绑定的目标实例：${message}`);
          this.alert(t, 'verify-failed', '无法核对已绑定的目标实例；处理后可恢复检查，任务不会再次创建');
        } else {
          this.store.patch(t, { state: stopped(t) ? t.state : 'reconciling', lastError: redact(messageOf(error)) });
          this.store.log(t, 'error', `提交结果需要核对${clickNote}：${redact(messageOf(error))}`);
          this.alert(t, 'ambiguous', '提交后结果不明确，任务已停止重新创建。请到 AutoDL 核对并绑定目标实例');
        }
      } else if (t.state !== 'paused' && t.state !== 'cancelled' && error.race === true) {
        // 候选被他人抢走、库存或价格变化：不是故障，不使用错误退避，按正常轮询间隔再检查。
        // 点击前就发现这台主机满足不了任务（如起租卡数）：这台主机暂时不选，下一轮试其他主机。
        const cool = error.hostProblem && candidateHost ? coolHost(t.hostCooldowns, candidateHost, messageOf(error), this.clock()) : null;
        this.store.patch(t, { state: 'watching', lastError: null, retryStreak: 0, raceLosses: (t.raceLosses || 0) + 1, ...(cool?.record ? { hostCooldowns: cool.list } : {}) });
        this.store.log(t, 'warn', `${redact(messageOf(error))}（本轮开始后 ${((this.clock() - roundStart) / 1000).toFixed(1)} 秒）`
          + (cool?.record ? `；${cool.record.hostNumber || '该主机'}约 ${Math.round((cool.record.until - cool.record.at) / 60000)} 分钟内不再选择` : ''));
        const recent = (t.submitRejections || []).filter(r => this.clock() - r.at < 10 * 60000);
        if (recent.length >= 5) this.alert(t, 'repeated-rejections', '10分钟内平台已 ' + recent.length + ' 次拒绝创建，程序仍在继续监测；如非资源紧张，请到 AutoDL 检查账户或配置');
        this.schedule(t);
      } else if (t.state !== 'paused' && t.state !== 'cancelled') {
        // maxRetries 限定的页面问题：连续失败超过次数后转人工处理，不无限重试。
        const limited = error.retryable === true && Number.isInteger(error.maxRetries);
        const streak = limited ? (t.retryStreak || 0) + 1 : 0;
        const retryable = error.retryable === true && (!limited || streak <= error.maxRetries);
        const message = redact(messageOf(error)) + (limited ? retryable ? `（第 ${streak}/${error.maxRetries} 次自动重试）` : `（已连续 ${streak} 次，停止自动重试，请检查页面后恢复）` : '');
        this.store.patch(t, { state: retryable ? 'watching' : 'attention', errors: t.errors + 1, lastError: message, retryStreak: streak });
        this.store.log(t, 'error', message);
        if (retryable) this.schedule(t, { error: true });
        else this.alert(t, 'attention', `任务需要处理：${message}`);
      }
    }
  }
  async checkResult(t, adapter, canContinue) {
    const boundId = t.operation.receipt?.instanceId;
    if (this.stopOnClaimConflict(t, boundId)) return;
    const status = await adapter.reconcile(t);
    if (!canContinue()) return;
    const targetId = status.receipt?.instanceId || boundId;
    if (this.stopOnClaimConflict(t, targetId)) return;
    this.store.patch(t, { lastError: null, errors: 0 });
    this.notePossibleDuplicates(t, status.lateIds);
    // 实例列表缺少记录无法证明未创建，不能解除付费保护。
    if (status.ambiguous || status.notCreated) {
      const message = status.notCreated ? '暂未看到新增实例，提交结果仍待核对；不会再次创建' : status.reason;
      const bound = !!t.operation.receipt?.instanceId;
      this.store.patch(t, { state: bound ? 'attention' : 'reconciling', lastProgress: message });
      this.store.log(t, 'warn', message); this.alert(t, bound ? 'verify-failed' : 'ambiguous', message);
      return;
    }
    if (status.receipt?.instanceId && (!boundId || boundId === status.receipt.instanceId)) {
      this.store.patch(t, { operation: { ...t.operation, receipt: status.receipt, stage: 'accepted' }, unclearStreak: 0 });
      this.stopOtherPaidTasks(t);
      if (!boundId) this.store.log(t, 'info', '已找到并绑定目标实例 ' + targetId + '，后续只核对这个实例');
    }
    if (status.pending) {
      if (t.lastProgress !== status.reason) {
        this.store.log(t, 'info', status.reason); this.store.patch(t, { lastProgress: status.reason });
      }
      if (this.clock() - verifySince(t) >= VERIFY_TIMEOUT) {
        this.store.patch(t, { state: 'attention' });
        this.alert(t, 'verify-timeout', '提交已受理，但目标实例状态长时间未更新，请检查 AutoDL；任务不会再次创建');
      } else { this.store.patch(t, { state: 'verifying' }); this.schedule(t); }
      return;
    }
    const instance = status.instance;
    if (!targetId || instance?.id !== targetId || (boundId && targetId !== boundId))
      throw new AppError('VERIFY', '没有得到与提交记录一致的目标实例');
    this.#recordInstanceProgress(t, instance);
  }
  #recordInstanceProgress(t, observed) {
    // 平台完成提示可能不再展示。同一个目标上已经确认的复制证据可以沿用；复制中/失败会撤销它。
    const reuseCopy = t.result?.id === observed.id && t.result.copyEvidence === 'platform';
    const instance = reuseCopy ? { ...observed, copyComplete: true } : observed;
    const { state, reason, gpuRunning, dataCopied } = assessInstance(instance, t.config.mode, t.config.copyDataDisk !== false,
      { manualDataVerified: !!t.manualDataVerifiedAt });
    const result = dataCopied ? { ...instance, copyComplete: true, copyEvidence: instance.copyComplete === true ? 'platform' : 'manual' } : observed;
    const changed = t.lastProgress !== reason;
    const readyReceipt = state === 'completed' ? t.readyReceipt ?? buildReadyReceipt(t, instance, this.clock()) : null;
    const reminder = gpuRunning && t.config.runtimeReminderMinutes && !t.runtimeReminderScheduled;
    this.store.patch(t, { state, result, lastProgress: reason, ...(readyReceipt ? { readyReceipt } : {}),
      ...(reminder ? { runtimeReminderScheduled: true, runtimeReminderAt: this.clock() + t.config.runtimeReminderMinutes * 60000 } : {}) });
    if (changed) this.store.log(t, state === 'attention' ? 'warn' : 'info', reason);
    if (state === 'completed') {
      this.alert(t, 'completed', `${reason}。实例 ID：${instance.id}。请及时使用，GPU 运行和扩容磁盘按平台规则计费`);
    } else if (state === 'attention') this.alert(t, 'copy-or-start-failure', reason);
    else {
      // 克隆的两种进度谁先确认就先提醒。两项同时确认只发完成通知；同一任务暂停恢复不重复提醒。
      if (gpuRunning) this.alert(t, 'gpu-running', `${reason}。实例 ID：${instance.id}。数据盘复制完成前不要写入目标盘`, { oncePerTask: true });
      if (dataCopied) this.alert(t, 'data-copied', `${reason}。实例 ID：${instance.id}`, { oncePerTask: true });
      if (this.clock() - verifySince(t) > VERIFY_TIMEOUT) {
        this.store.patch(t, { state: 'attention' });
        this.alert(t, 'verify-timeout', `${reason}；核对超过 30 分钟，请检查目标实例。任务不会重复创建`);
      } else this.schedule(t);
    }
  }
  control(t, action, value = {}) {
    if (this.stopping) fail('BUSY', '后台正在停止，未开始新的任务操作', { status: 409 });
    if(t.config.provider!=='autodl') fail('PROVIDER_REMOVED','旧版演练任务已停用，无法继续执行',{status:410});
    const applyControl = patch => {
      this.store.patch(t, patch);
      this.#controlRevisions.set(t, (this.#controlRevisions.get(t) || 0) + 1);
    };
    if (action === 'pause') {
      if (!ACTIVE.has(t.state)) fail('STATE', '当前状态不能暂停');
      applyControl({ state: 'paused' }); this.store.log(t, 'warn', '已暂停后续检查；已经提交的实例不会被自动关机或删除');
    } else if (action === 'resume') {
      if (!['paused','attention','found','expired','reconciling'].includes(t.state)) fail('STATE', '当前状态不能恢复');
      if (this.claimedIds(t).has(t.operation?.receipt?.instanceId)) fail('INSTANCE_CLAIMED', CLAIM_CONFLICT, { status: 409 });
      // 拒绝证据（30 分钟内的延迟创建保护）不随恢复清除；只把用户已核对过的那几台延迟实例记为已知。
      // 已提交的任务恢复后重新等待 30 分钟，不会刚恢复就再次超时。
      applyControl({ state: t.operation ? 'verifying' : 'watching', nextCheckAt: this.clock(),
        deadlineAt: t.config.deadlineAt ?? this.clock() + t.config.timeoutMinutes * 60000, lastError: null, pauseReason: null, retryStreak: 0, unclearStreak: 0,
        submitRejections: carryRejections(t, this.clock()), lateInstanceIds: null, ...(t.operation ? { verifySince: this.clock() } : {}),
        notifyEpoch: (t.notifyEpoch || 0) + 1 });
      this.store.log(t, 'info', '已恢复任务');
    } else if (action === 'cancel') {
      if (['completed','cancelled'].includes(t.state)) fail('STATE', '任务已经结束');
      applyControl({ state: 'cancelled' }); this.store.log(t, 'warn', '本地任务已停止；云端实例和磁盘会保留，已发生的费用需到 AutoDL 管理');
    } else if (action === 'confirm-clone-release') {
      const instanceId = stoppedCloneTargetId(t);
      if (!instanceId) fail('STATE', '仅可在克隆任务已停止、且有明确的目标实例回执时确认释放', { status: 409 });
      if (value.confirmed !== true || value.instanceId !== instanceId)
        fail('CONFIRM', '请核对已绑定的目标实例 ID，并明确确认该实例已在 AutoDL 释放');
      if (this.claimedIds(t).has(instanceId)) fail('INSTANCE_CLAIMED', CLAIM_CONFLICT, { status: 409 });
      if (hasConfirmedCloneRelease(t)) return;
      const confirmedAt = this.clock();
      // 收尾确认和日志一起落盘，保留原提交记录及结束状态。
      applyControl({
        cloneRelease: { instanceId, confirmedAt },
        logs: [...t.logs.slice(-199), { at: confirmedAt, level: 'info', message: '用户已确认目标实例 ' + instanceId + ' 在 AutoDL 释放，提交回执已保留' }],
      });
    } else if (action === 'verify-data') {
      if (!t.operation?.receipt?.instanceId || (t.config.mode !== 'clone' || t.config.copyDataDisk === false) || !['attention','verifying','paused'].includes(t.state) || value.confirmed !== true) fail('STATE', '仅可在绑定目标实例后，明确核验数据盘再确认');
      if (this.claimedIds(t).has(t.operation.receipt.instanceId)) fail('INSTANCE_CLAIMED', CLAIM_CONFLICT, { status: 409 });
      applyControl({ manualDataVerifiedAt: this.clock(), state: 'verifying', nextCheckAt: this.clock() });
      this.store.log(t, 'warn', '用户已人工确认目标实例的数据盘文件完整；继续核对 GPU 运行状态');
    } else fail('ACTION', '不支持的任务操作');
  }
  async attach(t, id) {
    if (this.stopping) fail('BUSY', '后台正在停止，未开始绑定', { status: 409 });
    if(t.config.provider!=='autodl') fail('PROVIDER_REMOVED','旧版演练任务已停用，无法绑定实例',{status:410});
    if (this.busy) fail('BUSY', '浏览器正在执行检查，请稍后再绑定', { status: 409 });
    // 已停止但保留提交记录的任务也可以绑定，否则其提交记录会一直阻挡同型号/同源的新任务。
    const op = t.operation, targetId = String(id || '').trim();
    if (!['click_started','accepted'].includes(op?.stage) || op.receipt?.instanceId || !['reconciling','attention','paused','cancelled'].includes(t.state))
      fail('STATE', '当前任务没有待核对且未绑定实例的提交记录');
    const wasCancelled = t.state === 'cancelled';
    this.busy = true;
    try {
      const receipt = await this.adapters[t.config.provider].attach(t, targetId);
      if (t.operation !== op) fail('TASK_CHANGED', '核对期间提交记录已变化，请刷新后查看', { status: 409 });
      if (!targetId || receipt?.instanceId !== targetId || this.claimedIds(t).has(targetId)) fail('INSTANCE_CLAIMED', '目标实例无法绑定，或已绑定到其他任务', { status: 409 });
      // 绑定过程中被停止的任务保持停止；绑定前已停止的任务由用户主动绑定，恢复核对此实例。
      const now = this.clock();
      this.store.patch(t, { operation: { ...op, stage: 'accepted', receipt }, manualDataVerifiedAt: null, lastError: null,
        state: t.state === 'cancelled' && !wasCancelled ? 'cancelled' : 'verifying', nextCheckAt: now, verifySince: now });
      this.stopOtherPaidTasks(t);
      this.store.log(t, 'info', '已绑定经过型号与地区校验的目标实例，后续只检查此实例');
    } finally { this.busy = false; }
  }
  // 列表核对是只读操作，暂未看到新增实例时保留付费保护。
  async recheck(t) {
    if (this.stopping) fail('BUSY', '后台正在停止，未开始核对', { status: 409 });
    if(t.config.provider!=='autodl') fail('PROVIDER_REMOVED','旧版演练任务已停用',{status:410});
    if (this.busy) fail('BUSY', '浏览器正在执行检查，请稍后再核对', { status: 409 });
    const op = t.operation;
    if (!op || op.receipt?.instanceId || !['click_started','accepted'].includes(op.stage) || !['reconciling','attention','paused','cancelled'].includes(t.state))
      fail('STATE', '当前任务没有待核对且未绑定实例的提交记录');
    // 给平台留出创建与列表刷新的时间，避免过早读到空结果。
    if (this.clock() - clickTime(op) < RECHECK_MIN_AGE) fail('TOO_EARLY', '点击后不足2分钟，平台可能仍在创建实例，请稍后再核对', { status: 409 });
    this.busy = true;
    try {
      const result = await this.adapters[t.config.provider].recheckSubmission(t);
      if (t.operation !== op) fail('TASK_CHANGED', '核对期间提交记录已变化，请刷新后查看', { status: 409 });
      if (result.extra.length) {
        this.store.log(t, 'warn', '重新核对：实例列表有 ' + result.extra.length + ' 个提交前没有的实例（' + result.extra.slice(0, 3).map(i => i.id).join('、') + '），请确认后绑定；提交记录保留');
        return { cleared: false, extra: result.extra };
      }
      this.store.log(t, 'warn', '重新核对：暂未看到新增实例，提交记录已保留，任务不会再次创建');
      return { cleared: false, extra: [] };
    } finally { this.busy = false; }
  }
  async releaseSubmission(t, value = {}) {
    if (this.busy || this.stopping) fail('BUSY', '后台正在操作，未解除提交记录', { status: 409 });
    const op = t.operation;
    if (op?.stage !== 'click_started' || op.receipt?.instanceId || !['reconciling','attention','paused','cancelled'].includes(t.state))
      fail('STATE', '仅可核对尚未确认受理的点击', { status: 409 });
    if (value.confirmed !== true) fail('CONFIRM', '请确认当前待核对操作', { status: 409 });
    if (typeof value.operationId !== 'string' || value.operationId !== op.id)
      fail('TASK_CHANGED', '提交记录已变化，请刷新后重新核对', { status: 409 });
    const knownIds = value.knownIds ?? [];
    if (!Array.isArray(knownIds) || knownIds.length > 50 || knownIds.some(id => typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id)))
      fail('CONFIRM', '已核对的实例 ID 无效，请刷新后重新核对');
    if (this.clock() - clickTime(op) < RECHECK_MIN_AGE) fail('TOO_EARLY', '点击后不足2分钟，请稍后核对', { status: 409 });
    this.busy = true;
    try {
      const result = await this.adapters[t.config.provider].recheckSubmission(t);
      if (t.operation !== op) fail('TASK_CHANGED', '提交记录已变化，请刷新后重新核对', { status: 409 });
      if (result.notCreated !== true || result.extra.length) return { released: false, extra: result.extra };
      this.store.patch(t, { operation: null, state: t.state === 'cancelled' ? 'cancelled' : 'paused',
        releasedSubmissions: [...(t.releasedSubmissions || []), { ...op, releasedAt: this.clock() }].slice(-5) });
      return { released: true, extra: [] };
    } finally { this.busy = false; }
  }
}
