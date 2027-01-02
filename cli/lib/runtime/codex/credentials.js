import { UNSUPPORTED } from '../contract.js';
import { execFile } from 'node:child_process';
import { promisify, stripVTControlCharacters } from 'node:util';
import { classifyCodexLoginStatus } from '../../auth-parsers.js';
import { runtimeExecutable } from '../session-command.js';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { writePrivateFile } from '../../private-file.js';
import { credentialUnavailable } from '../../credentials/store.js';
import { probeCodexApiKey, resolveInitBaseUrl } from './auth.js';
import { parse as parseToml } from 'smol-toml';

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
    fs.mkdirSync(path.join(shared, 'sessions'), { recursive: true, mode: 0o700 });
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

// Codex CLI 0.180.0 reads the auth storage setting from the shared config.
const fileStorageArgs = ['-c', 'cli_auth_credentials_store="file"'];
const execute = promisify(execFile);

async function builtinKind({ env = process.env } = {}) {
  const home = env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex');
  try {
    const config = parseToml(fs.readFileSync(path.join(home, 'config.toml'), 'utf8'));
    if (config.model_provider && config.model_provider !== 'openai') return null;
  } catch (error) {
    if (error.code !== 'ENOENT') return null;
  }
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(home, 'auth.json'), 'utf8'));
    if (auth.auth_mode === 'chatgpt') return 'login';
    if (auth.auth_mode === 'apikey') return 'api-key';
  } catch { /* unreadable */ }
  return null;
}

export const codexLoginStatusArgs = credential =>
  [...(credential?.kind === 'login' ? fileStorageArgs : []), 'login', 'status'];

function parseDeviceLogin(stdout) {
  const lines = stripVTControlCharacters(stdout).split(/\r?\n/);
  lines.pop();
  const url = lines.map(line => line.trim()).find(line => line.startsWith('https://'));
  const label = lines.findIndex(line => line.includes('Enter this one-time code'));
  const code = label >= 0 && lines.slice(label + 1).map(line => line.trim()).find(Boolean);
  const userCode = code && /^([A-Z0-9]+-[A-Z0-9]+)(?:\s|$)/.exec(code)?.[1];
  return url && userCode ? { url, userCode, needsCode: false } : null;
}

const login = Object.freeze({
  verificationOrigins: Object.freeze(['https://auth.openai.com']),
  ttlMs: 15 * 60_000,
  userCodeHint: {
    en: 'In ChatGPT security settings, enable device code login.',
    zh: '需要先在 ChatGPT 安全设置里打开「设备码登录」。',
  },
  async start({ dir, env, spawn }) {
    const handle = spawn(runtimeExecutable('codex', env), [...fileStorageArgs, 'login', '--device-auth'], {
      env: { ...env, CODEX_HOME: dir }, parse: parseDeviceLogin,
    });
    const link = await handle.link;
    return link && { handle, ...link };
  },
  poll: handle => handle.exited ? { done: true, ok: handle.code === 0 } : { done: false },
  cancel: handle => handle.cancel(),
  finalize: (_handle, dir) => ensureCredentialLinks(dir),
});

async function verifyLogin(credential, { env = process.env, signal, execFile: run = execute }) {
  const uncertain = { ok: false, reason: 'unavailable', uncertain: true };
  try {
    if (!fs.statSync(credential.dir).isDirectory()) return uncertain;
    const childEnv = { ...env, CODEX_HOME: credential.dir };
    for (const key of ['CODEX_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL']) delete childEnv[key];
    const { stdout, stderr } = await run(runtimeExecutable('codex', childEnv), codexLoginStatusArgs(credential), {
      env: childEnv, signal, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
    });
    if (classifyCodexLoginStatus([stdout, stderr].join('\n')) === 'success') return { ok: true };
  } catch (error) {
    if (typeof error.code === 'number' && classifyCodexLoginStatus([error.stdout, error.stderr].join('\n')) === 'failure') {
      return { ok: false, reason: 'unauthorized' };
    }
  }
  return uncertain;
}

export function codexCredentialArgs(credential) {
  if (!credential || credential.builtin) return [];
  if (credential.kind === 'login') {
    // Keep the provider and endpoint together. Recheck the built-in endpoint when upgrading Codex.
    return [...fileStorageArgs, '-c', 'model_provider="openai"', '-c', 'openai_base_url="https://chatgpt.com/backend-api/codex"'];
  }
  const { official, baseUrl } = effectiveAddress(credential);
  return official
    ? ['-c', 'model_provider="openai"', '-c', `openai_base_url=${JSON.stringify(baseUrl)}`, ...fileStorageArgs]
    : ['-c', 'model_provider="zcred"', '-c', 'model_providers.zcred.name="Credential"',
        '-c', `model_providers.zcred.base_url=${JSON.stringify(baseUrl)}`,
        '-c', 'model_providers.zcred.wire_api="responses"', '-c', 'model_providers.zcred.requires_openai_auth=true', ...fileStorageArgs];
}

function launch(credential) {
  return { env: { CODEX_HOME: credential.dir }, args: codexCredentialArgs(credential) };
}

function readSecret(credential) {
  const auth = JSON.parse(fs.readFileSync(path.join(credential.dir, 'auth.json'), 'utf8'));
  return auth?.auth_mode === 'apikey' && typeof auth.OPENAI_API_KEY === 'string' ? auth.OPENAI_API_KEY : null;
}

export const credentials = Object.freeze({
  login,
  accountIdentity: UNSUPPORTED,
  builtinKind,
  builtinBaseUrl({ root }) {
    const opts = { codexBaseUrl: null };
    resolveInitBaseUrl(opts, { zylosDir: root });
    return opts.codexBaseUrl;
  },
  readSecret,
  defaultBaseUrl: DEFAULT_URL,
  savedNotice: UNSUPPORTED,
  kinds: Object.freeze({ login: { kind: 'login', baseUrl: 'none', input: 'login' }, 'api-key': { kind: 'api-key', baseUrl: 'optional', input: 'secret' } }),
  envKeys: Object.freeze(['CODEX_HOME', 'CODEX_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL']),
  launch,
  overrideWarnings: () => [],
  store(dir, { secret }, ctx = {}) {
    writePrivateFile(path.join(dir, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: secret }) + '\n');
    ensureCredentialLinks(dir, ctx.env);
  },
  async verify(credential, ctx = {}) {
    if (credential.kind === 'login') return verifyLogin(credential, ctx);
    let key;
    try {
      key = readSecret(credential);
    } catch {
      return { ok: false, reason: 'unavailable', uncertain: true };
    }
    if (!key) {
      return { ok: false, reason: 'bad_response' };
    }
    const { baseUrl } = effectiveAddress(credential);
    const endpoint = new URL(baseUrl);
    endpoint.pathname = endpoint.pathname.replace(/\/+$/, '') + '/models';
    const result = await probeCodexApiKey({ key, endpoint: endpoint.href, fetch: ctx.fetch });
    if (result.status === 'success') return { ok: true };
    if (result.status === 'failure') return { ok: false, reason: 'unauthorized' };
    return { ok: false, reason: result.reason === 'http_probe_network_error' ? 'network' : 'bad_response', uncertain: true };
  },
});
