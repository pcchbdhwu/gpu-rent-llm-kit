import { fail } from './errors.mjs';
import { archCudaProblem, gpuKey } from './matching.mjs';
import { CREATE_IMAGE_SOURCES, createImageSource, imageCuda, imageMusa, MUSA_REGION,
  normalizeImageRef, privateImageId, communityImageVersion, validImageName } from './images.mjs';
export const REGIONS = ['北京B区', '西北B区', '重庆A区', '内蒙B区', '北京A区', '佛山区', 'V100专区', 'A800专区', MUSA_REGION];
// GPU 型号不再内置预设：表单从 AutoDL 创建页按地区同步官方型号（gpu-catalog.mjs），其他型号由用户精确填写。
export const GPU_MODEL_MAX_LENGTH = 80;
export const MAX_TASK_GPU_MODELS = 20;
export const GPU_COUNTS = Object.freeze([1, 2, 3, 4, 5, 6, 7, 8, 10, 12]);
export function parseGpuCount(value, fallback = 1) {
  if (value === undefined) return fallback;
  const count = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return GPU_COUNTS.includes(count) ? count : null;
}
export const POLL_SECONDS = Object.freeze({ min: 60, max: 300, default: 60 });
export const SCAN_SCOPES = ['full', 'first-page'];
export const SCAN_METHODS = ['page'];
export const FULL_SCAN_SECONDS = Object.freeze({ min: 60, max: 3600, default: 300 });
export const INSTANCE_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const CUDA_VERSION = /^1\d\.\d{1,2}$/;
export const DISABLED_BY_P0_POLICY = 'DISABLED_BY_P0_POLICY';
export const p0Policy = Object.freeze({
  scanMethod: 'page', pricePolicy: 'limits', apiDisabled: true, walletDisabled: true,
  aiDisabled: true, externalNotifyDisabled: true,
});
export const pageFullSeconds = config => config.fullScanIntervalSeconds ?? FULL_SCAN_SECONDS.default;
function hasImagePin(config) {
  const source = createImageSource(config), { imageId, imageVersion, imagePath, imageRef } = config;
  if (imageId && imageVersion) return true;
  if (source === 'official') return Array.isArray(imagePath) && imagePath.length === 4
    && imagePath.every(part => typeof part === 'string' && part.trim());
  if (!validImageName(imageRef?.name)) return false;
  if (source === 'private') return privateImageId(imageRef.id);
  return source === 'community' && !imageRef.name.includes(':') && communityImageVersion(imageRef.version);
}

export const canAutoOnce = config => config.action === 'auto_once' && config.paidConsent === true
  && config.scanMethod === 'page' && config.pricePolicy === 'limits' && config.gpuCount === 1
  && ['maxGpuHourly', 'maxTotalHourly', 'maxStorageDaily'].every(key => Number.isFinite(config[key]) && config[key] > 0)
  && (config.mode === 'power_on' || config.mode === 'clone' || (config.mode === 'create' && hasImagePin(config)));

export function migrateTaskConfig(config) {
  if (config.scanMethod !== 'api' && config.pricePolicy !== 'official' && config.action !== 'execute') return config;
  const powerOn = config.mode === 'power_on';
  return { ...config, action: 'observe', paidConsent: false, scanMethod: 'page', pricePolicy: 'limits',
    pollSeconds: Math.min(300, Math.max(60, config.pollSeconds || 60)),
    fullScanIntervalSeconds: FULL_SCAN_SECONDS.default,
    minVramGiB: config.minVramGiB ?? (powerOn ? null : 24), minRamGiB: config.minRamGiB ?? (powerOn ? null : 28),
    minDataDiskGiB: config.minDataDiskGiB ?? (powerOn ? null : 50) };
}
export function normalizeGpuModel(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim() === '__custom__') fail('CONFIG', '请选择 GPU 精确型号，或填写其他型号');
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value)) fail('CONFIG', 'GPU 型号必须是单行名称，不能包含控制字符');
  const model = value.trim().replace(/\s+/gu, ' ');
  if (model.length > GPU_MODEL_MAX_LENGTH || !/[\p{L}\p{N}]/u.test(model)) fail('CONFIG', 'GPU 型号应为 1～80 字符的精确名称，不能仅有符号');
  return model;
}
export function normalizeGpuModels(input, { allowEmpty = false } = {}) {
  if (allowEmpty && input.gpuModels === undefined && (input.gpuModel == null || input.gpuModel === '')) return [];
  if (input.gpuModels === undefined) return [normalizeGpuModel(input.gpuModel)];
  if (!Array.isArray(input.gpuModels) || (!allowEmpty && !input.gpuModels.length) || input.gpuModels.length > MAX_TASK_GPU_MODELS)
    fail('CONFIG', `请选择 1～${MAX_TASK_GPU_MODELS} 个 GPU 精确型号`);
  const models = new Map();
  for (const value of input.gpuModels) {
    const model = normalizeGpuModel(value), key = gpuKey(model);
    if (!models.has(key)) models.set(key, model);
  }
  return [...models.values()];
}
const text = (value, max = 120) => String(value ?? '').trim().slice(0, max);
// 只接受数字或十进制数字字符串；true、[5]、"0x10" 之类经 Number() 会变成数字的值一律拒绝。
function num(value, fallback, min, max, label, integer = false) {
  const n = value === '' || value == null ? fallback
    : typeof value === 'number' ? value : typeof value === 'string' && /^\s*-?\d+(?:\.\d+)?\s*$/.test(value) ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) fail('CONFIG', `${label}应在 ${min}～${max} 之间${integer ? '，且为整数' : ''}`);
  return n;
}
function positive(value, fallback, label) {
  return value === '' || value == null ? fallback : num(value, fallback, Number.MIN_VALUE, Infinity, label);
}

function optionalString(value, label) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f]/u.test(value))
    fail('CONFIG', label + ' 必须为单行文本');
  return value.trim();
}

export function normalizeConfig(input = {}) {
  for (const key of ['copyDataDisk', 'paidConsent']) {
    if (input[key] !== undefined && typeof input[key] !== 'boolean') fail('CONFIG', `${key} 必须为布尔值`);
  }
  const provider = input.provider ?? 'autodl';
  if (provider !== 'autodl') fail('CONFIG', '仅支持真实 AutoDL；旧版演练任务已停用');
  const mode = input.mode ?? 'create';
  if (!['create', 'clone', 'power_on'].includes(mode)) fail('CONFIG', '任务模式无效');
  const powerOn = mode === 'power_on';
  const action = input.action ?? 'observe';
  if (!['observe', 'auto_once'].includes(action)) fail('CONFIG', '执行方式无效');
  if (action === 'auto_once' && input.paidConsent !== true) fail('CONFIG', '自动付费需要明确确认付费授权');
  const paidConsent = action === 'auto_once';
  const scanMethod = input.scanMethod ?? 'page', pricePolicy = input.pricePolicy ?? 'limits';
  if (!SCAN_METHODS.includes(scanMethod)) fail('CONFIG', 'P0 仅允许 page 扫描');
  if (pricePolicy !== 'limits') fail('CONFIG', 'P0 仅允许 limits 价格策略');
  const gpuModels = normalizeGpuModels(input, { allowEmpty: powerOn }), [gpuModel = ''] = gpuModels;
  if (input.regions !== undefined && (!Array.isArray(input.regions) || input.regions.some(region => typeof region !== 'string')))
    fail('CONFIG', '地区必须由有效地区组成');
  const regions = [...new Set((input.regions ?? ['北京B区']).map(x => x.trim()))];
  if (!regions.length || regions.length > 2 || regions.some(x => !REGIONS.includes(x)))
    fail('CONFIG', '请选择一至两个有效地区');
  if (mode !== 'create' && regions.length !== 1) fail('CONFIG', '请选择目标实例所在的单个地区');
  const requestedTarget = input.targetInstanceId ?? (mode === 'clone' ? input.sourceId : null);
  const rawTargetInstanceId = mode === 'create' ? null : optionalString(requestedTarget, '目标实例 ID');
  if (mode !== 'create' && !INSTANCE_UUID.test(rawTargetInstanceId ?? '')) fail('CONFIG', '需要准确的目标实例 UUID');
  const targetInstanceId = rawTargetInstanceId ? rawTargetInstanceId.toLowerCase() : null;
  const musaRegion = regions.includes(MUSA_REGION);
  if (musaRegion && regions.length !== 1) fail('CONFIG', '摩尔线程专区使用 MUSA 镜像，请与其他地区分开建任务');
  if (musaRegion && mode === 'clone') fail('CONFIG', '摩尔线程专区暂只支持使用官方 MUSA 镜像新建，不支持克隆');
  // 旧新建任务使用基础镜像，克隆继续从源实例读取 CUDA。
  const imageSource = mode === 'create' ? createImageSource(input) : null;
  if (mode === 'create' && !CREATE_IMAGE_SOURCES.includes(imageSource)) fail('CONFIG', '镜像来源无效');
  const customImage = mode === 'create' && imageSource !== 'official';
  if (musaRegion && customImage) fail('CONFIG', '摩尔线程专区请使用官方 MUSA 镜像，暂不支持我的镜像或社区镜像');
  if (!musaRegion && input.musa) fail('CONFIG', 'MUSA 镜像只能用于摩尔线程专区');
  const usesMusaImage = mode === 'create' && musaRegion;
  const musa = usesMusaImage ? input.musa : '';
  if (usesMusaImage && (typeof musa !== 'string' || imageMusa(musa) !== musa || input.cuda))
    fail('CONFIG', '请为摩尔线程专区同步并选定官方 MUSA 镜像，不使用 CUDA 镜像');
  const imageRef = customImage ? normalizeImageRef(imageSource, input.imageRef) : null;
  const gpuCount = parseGpuCount(input.gpuCount);
  if (gpuCount === null || ((paidConsent || powerOn) && gpuCount !== 1)) fail('CONFIG', '自动付费和开机任务只允许一张 GPU');
  const imageId = mode === 'create' ? optionalString(input.imageId, '镜像 ID') : null;
  const imageVersion = mode === 'create' ? optionalString(input.imageVersion, '镜像版本') : null;
  if (!!imageId !== !!imageVersion) fail('CONFIG', '须同时指定准确的镜像 ID 和版本');
  const inputImagePath = mode === 'create'
    ? (Array.isArray(input.imagePath) ? input.imagePath : text(input.imagePath, 500).split('/')).map(x => text(x, 150)).filter(Boolean)
    : [];
  const imagePath = imageSource === 'official' ? inputImagePath : [];
  let cuda = '';
  if (mode === 'create' && !musaRegion) {
    if (customImage) {
      cuda = input.cuda;
    } else if (input.cuda == null || input.cuda === '') {
      cuda = CUDA_VERSION.test(imageVersion) ? imageVersion
        : gpuModels.some(model => archCudaProblem(model, '12.1')) ? '12.8' : '12.1';
    } else {
      cuda = text(input.cuda, 10);
    }
    if (typeof cuda !== 'string' || !CUDA_VERSION.test(cuda))
      fail('CONFIG', customImage ? '所选镜像的 CUDA 未确认，请重新读取镜像目录' : 'CUDA 版本请写成 12.1、12.8、13.0 等格式');
  }
  if (imageSource === 'official' && input.imagePath != null) {
    if (imagePath.length !== 4) fail('CONFIG', '请选择官方镜像的完整四级路径：框架 / 框架版本 / Python(系统) / ' + (musaRegion ? 'MUSA' : 'CUDA'));
    if (musaRegion ? imageMusa(imagePath.at(-1)) !== musa : imageCuda(imagePath.at(-1)) !== cuda)
      fail('CONFIG', '镜像路径最后一级必须与任务的 ' + (musaRegion ? 'MUSA' : 'CUDA') + ' 版本完全一致');
  }
  if (mode === 'create' && paidConsent && !hasImagePin({ imageSource, imageId, imageVersion, imagePath, imageRef }))
    fail('CONFIG', '自动付费新建需要准确的镜像 ID 和版本、官方完整四级路径或已确认的自定义镜像');
  if (mode === 'create' && !musaRegion) {
    const incompatible = gpuModels.map(model => archCudaProblem(model, cuda));
    if (incompatible.every(Boolean)) fail('CONFIG', incompatible[0] + '。请改选 CUDA 12.8 及以上的镜像或其他 GPU 型号');
  }
  const maxGpuHourly = positive(input.maxGpuHourly, null, '单卡每小时价格上限');
  const maxTotalHourly = positive(input.maxTotalHourly, null, '配置每小时总价上限');
  const maxStorageDaily = input.maxStorageDaily === 0 && !paidConsent ? 0 : positive(input.maxStorageDaily, null, '磁盘每日费用上限');
  if (paidConsent && [maxGpuHourly, maxTotalHourly, maxStorageDaily].includes(null))
    fail('CONFIG', '自动付费需要设置全部三个价格上限');
  const scanScope = input.scanScope ?? 'first-page';
  if (!SCAN_SCOPES.includes(scanScope)) fail('CONFIG', '扫描范围无效');
  const fullScanIntervalSeconds = num(input.fullScanIntervalSeconds ?? input.fullScanSeconds, FULL_SCAN_SECONDS.default,
    FULL_SCAN_SECONDS.min, FULL_SCAN_SECONDS.max, '完整翻页间隔秒', true);
  const rawDeadline = input.deadlineAt;
  const deadlineAt = typeof rawDeadline === 'string' ? Date.parse(rawDeadline) : rawDeadline ?? null;
  if (deadlineAt !== null && (!Number.isFinite(deadlineAt) || deadlineAt <= 0)) fail('CONFIG', '截止时间无效');
  const defaultName = powerOn ? `已有实例开机 · ${targetInstanceId.slice(0, 8)}`
    : `${mode === 'clone' ? '迁移克隆' : '新建实例'} · ${gpuModels.join(' / ')}`;
  return {
    name: text(input.name || defaultName, 80),
    provider, mode, action, paidConsent, gpuModel, gpuModels, gpuCount, regions, cuda, ...(musa ? { musa } : {}),
    targetInstanceId, sourceId: mode === 'clone' ? targetInstanceId : '',
    imageSource, imagePath, imageRef, imageId, imageVersion,
    copyDataDisk: mode === 'clone' && input.copyDataDisk !== false,
    minVramGiB: positive(input.minVramGiB, powerOn ? null : 24, '显存下限'),
    minRamGiB: positive(input.minRamGiB, powerOn ? null : 28, '内存下限'),
    minDataDiskGiB: positive(input.minDataDiskGiB, powerOn ? null : 50, '数据盘下限'),
    packId: optionalString(input.packId, 'Pack ID'), deadlineAt,
    runtimeReminderMinutes: positive(input.runtimeReminderMinutes, null, '运行提醒分钟'),
    extraDiskGB: num(input.extraDiskGB, 0, 0, 100000, '数据盘额外扩容 GB', true),
    pricePolicy, maxGpuHourly, maxTotalHourly, maxStorageDaily,
    pollSeconds: num(input.pollSeconds, POLL_SECONDS.default, POLL_SECONDS.min, POLL_SECONDS.max, '检查间隔秒', true),
    scanMethod, scanScope, fullScanIntervalSeconds, fullScanSeconds: fullScanIntervalSeconds,
    timeoutMinutes: num(input.timeoutMinutes, 1440, 1, 10080, '监测时长分钟', true),
  };
}
export function normalizeNotifications() {
  fail(DISABLED_BY_P0_POLICY, DISABLED_BY_P0_POLICY, { status: 403 });
}
