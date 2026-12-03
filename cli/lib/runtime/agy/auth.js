import { createIdentity } from '../shared/identity.js';
import { writeEnvFile } from '../../env.js';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import os from 'node:os';
import { agyCredentialPaths, agyEnvironment, clearAgyProvider } from './config.js';
import { syncAgyConfig } from './hooks.js';
import { prompt, promptChoice, promptSecret } from '../../prompts.js';
import { runNativeAuth } from '../shared/native-auth.js';
import { ZYLOS_DIR } from '../../config.js';
import { credentialEnvValue, upsertEnvValue, warnUnrestrictedCredentialFiles } from '../../runtime-setup.js';
import { UNSUPPORTED } from '../contract.js';

const MODELS_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

/** curl uses the same proxy environment as agy; the key is supplied only on stdin. */
export function requestAgyModels({ env, key, execute = execFile }) {
  if (/[\r\n]/.test(key)) return Promise.reject(new Error('Invalid API key header'));
  return new Promise((resolve, reject) => {
    // Disable curlrc and redirects: neither may send the credential elsewhere.
    const args = ['-q', '--silent', '--output', '/dev/null', '--write-out', '%{http_code}',
      '--proto', '=https', '--max-time', '10', '--header', '@-', '--url', MODELS_URL];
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
  try { env = options.resolvedEnv ?? agyEnvironment(options.root || ZYLOS_DIR, options.env); }
  catch { return { status: 'uncertain', reason: 'environment_unreadable' }; }
  const key = env.GEMINI_API_KEY;
  if (!key) return checkSubscription(options.command ?? findExecutable(options.env), env, options.execFile ?? execFile);
  try {
    // Keep the credential out of URLs, subprocess argv and returned errors.
    const status = await requestAgyModels({ env, key, execute: options.execFile || execFile });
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
    execute(command, ['models'], {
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
  return agyEnvironment(ZYLOS_DIR).GEMINI_API_KEY ? [envFile] : [envFile, ...agyCredentialPaths(os.homedir())];
}

function saveCredential(kind, value, warnings) {
  if (kind !== 'apiKey' || !saveAgyApiKey(value)) return false;
  warnUnrestrictedCredentialFiles([path.join(ZYLOS_DIR, '.env')], warnings);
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

const riskPrompt = "Warning: Google's terms for personal plans do not allow using Antigravity through third-party agents such as Zylos, and Google may suspend or terminate the account. Google accounts from mainland China, Hong Kong and Macau cannot use it. A Gemini API key is the supported option. Continue with subscription login? [y/N] ";
const terminalLogin = 'Run zylos auth agy in an interactive terminal to use Google subscription login.';
const remedy = 'set a Gemini API key with zylos runtime agy --save-apikey <key> or run zylos auth agy in an interactive terminal';

async function nativeLogin({ command, interactive, spawn = runNativeAuth, confirm = prompt,
  env = agyEnvironment(ZYLOS_DIR), check = checkAuth, report = console.error }) {
  if (env.GEMINI_API_KEY) {
    report('GEMINI_API_KEY takes priority. Remove it from the instance environment to use Google subscription login.');
    return { checked: await check({ resolvedEnv: env, command }) };
  }
  if (!interactive) return { code: 'AUTH_FAILED', message: terminalLogin };
  if ((await confirm(riskPrompt, process.stderr)).toLowerCase() !== 'y') {
    return { code: 'AUTH_CANCELLED', message: 'Subscription login cancelled.' };
  }
  clearAgyProvider(env.HOME);
  report('After signing in, type /exit to return to Zylos.');
  const result = await spawn(command, [], { env, cwd: env.HOME });
  if (result.error) return { code: 'AUTH_FAILED', message: 'Could not start Antigravity for login.' };
  // The native process may exit by Ctrl+C even after saving the credentials.
  const checked = await check({ resolvedEnv: env, command });
  if (checked.status === 'success') return { checked };
  if (result.signal || result.status === 130) return { code: 'AUTH_CANCELLED', message: 'Subscription login cancelled.' };
  return { checked };
}

async function authenticate({ command, interactive, choose = promptChoice, secret = promptSecret,
  confirm, check = checkAuth, spawn, report }) {
  const env = agyEnvironment(ZYLOS_DIR);
  const checked = await check({ resolvedEnv: env, command });
  if (checked.status === 'success') return { authenticated: true };
  if (!interactive) {
    return {
      code: checked.status === 'uncertain' ? 'AUTH_NOT_CONFIRMED' : 'AUTH_FAILED',
      message: env.GEMINI_API_KEY ? `Antigravity API key not confirmed; ${remedy}.` : terminalLogin,
    };
  }
  const choice = await choose('How would you like to authenticate Antigravity?',
    ['Gemini API key', 'Google subscription login']);
  if (choice === 2) {
    const result = await nativeLogin({ command, interactive, spawn, confirm, env, check, report });
    if (result.code) return result;
    if (result.checked.status === 'success') return { authenticated: true };
    return {
      code: result.checked.status === 'failure' ? 'AUTH_FAILED' : 'AUTH_NOT_CONFIRMED',
      message: `Antigravity authentication was not confirmed; ${remedy}.`,
    };
  }

  const key = await secret('Gemini API key: ');
  if (!key) return { code: 'AUTH_CANCELLED', message: 'API key authentication cancelled.' };
  if (credentialEnvValue(key) === null) return { code: 'AUTH_FAILED', message: 'Invalid Gemini API key format.' };
  const verified = await check({ resolvedEnv: { ...env, GEMINI_API_KEY: key } });
  if (verified.status === 'success') return { authenticated: true, apiKey: key };
  return {
    code: verified.status === 'failure' ? 'AUTH_FAILED' : 'AUTH_NOT_CONFIRMED',
    message: `Antigravity API key was not confirmed; ${remedy}.`,
  };
}

async function initAuthenticate(_opts, { skipConfirm, choose, secret, reportError, deps = {} }) {
  const command = (deps.findExecutable ?? findExecutable)();
  const result = command === null
    ? { message: 'Install the Antigravity CLI before authenticating.' }
    : await authenticate({ command, interactive: !skipConfirm, choose, secret,
      check: deps.agyAuth, confirm: deps.confirm, spawn: deps.spawn, report: reportError });
  if (!result.authenticated) {
    reportError(result.message);
    return { failed: true, exitCode: 1 };
  }
  return { authenticated: true, exitCode: 0, apiAttempted: Boolean(result.apiKey), pending: { apiKey: result.apiKey } };
}

export const auth = Object.freeze({
  checkAuth,
  cliHelp: Object.freeze([
    '--save-apikey <key>             GEMINI_API_KEY',
    'zylos auth agy                  Google subscription login (interactive terminal)',
  ]),
  initAuthenticate,
  initAuthenticateBeforeSetup: true,
  switchAuthenticate: authenticate,
  initOptionsFromEnv: UNSUPPORTED,
  initApplyBaseUrl: UNSUPPORTED,
  initPersist: ({ apiKey }) => {
    if (!saveAgyApiKey(apiKey)) return false;
    syncAgyConfig();
    return true;
  },
  remedy,
  credentialFiles,
  credentialKinds: Object.freeze({ apiKey: '<key>' }),
  saveCredential,
  saveBaseUrl: UNSUPPORTED,
  baseUrlExample: UNSUPPORTED,
  nativeLogin,
  afterLogin: UNSUPPORTED,
  overrideWarnings: UNSUPPORTED,
});
