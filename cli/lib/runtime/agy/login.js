import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runtimeExecutable } from '../session-command.js';
import { credentialUnavailable } from '../../credentials/store.js';
import { writePrivateFile } from '../../private-file.js';
import { agyCredentialEnvironment } from './credential-environment.js';
import { agyConfigurationPaths, objectFile } from './hooks.js';

export const fileTokenEnv = Object.freeze({ AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' });
const execute = promisify(execFile);

export function ensureLoginLinks(dir, env = process.env) {
  const home = env.HOME || os.homedir();
  const shared = agyConfigurationPaths(home);
  const brain = path.join(home, '.gemini', 'antigravity-cli', 'brain');
  try {
    if (!fs.lstatSync(dir).isDirectory()) throw new Error();
    fs.mkdirSync(brain, { recursive: true, mode: 0o700 });
    for (const [relative, target, type] of [
      ['config/hooks.json', shared.hooks, 'file'],
      ['config/mcp_config.json', shared.mcp, 'file'],
      ['antigravity-cli/settings.json', shared.settings, 'file'],
      ['antigravity-cli/brain', brain, 'dir'],
    ]) {
      const link = path.join(dir, relative);
      const parent = path.dirname(link);
      try { fs.mkdirSync(parent, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      if (!fs.lstatSync(parent).isDirectory()) throw new Error();
      try { fs.symlinkSync(target, link, type); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (fs.readlinkSync(link) === target) continue;
        fs.unlinkSync(link);
        fs.symlinkSync(target, link, type);
      }
    }
    const cache = path.join(dir, 'antigravity-cli', 'cache');
    const onboardingFile = path.join(cache, 'onboarding.json');
    const onboarding = objectFile(onboardingFile);
    if (onboarding.consumerOnboardingComplete !== true || onboarding.onboardingComplete !== true) {
      fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
      onboarding.consumerOnboardingComplete = true;
      onboarding.onboardingComplete = true;
      writePrivateFile(onboardingFile, JSON.stringify(onboarding, null, 2) + '\n');
    }
  } catch (error) {
    throw credentialUnavailable(error.code === 'ENOENT' ? 'missing' : 'corrupt');
  }
}

// Antigravity CLI 1.6.5 stores subscription tokens directly in this directory.
export function readLoginTokens(dir, { open = fs.openSync, read = false } = {}) {
  const source = path.join(dir, 'antigravity-cli');
  let stat;
  try { stat = fs.lstatSync(source); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  if (!stat.isDirectory()) throw new Error('Invalid subscription token directory');
  const tokens = [];
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    if (!/^antigravity-oauth-token(?:-|$)/.test(entry.name) || !entry.isFile()) continue;
    let handle;
    try {
      handle = open(path.join(source, entry.name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (error) {
      if (error.code === 'ELOOP') continue;
      throw error;
    }
    try {
      const file = fs.fstatSync(handle);
      if (!file.isFile()) continue;
      tokens.push({ name: entry.name, size: file.size, ...(read && { bytes: fs.readFileSync(handle) }) });
    } finally {
      fs.closeSync(handle);
    }
  }
  return tokens;
}

function parseLink(stdout) {
  const lines = stdout.split(/\r?\n/);
  const latest = lines.pop();
  const url = lines.map(line => line.trim()).find(line => line.startsWith('https://'));
  const ready = [...lines, latest].some(line => line.trim().startsWith(
    'Paste the authorization code (or full callback URL) and press Enter:',
  ));
  return ready && url ? { url, needsCode: true } : null;
}

export const login = Object.freeze({
  verificationOrigins: Object.freeze(['https://accounts.google.com']),
  ttlMs: 5 * 60_000,
  async start({ dir, env, spawn }) {
    const handle = spawn(runtimeExecutable('agy', env), ['--gemini_dir', dir, 'login', '--no-browser'], {
      env: { ...env, ...fileTokenEnv }, parse: parseLink,
    });
    const link = await handle.link;
    return link && { handle, ...link };
  },
  submit: (handle, code) => handle.submit(code),
  poll: handle => handle.exited ? { done: true, ok: handle.code === 0 } : { done: false },
  cancel: handle => handle.cancel(),
  finalize(_handle, dir) {
    if (!readLoginTokens(dir).some(token => token.size > 0)) throw new Error('Subscription login files missing');
    ensureLoginLinks(dir);
  },
});

export async function accountIdentity(credential, {
  accountContext, env, root, signal, execFile: run = execute,
} = {}) {
  try {
    const childEnv = { ...(accountContext?.env ?? agyCredentialEnvironment({ env, root })), ...fileTokenEnv };
    delete childEnv.GEMINI_API_KEY;
    delete childEnv.GOOGLE_GEMINI_BASE_URL;
    const dir = accountContext?.dir ?? credential.dir;
    const { stdout, stderr } = await run(runtimeExecutable('agy', childEnv), ['--gemini_dir', dir, 'login', '--status'], {
      env: childEnv, encoding: 'utf8', signal, timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
    });
    const match = /^Signed in as ([^\s@]+@[^\s@]+?)\.?(?=\s|$)/m.exec(stdout + '\n' + stderr);
    if (match) return { ok: true, account: match[1] };
  } catch (error) {
    if (error.code === 1 && /^Error: not signed in\b/m.test([error.stdout, error.stderr].join('\n'))) {
      return { ok: false, reason: 'signed_out' };
    }
  }
  return { ok: false, reason: 'unreadable' };
}
