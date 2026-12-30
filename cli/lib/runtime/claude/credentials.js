import { UNSUPPORTED } from '../contract.js';
import { CLAUDE_BUILTIN_ENV_KEYS } from '../../config.js';
import { checkAuth, claudeSettingsOverrideNotice, computeRelayTraffic } from './auth.js';

const credentialEnvKeys = Object.freeze([...CLAUDE_BUILTIN_ENV_KEYS, 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX']);

const keys = {
  'api-key': ['ANTHROPIC_API_KEY', 'apiKey'],
  'setup-token': ['CLAUDE_CODE_OAUTH_TOKEN', 'setupToken'],
  'auth-token': ['ANTHROPIC_AUTH_TOKEN', 'authToken'],
};

function launch(credential) {
  const [key, kind] = keys[credential.kind];
  const { baseUrl } = credential;
  const env = { [key]: credential.secret };
  if (baseUrl) env.ANTHROPIC_BASE_URL = baseUrl;
  if (computeRelayTraffic({ baseUrl, credential: kind })) env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  return { env, args: [] };
}

function overrideWarnings(credential) {
  const warning = claudeSettingsOverrideNotice(launch(credential).env);
  return warning ? [warning] : [];
}

export const credentials = Object.freeze({
  login: UNSUPPORTED,
  accountIdentity: UNSUPPORTED,
  kinds: Object.freeze({
    'api-key': { kind: 'api-key', baseUrl: 'optional', input: 'secret' },
    'setup-token': { kind: 'setup-token', baseUrl: 'none', input: 'secret' },
    'auth-token': { kind: 'auth-token', baseUrl: 'required', input: 'secret' },
  }),
  envKeys: credentialEnvKeys,
  launch,
  store: UNSUPPORTED,
  background: UNSUPPORTED,
  overrideWarnings,
  async verify(credential, ctx = {}) {
    const result = await checkAuth({ ...ctx, credentialEnv: launch(credential).env, credentialEnvKeys });
    if (result.status === 'success') return { ok: true };
    if (result.status === 'failure') return { ok: false, reason: 'unauthorized' };
    return { ok: false, reason: 'bad_response', uncertain: true };
  },
});
