import { UNSUPPORTED } from '../contract.js';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { writePrivateFile } from '../../private-file.js';
import { credentialUnavailable } from '../../credentials/store.js';
import { probeCodexApiKey } from './auth.js';

const DEFAULT_URL = 'https://api.openai.com/v1';

function effectiveAddress(credential) {
  const url = new URL(credential.baseUrl ?? DEFAULT_URL);
  const official = url.origin === 'https://api.openai.com';
  const pathname = url.pathname.replace(/\/+$/, '');
  url.pathname = official && !pathname.endsWith('/v1') ? pathname + '/v1' : pathname;
  return { official, baseUrl: url.href };
}

export function ensureCredentialLinks(dir, env = process.env) {
  const shared = path.join(env.HOME || os.homedir(), '.codex');
  try {
    for (const [name, type] of [['config.toml', 'file'], ['sessions', 'dir']]) {
      const link = path.join(dir, name);
      const target = path.join(shared, name);
      try { fs.symlinkSync(target, link, type); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (fs.readlinkSync(link) === target) continue;
        const replacement = link + '.' + randomUUID();
        try {
          fs.symlinkSync(target, replacement, type);
          // Avoid replacing material that is no longer a symbolic link.
          fs.readlinkSync(link);
          fs.renameSync(replacement, link);
        } finally {
          try {
            fs.unlinkSync(replacement);
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
          }
        }
      }
    }
  } catch (error) {
    throw credentialUnavailable(error.code === 'ENOENT' ? 'missing' : 'corrupt');
  }
}

export function codexCredentialArgs(credential) {
  if (!credential || credential.builtin) return [];
  const { official, baseUrl } = effectiveAddress(credential);
  return official
    ? ['-c', 'model_provider="openai"', '-c', `openai_base_url=${JSON.stringify(baseUrl)}`]
    : ['-c', 'model_provider="zcred"', '-c', 'model_providers.zcred.name="Credential"',
        '-c', `model_providers.zcred.base_url=${JSON.stringify(baseUrl)}`,
        '-c', 'model_providers.zcred.wire_api="responses"', '-c', 'model_providers.zcred.requires_openai_auth=true'];
}

function launch(credential) {
  return { env: { CODEX_HOME: credential.dir }, args: codexCredentialArgs(credential) };
}

export const credentials = Object.freeze({
  login: UNSUPPORTED,
  accountIdentity: UNSUPPORTED,
  kinds: Object.freeze({ 'api-key': { kind: 'api-key', baseUrl: 'optional', input: 'secret' } }),
  envKeys: Object.freeze(['CODEX_HOME', 'CODEX_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL']),
  launch,
  background: UNSUPPORTED,
  overrideWarnings: () => [],
  store(dir, { secret }, ctx = {}) {
    writePrivateFile(path.join(dir, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: secret }) + '\n');
    ensureCredentialLinks(dir, ctx.env);
  },
  async verify(credential, ctx = {}) {
    let auth;
    try {
      auth = JSON.parse(fs.readFileSync(path.join(credential.dir, 'auth.json'), 'utf8'));
    } catch {
      return { ok: false, reason: 'unavailable', uncertain: true };
    }
    if (auth?.auth_mode !== 'apikey' || typeof auth.OPENAI_API_KEY !== 'string' || !auth.OPENAI_API_KEY) {
      return { ok: false, reason: 'bad_response' };
    }
    const { baseUrl } = effectiveAddress(credential);
    const endpoint = new URL(baseUrl);
    endpoint.pathname = endpoint.pathname.replace(/\/+$/, '') + '/models';
    const result = await probeCodexApiKey({ key: auth.OPENAI_API_KEY, endpoint: endpoint.href, fetch: ctx.fetch });
    if (result.status === 'success') return { ok: true };
    if (result.status === 'failure') return { ok: false, reason: 'unauthorized' };
    return { ok: false, reason: result.reason === 'http_probe_network_error' ? 'network' : 'bad_response', uncertain: true };
  },
});
