import { readConfigStrict } from '../config-store.js';
import { resolveCredentialId } from '../credentials/resolve.js';
import { credentialUnavailable, loadCredential } from '../credentials/store.js';
import { effectiveEffort, effortsFor, modelEntry, modelSelectionError } from '../model-catalog.js';
import { UNSUPPORTED } from './contract.js';
import { removeOwnedTree } from '../../../skills/comm-bridge/scripts/remove-owned-tree.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { parse as parseDotenv } from 'dotenv';
import { buildCleanEnv, buildCompatEnv, loadRuntimeEnvManifest } from './tmux-env.js';
import { adapterError } from './tmux-protocol.js';
export { adapterError } from './tmux-protocol.js';
export const shellQuote = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
export function runtimeExecutable(runtime, env = process.env) {
  const name = env[`${runtime.toUpperCase()}_BIN`] || runtime;
  const candidates = path.isAbsolute(name) ? [name] : (env.PATH || '').split(path.delimiter).map(p => path.resolve(p, name));
  for (const file of candidates) {
    try { fs.accessSync(file, fs.constants.X_OK); if (fs.statSync(file).isFile()) return file; } catch {}
  }
  throw adapterError('RUNTIME_NOT_INSTALLED');
}
function validateConfigShape(runtime, config, help) {
  if (!config || config.runtime !== runtime.id || !['default','override'].includes(config.mode)) throw adapterError('MODEL_CONFIG_REJECTED');
  const keys = config.mode === 'default' ? ['runtime','mode'] : ['runtime','mode','model','effort'];
  if (Object.keys(config).some(k => !keys.includes(k))) throw adapterError('MODEL_CONFIG_REJECTED');
  if (config.mode === 'override') {
    const { efforts, overrideHelpFlags } = runtime.launch;
    if (efforts === UNSUPPORTED) throw adapterError('MODEL_CONFIG_REJECTED');
    if (![config.model, config.effort].every(v => typeof v === 'string' && v.trim() && !v.includes('\0'))) throw adapterError('MODEL_CONFIG_REJECTED');
    if (overrideHelpFlags.some(flag => {
      const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return !new RegExp(`(?:^|\\s)${escaped}(?:\\s|[,=])`, 'm').test(help);
    })) throw adapterError('MODEL_CONFIG_REJECTED');
  }
}

export function validateLaunchConfig(runtime, config, help = '', {
  currentModel, installedVersion, catalog,
} = {}) {
  validateConfigShape(runtime, config, help);
  if (config.mode === 'override') {
    const entry = modelEntry(runtime.id, config.model, catalog);
    const error = modelSelectionError(entry, installedVersion, currentModel);
    if (error) throw adapterError('MODEL_CONFIG_REJECTED', error);
    const allowed = effortsFor(runtime.id, config.model, runtime.launch.efforts, catalog);
    if (!allowed.includes(config.effort)) throw adapterError('MODEL_CONFIG_REJECTED');
  }
  return true;
}

export function effectiveLaunchConfig(runtime, config, help, catalog) {
  validateConfigShape(runtime, config, help);
  if (config.mode === 'default') return config;
  const effort = effectiveEffort(runtime.id, config.model, config.effort,
    runtime.dream.defaultEffort, runtime.launch.efforts, catalog);
  return { ...config, effort };
}

/**
 * Read <root>/.env with the shared dotenv grammar, including exports, comments
 * and colon assignments. Later assignments win. Empty when absent.
 */
export function readLaunchDotenv(root) {
  let dotenvVars = {};
  try {
    dotenvVars = parseDotenv(fs.readFileSync(path.join(root, '.env'), 'utf8'));
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return dotenvVars;
}
export function launchEnvironment(root, processEnv = process.env, { runtimeEnv, baseOnly = false, credential, adapter } = {}) {
  const dotenvVars = readLaunchDotenv(root);
  const {env} = baseOnly
    ? buildCleanEnv({processEnv, dotenvVars: {}, uid:process.getuid?.()})
    : dotenvVars.ZYLOS_CLEAN_ENV === 'false'
    ? buildCompatEnv({processEnv, dotenvVars})
    : buildCleanEnv({processEnv, dotenvVars, manifest:loadRuntimeEnvManifest(root), uid:process.getuid?.()});
  if (runtimeEnv) {
    Object.assign(env, runtimeEnv.fixed);
    for (const key of runtimeEnv.fromDotenv) {
      if (dotenvVars[key]) env[key] = dotenvVars[key];
    }
    for (const key of runtimeEnv.fromDotenvOrProcess) {
      const value = Object.hasOwn(dotenvVars, key) ? dotenvVars[key] : processEnv[key];
      if (value) env[key] = value;
      else delete env[key];
    }
  }
  if (credential && !credential.builtin) {
    for (const key of adapter.credentials.envKeys) delete env[key];
    Object.assign(env, adapter.credentials.launch(credential, { root, env }).env);
  }
  for (const key of ['ZYLOS_RUN_ID','ZYLOS_SESSION_GROUP','ZYLOS_MODEL_CONFIG','CLAUDECODE','CLAUDE_CODE_ENTRYPOINT']) delete env[key];
  const binDir = path.resolve(root, 'bin');
  const pathEntries = env.PATH?.split(path.delimiter) ?? [];
  env.PATH = [binDir, ...pathEntries.filter(entry => entry !== binDir)].join(path.delimiter);
  env.ZYLOS_DIR = root;
  return env;
}
/** Shell exec works on the minimum Node release too: no resident Node parent. */
export function backgroundCredential(root, runtime) {
  const config = readConfigStrict(path.join(root, '.zylos', 'config.json'));
  if (config.state === 'error') throw credentialUnavailable('configuration unreadable');
  const { id } = resolveCredentialId({ defaults: config.config?.default_credentials, runtime: runtime.id });
  return loadCredential(runtime.id, id, { root, adapter: runtime.credentials });
}

export function applyBackgroundCredential(prepared, credential, runtime, root) {
  if (!credential || credential.builtin) return prepared;
  const env = { ...prepared.env };
  for (const key of runtime.credentials.envKeys) delete env[key];
  const background = typeof runtime.credentials.background === 'function'
    ? runtime.credentials.background : runtime.credentials.launch;
  const credentials = background(credential, { root, env });
  return { ...prepared, env: { ...env, ...credentials.env }, args: [...credentials.args, ...prepared.args] };
}

export function writeSessionLaunchScript({command,args,env,root,multi}) {
  const temporaryRoot = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(temporaryRoot, 'zylos-session-'));
  fs.chmodSync(dir,0o700);
  const file = path.join(dir,'launch.sh');
  const bindings = Object.entries(env).map(([k,v]) => shellQuote(`${k}=${v}`));
  bindings.push('"ZYLOS_RUN_ID=$ZYLOS_RUN_ID"','"ZYLOS_MODEL_CONFIG=$ZYLOS_MODEL_CONFIG"');
  // Group binding also applies to native single's Origin (the caller supplies it).
  if (multi) bindings.push('"ZYLOS_SESSION_GROUP=$ZYLOS_SESSION_GROUP"');
  const script = `#!/bin/sh\nset -eu\ncd ${shellQuote(root)}\nrm -- ${shellQuote(file)}\nrmdir -- ${shellQuote(dir)}\nexec env -i ${bindings.join(' ')} ${[command,...args].map(shellQuote).join(' ')}\n`;
  fs.writeFileSync(file,script,{mode:0o600});
  return {file, cleanup() {
    // launch.sh removes only itself and its directory. Retry once if its unlink
    // wins the race, so the remaining empty directory is still removed. A
    // second ENOENT means the shell also finished removing that directory.
    try { removeOwnedTree(temporaryRoot, dir); return; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    try { removeOwnedTree(temporaryRoot, dir); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }};
}
export function runtimeHelp(command, env = process.env) {
  try {
    const { stdout, stderr, status, error } = spawnSync(command, ['--help'], {
      env, encoding: 'utf8', timeout: 10000, killSignal: 'SIGKILL', stdio: 'pipe',
    });
    if (error) throw error;
    if (status !== 0) throw new Error('Runtime capability query exited unsuccessfully');
    return [stdout, stderr].filter(Boolean).join('\n');
  } catch (error) {
    throw adapterError('LAUNCH_FAILED', 'Runtime capability query failed', error.code === 'ETIMEDOUT' ? 'timeout' : 'error');
  }
}
export async function runtimeHelpAsync(command, env = process.env, { timeoutMs = 10000 } = {}) {
  try {
    const { stdout, stderr } = await promisify(execFile)(command, ['--help'], {
      env, encoding:'utf8', timeout:timeoutMs, killSignal:'SIGKILL',
    });
    return [stdout, stderr].filter(Boolean).join('\n');
  } catch (error) {
    throw adapterError('LAUNCH_FAILED', 'Runtime capability query failed', error.killed ? 'timeout' : 'error');
  }
}
