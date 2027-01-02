import { UNSUPPORTED } from '../contract.js';
import { accountIdentity, fileTokenEnv, login } from './login.js';
import { agyCredentialEnvironment } from './credential-environment.js';
import { agyModelsUrl, requestAgyModels } from './auth.js';
import { agyCredentialPaths } from './hooks.js';
import fs from 'node:fs';
import { readLaunchDotenv } from '../session-command.js';

function launch(credential) {
  if (credential.kind === 'login') return { env: { ...fileTokenEnv }, args: ['--gemini_dir', credential.dir, '--no-server'] };
  const env = { GEMINI_API_KEY: credential.secret };
  if (credential.baseUrl) env.GOOGLE_GEMINI_BASE_URL = credential.baseUrl;
  return { env, args: [] };
}

async function builtinKind({ env = process.env } = {}) {
  if (env.GEMINI_API_KEY) return 'api-key';
  try { if (agyCredentialPaths(env.HOME).some(file => fs.existsSync(file))) return 'login'; } catch { /* unreadable */ }
  return null;
}

export const credentials = Object.freeze({
  login,
  accountIdentity,
  builtinKind,
  builtinBaseUrl: ({ root }) => readLaunchDotenv(root).GOOGLE_GEMINI_BASE_URL,
  readSecret: UNSUPPORTED,
  defaultBaseUrl: UNSUPPORTED,
  savedNotice: UNSUPPORTED,
  kinds: Object.freeze({ login: { kind: 'login', baseUrl: 'none', input: 'login' }, 'api-key': { kind: 'api-key', baseUrl: 'optional', input: 'secret' } }),
  envKeys: Object.freeze(['GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL', ...Object.keys(fileTokenEnv)]),
  launch,
  store: UNSUPPORTED,
  overrideWarnings: () => [],
  async verify(credential, ctx = {}) {
    if (credential.kind === 'login') {
      const result = await accountIdentity(credential, ctx);
      if (result.ok && result.account === credential.meta.account) return { ok: true };
      return result.ok || result.reason === 'signed_out' ? { ok: false, reason: 'unauthorized' }
        : { ok: false, reason: 'unavailable', uncertain: true };
    }
    let env;
    try {
      env = { ...agyCredentialEnvironment(ctx), ...launch(credential).env };
    } catch {
      return { ok: false, reason: 'unavailable', uncertain: true };
    }
    if (!credential.baseUrl) delete env.GOOGLE_GEMINI_BASE_URL;
    const url = agyModelsUrl(env);
    if (!url) return { ok: false, reason: 'bad_response' };
    try {
      const status = await requestAgyModels({ env, key: credential.secret, url, execute: ctx.execFile });
      if (status === 200) return { ok: true };
      if (status === 400 || status === 401) return { ok: false, reason: 'unauthorized' };
      if (status === 403) return { ok: false, reason: 'forbidden' };
      if (status === 429) return { ok: false, reason: 'rate_limited', uncertain: true };
      return { ok: false, reason: status >= 500 ? 'server_error' : 'bad_response', uncertain: true };
    } catch {
      return { ok: false, reason: 'network', uncertain: true };
    }
  },
});
