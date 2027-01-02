import { UNSUPPORTED } from '../contract.js';
import { CLAUDE_BUILTIN_ENV_KEYS } from '../../config.js';
import { checkAuth, claudeCredentialIn, claudeSettingsOverrideNotice, computeRelayTraffic, resolveInitBaseUrl, relayLoginNotice } from './auth.js';
import { runtimeExecutable } from '../session-command.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const credentialEnvKeys = Object.freeze([...CLAUDE_BUILTIN_ENV_KEYS, 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX']);

const keys = {
  'api-key': ['ANTHROPIC_API_KEY', 'apiKey'],
  'setup-token': ['CLAUDE_CODE_OAUTH_TOKEN', 'setupToken'],
  'auth-token': ['ANTHROPIC_AUTH_TOKEN', 'authToken'],
};
const run = promisify(execFile);

async function builtinKind({ env = process.env } = {}) {
  if (claudeSettingsOverrideNotice(env, credentialEnvKeys)) return null;
  const selected = claudeCredentialIn(env);
  if (selected === 'authToken') return 'auth-token';
  if (selected === 'apiKey') return 'api-key';
  if (selected === 'setupToken') return 'setup-token';
  try {
    const result = await run(runtimeExecutable('claude'), ['auth', 'status', '--json'], { env, timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 });
    const status = JSON.parse(result.stdout);
    return status?.loggedIn === true && status.authMethod === 'claude.ai' ? 'login' : null;
  } catch { return null; }
}

function launch(credential) {
  const [key, kind] = keys[credential.kind];
  const { baseUrl } = credential;
  const env = { [key]: credential.secret };
  if (baseUrl) env.ANTHROPIC_BASE_URL = baseUrl;
  if (computeRelayTraffic({ baseUrl, credential: kind })) env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  return { env, args: [] };
}

function overrideWarnings(credential) {
  const warning = claudeSettingsOverrideNotice(launch(credential).env, credentialEnvKeys);
  return warning ? [warning] : [];
}

export const credentials = Object.freeze({
  login: UNSUPPORTED,
  accountIdentity: UNSUPPORTED,
  builtinKind,
  builtinBaseUrl({ root }) {
    const opts = { baseUrl: null };
    resolveInitBaseUrl(opts, { zylosDir: root });
    return opts.baseUrl;
  },
  defaultBaseUrl: 'https://api.anthropic.com',
  readSecret: UNSUPPORTED,
  savedNotice: ({ kind, baseUrl }) => kind === 'setup-token' ? relayLoginNotice(baseUrl) : null,
  kinds: Object.freeze({
    'setup-token': { kind: 'setup-token', baseUrl: 'optional', input: 'secret' },
    'api-key': { kind: 'api-key', baseUrl: 'optional', input: 'secret' },
    'auth-token': { kind: 'auth-token', baseUrl: 'required', input: 'secret' },
  }),
  envKeys: credentialEnvKeys,
  launch,
  store: UNSUPPORTED,
  overrideWarnings,
  async verify(credential, ctx = {}) {
    const result = await checkAuth({ ...ctx, credentialEnv: launch(credential).env, credentialEnvKeys });
    if (result.status === 'success') return { ok: true };
    if (result.status === 'failure') return { ok: false, reason: 'unauthorized' };
    return { ok: false, reason: 'bad_response', uncertain: true };
  },
});
