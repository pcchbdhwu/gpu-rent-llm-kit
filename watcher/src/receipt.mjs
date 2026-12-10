const SCHEMA = 'compute_ready_v1';

const text = value => typeof value === 'string' && value.length > 0;

export function publicReadyReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object') return null;
  if (receipt.schema !== undefined && receipt.schema !== SCHEMA) return null;
  const { intent_id, instance_id, region, gpu_model, hourly_price_cny, storage_daily_cny,
    pack_id, observed_state, verified_at } = receipt;
  if (![intent_id, instance_id, region, gpu_model, verified_at].every(text) || !Number.isFinite(Date.parse(verified_at))
    || observed_state !== 'running' || !Number.isFinite(hourly_price_cny) || hourly_price_cny <= 0
    || !Number.isFinite(storage_daily_cny) || storage_daily_cny < 0) return null;
  return {
    schema: SCHEMA, intent_id, provider: 'autodl', instance_id, region, gpu_model,
    hourly_price_cny, storage_daily_cny, pack_id: text(pack_id) ? pack_id : null, observed_state, server_ready: false, verified_at,
  };
}

export function buildReadyReceipt(task, instance, verifiedAt) {
  const { operation, config } = task;
  const quote = operation.quote;
  if (!quote || !Number.isFinite(quote.hourly) || !Number.isFinite(quote.storageDaily)
    || instance.running !== true || instance.failed || instance.id !== operation.receipt?.instanceId || instance.gpuVerified !== true) return null;
  return publicReadyReceipt({
    intent_id: operation.intent_id ?? operation.id, instance_id: instance.id,
    region: instance.region, gpu_model: instance.gpuModel,
    hourly_price_cny: quote.hourly, storage_daily_cny: quote.storageDaily,
    pack_id: config.packId ?? null, observed_state: 'running',
    verified_at: new Date(verifiedAt).toISOString(),
  });
}
