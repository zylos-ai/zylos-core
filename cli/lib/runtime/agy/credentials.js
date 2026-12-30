import { UNSUPPORTED } from '../contract.js';
import { agyModelsUrl, requestAgyModels } from './auth.js';

function launch(credential) {
  const env = { GEMINI_API_KEY: credential.secret };
  if (credential.baseUrl) env.GOOGLE_GEMINI_BASE_URL = credential.baseUrl;
  return { env, args: [] };
}

export const credentials = Object.freeze({
  login: UNSUPPORTED,
  accountIdentity: UNSUPPORTED,
  kinds: Object.freeze({ 'api-key': { kind: 'api-key', baseUrl: 'optional', input: 'secret' } }),
  envKeys: Object.freeze(['GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL']),
  launch,
  store: UNSUPPORTED,
  background: UNSUPPORTED,
  overrideWarnings: () => [],
  async verify(credential, ctx = {}) {
    const env = { ...(ctx.env ?? process.env), ...launch(credential).env };
    if (!credential.baseUrl) delete env.GOOGLE_GEMINI_BASE_URL;
    const url = agyModelsUrl(env);
    if (!url) return { ok: false, reason: 'bad_response' };
    try {
      const status = await requestAgyModels({ env, key: credential.secret, url, execute: ctx.execFile });
      if (status === 200) return { ok: true };
      if (status === 401 || status === 403) return { ok: false, reason: status === 401 ? 'unauthorized' : 'forbidden' };
      if (status === 429) return { ok: false, reason: 'rate_limited', uncertain: true };
      return { ok: false, reason: status >= 500 ? 'server_error' : 'bad_response', uncertain: true };
    } catch {
      return { ok: false, reason: 'network', uncertain: true };
    }
  },
});
