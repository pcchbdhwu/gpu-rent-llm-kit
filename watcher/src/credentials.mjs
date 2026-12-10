import { fail } from './errors.mjs';
import { DISABLED_BY_P0_POLICY } from './config.mjs';

const disabled = () => fail(DISABLED_BY_P0_POLICY, DISABLED_BY_P0_POLICY, { status: 403 });
export function systemSecretProtector() {
  return { available: false, method: 'disabled', protect: disabled, unprotect: disabled };
}

export function withoutCredentials(data) {
  const { protectedSecrets, aiSettings, walletSettings, settings = {}, ...state } = data;
  const { webhookUrl, webhookToken, wechatToken, webhookEnabled, wechatEnabled, rememberCredentials, ...localSettings } = settings;
  return { ...state, settings: localSettings };
}
