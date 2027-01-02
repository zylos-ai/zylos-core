import { protectedPaths } from './protected-paths.js';
import { createIdentity } from '../shared/identity.js';
import { writeEnvFile } from '../../env.js';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { agyApiKey, agyCredentialPaths, syncAgyConfig } from './hooks.js';
import { env as runtimeEnv } from './launch.js';
import { launchEnvironment, readLaunchDotenv } from '../session-command.js';
import { ZYLOS_DIR } from '../../config.js';
import { credentialEnvValue, isValidBaseUrl, upsertEnvValue, warnUnrestrictedCredentialFiles } from '../../runtime-setup.js';
import { UNSUPPORTED } from '../contract.js';

const DEFAULT_API_BASE = 'https://generativelanguage.googleapis.com';
const MODELS_PATH = '/v1beta/models';
const subscriptionSettingsArgs = Object.freeze(['--settings', '{"modelProvider":""}']);

function initOptionsFromEnv(opts, { root, savedDefault = false } = {}) {
  if (!savedDefault && !opts.agyApiKey && process.env.GEMINI_API_KEY && !readLaunchDotenv(root).GEMINI_API_KEY) opts.agyApiKey = process.env.GEMINI_API_KEY;
}

export function agyModelsUrl(env) {
  const base = env.GOOGLE_GEMINI_BASE_URL;
  if (base === undefined || base === '') return DEFAULT_API_BASE + MODELS_PATH;
  if (!isValidBaseUrl(base)) return null;

  const url = new URL(base);
  if (url.protocol !== 'https:') return null;
  url.pathname = url.pathname.replace(/\/+$/, '') + MODELS_PATH;
  return url.href;
}

/** curl uses the same proxy environment as agy; the key is supplied only on stdin. */
export function requestAgyModels({ env, key, url, execute = execFile }) {
  if (/[\r\n]/.test(key)) return Promise.reject(new Error('Invalid API key header'));
  return new Promise((resolve, reject) => {
    // Disable curlrc and URL globbing, and leave redirects disabled.
    const args = ['-q', '--silent', '--output', '/dev/null', '--write-out', '%{http_code}',
      '--proto', '=https', '--max-time', '10', '--header', '@-', '--globoff', '--url', url];
    const child = execute('curl', args, {
      env: env.HTTPS_PROXY ? { ...env, https_proxy: env.HTTPS_PROXY } : env, encoding: 'utf8', timeout: 11_000, killSignal: 'SIGKILL', maxBuffer: 1024,
    }, (error, stdout) => {
      if (error) reject(new Error('API probe connection failed'));
      else resolve(/^\d{3}$/.test(stdout.trim()) ? Number(stdout.trim()) : 0);
    });
    child.stdin.on('error', () => {}); // Early curl exit is handled by its callback.
    child.stdin.end(`x-goog-api-key: ${key}\n`);
  });
}

export async function checkAuth(options = {}) {
  let env;
  try { env = launchEnvironment(options.root || ZYLOS_DIR, options.env, { runtimeEnv }); }
  catch { return { status: 'uncertain', reason: 'environment_unreadable' }; }
  const key = options.apiKey ?? env.GEMINI_API_KEY;
  if (!key) return checkSubscription(options.command ?? findExecutable(options.env), env, options.execFile ?? execFile);
  const url = agyModelsUrl(env);
  if (url === null) return { status: 'uncertain', reason: 'http_probe_base_url_invalid' };
  try {
    // Keep the credential out of URLs, subprocess argv and returned errors.
    const status = await requestAgyModels({ env, key, url, execute: options.execFile || execFile });
    if (status === 200) return { status: 'success', reason: 'http_probe_200' };
    if ([400, 401, 403].includes(status)) return { status: 'failure', reason: `http_probe_${status}` };
    return { status: 'uncertain', reason: `http_probe_uncertain_${status}` };
  } catch {
    return { status: 'uncertain', reason: 'http_probe_network_error' };
  }
}

function checkSubscription(command, env, execute) {
  return new Promise(resolve => {
    const uncertain = { status: 'uncertain', reason: 'subscription_probe_unconfirmed' };
    if (command === null) return resolve(uncertain);
    execute(command, [...subscriptionSettingsArgs, 'models'], {
      env, cwd: env.HOME, encoding: 'utf8', timeout: 11_000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024,
    }, (error, stdout, stderr) => {
      if (!error) return resolve({ status: 'success', reason: 'subscription_probe_ok' });
      if (Number.isInteger(error.code) && !error.signal && /Please sign in/i.test(stdout + stderr)) {
        return resolve({ status: 'failure', reason: 'not_logged_in' });
      }
      resolve(uncertain);
    });
  });
}

function credentialFiles() {
  const envFile = path.join(ZYLOS_DIR, '.env');
  return agyApiKey(ZYLOS_DIR) ? [envFile] : [envFile, ...agyCredentialPaths()];
}

function saveCredential(kind, value, warnings) {
  if (kind !== 'apiKey' || !saveAgyApiKey(value)) return false;
  warnUnrestrictedCredentialFiles(credentialFiles(), warnings);
  return true;
}

/** Save the key in the instance environment without touching native login files. */
export function saveAgyApiKey(apiKey) {
  const encoded = credentialEnvValue(apiKey);
  if (encoded === null) return false;
  try {
    const envPath = path.join(ZYLOS_DIR, '.env');
    let content = '';
    try { content = fs.readFileSync(envPath, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    content = content.replace(/^[^\S\r\n]*(?:export[^\S\r\n]+)?GEMINI_API_KEY(?:[^\S\r\n]*=|:[^\S\r\n]+).*(?:\r?\n|$)/gm, '');
    writeEnvFile(envPath, upsertEnvValue(content, 'GEMINI_API_KEY', encoded, 'Gemini API key for Antigravity CLI'));
    process.env.GEMINI_API_KEY = apiKey;
    return true;
  } catch { return false; }
}

const { findExecutable } = createIdentity('agy');

const nativeLogin = Object.freeze({
  args: subscriptionSettingsArgs,
  deviceArgs: null,
});
const remedy = 'set a Gemini API key with zylos runtime agy --save-apikey <key> or run zylos auth agy in an interactive terminal';
const subscriptionNotice = "Uses your own Google AI subscription. Google's terms permit running the unmodified Antigravity CLI through tools such as Zylos; do not share one subscription between people. https://antigravity.google/terms";

async function initAuthenticate(opts, { skipConfirm, choose, secret, nativeLogin: login, log, reportError, deps = {}, savedDefault = false }) {
  const { findExecutable: findCli = findExecutable, agyAuth = checkAuth } = deps;
  const command = findCli();
  const probe = async apiKey => {
    try { return await agyAuth({ apiKey, command }); }
    catch { return { status: 'uncertain' }; }
  };
  let apiKey = opts.agyApiKey;
  let authenticated = Boolean(apiKey) || savedDefault || (command !== null && (await probe()).status === 'success');

  if (command !== null && !authenticated && !skipConfirm) {
    const method = await choose('How would you like to authenticate Antigravity?',
      ['Gemini API key', `Google subscription login. ${subscriptionNotice}`]);
    if (method === 2) {
      log('After signing in, type /exit to return to Zylos.');
      const result = await login(command, nativeLogin.args);
      authenticated = result.status === 0 && (await probe()).status === 'success';
    } else {
      const key = await secret('Gemini API key: ');
      if (key && credentialEnvValue(key) !== null) {
        authenticated = true;
        apiKey = key;
      }
    }
  }

  if (!authenticated) reportError(`Antigravity authentication was not confirmed; ${remedy}.`);
  return {
    authenticated, exitCode: authenticated ? 0 : 1, apiAttempted: Boolean(apiKey),
    pending: apiKey ? { credential: { kind: 'api-key', secret: apiKey, baseUrl: null } } : {},
  };
}

export const auth = Object.freeze({
  checkAuth,
  cliHelp: Object.freeze([
    '--save-apikey <key>             GEMINI_API_KEY',
    'zylos auth agy                  Google subscription login (interactive terminal)',
  ]),
  initAuthenticate,
  initOptionsFromEnv,
  initApplyBaseUrl: UNSUPPORTED,
  initPersist: ({ apiKey }) => {
    if (!saveAgyApiKey(apiKey)) return false;
    syncAgyConfig();
    return true;
  },
  remedy,
  credentialFiles,
  protectedPaths,
  credentialKinds: Object.freeze({ apiKey: '<key>' }),
  saveBaseUrl: UNSUPPORTED,
  baseUrlExample: UNSUPPORTED,
  nativeLogin,
  afterLogin: UNSUPPORTED,
  overrideWarnings: UNSUPPORTED,
});
