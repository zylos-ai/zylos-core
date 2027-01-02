/**
 * zylos runtime — set the default agent runtime.
 *
 * Usage:
 *   zylos runtime <name>                        Switch to the specified runtime
 *   zylos runtime <name> --yes                  Confirm an immediate restart of affected sessions
 *   zylos runtime upgrade <runtime> [--yes] [--json]  Upgrade the CLI and restart affected sessions
 *   zylos runtime status                        Show the currently configured runtime
 *   zylos runtime <name> --save-apikey <key>    Save API key and switch (all runtimes)
 *   zylos runtime <name> --save-apikey-stdin    Read API key from stdin and switch
 *   zylos runtime <name> --save-base-url <url>  Save base URL and switch
 *   zylos runtime claude --save-setup-token <t> Save Claude setup token and switch
 *   zylos runtime claude --save-setup-token-stdin Read Claude setup token from stdin and switch
 *   zylos runtime <name> --no-validate          Skip switch-time auth probe
 */

import { DEFAULT_RUNTIME } from '../lib/runtime/descriptors.js';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { readZylosConfigOrThrow, readZylosConfigStrict, readSessionMode, updateZylosConfigLocked, ZYLOS_DIR } from '../lib/config.js';
import { getRuntime, runtimeDisplayName, SUPPORTED_RUNTIMES } from '../lib/runtime/index.js';
import { assertNoUpgrade, upgradeErrorDetails, restartRejectedByUpgrade, SAVED_DURING_UPGRADE, UPDATED_DURING_UPGRADE } from '../lib/upgrade-block.js';
import { configRestartMessage, observeRuntimeGroups, requestConfigRestart, restartAfterConfigSave, restartObservedGroups } from '../lib/config-restart.js';
import { instructionPaths, isSplitInstructionsActive, buildInstructionFile, refreshSplitInstructions } from '../lib/runtime/instruction-builder.js';
import { legacyUserInstructionPath } from '../lib/runtime/shared/instruction-paths.js';
import { syncRuntimeHooks } from '../lib/sync-runtime-hooks.js';
import { UNSUPPORTED } from '../lib/runtime/contract.js';
import { isValidBaseUrl } from '../lib/runtime-setup.js';
import { BUILTIN_CREDENTIAL } from '../lib/runtime-credential.js';
import { checkCredentialAuth } from '../lib/credentials/check-auth.js';
import { saveDefaultSecret, observeDefaultCredential } from '../lib/credentials/api.js';
import { resolveCredentialId } from '../lib/credentials/resolve.js';
import { originCredentialRemedy, readCredentialDescription } from '../lib/origin-presence.js';

// ── Helpers ───────────────────────────────────────────────────────────────

const exec = promisify(execFile);
const bold   = (s) => `\x1b[1m${s}\x1b[0m`;
const MAX_STDIN_CREDENTIAL_BYTES = 64 * 1024;

// ── Public API ────────────────────────────────────────────────────────────

/**
 * Entry point for `zylos runtime [subcommand|name]`.
 *
 * @param {string[]} args - CLI args after "runtime"
 */
export async function runtimeCommand(args, { execute = executeRuntimeSwitch, upgrade = executeRuntimeUpgrade } = {}) {
  const sub = args[0];

  if (!sub || sub === 'status') {
    return showStatus();
  }

  if (sub === '--help' || sub === '-h' || sub === 'help') {
    return await showHelp();
  }

  const upgrading = sub === 'upgrade';
  if (upgrading || SUPPORTED_RUNTIMES.includes(sub)) {
    const result = upgrading ? await upgrade(args[1], args.slice(2)) : await execute(sub, args.slice(1));
    if (args.includes('--json')) console.log(JSON.stringify(result));
    else if (!result.ok) {
      for (const warning of result.error.warnings ?? []) console.error(`Warning [${warning.code}]: ${warning.message}`);
      console.error(`Error [${result.error.code}]: ${result.error.message}`);
    }
    else {
      const data = result.data;
      if (upgrading) console.log(`${runtimeDisplayName(args[1])} updated.`);
      else {
        console.log(data.result === 'saved' ? `Baseline saved: ${data.previousBaseline} -> ${data.baseline}` : `Already on ${data.baseline} runtime.`);
        if (data.sessionMode === null) console.log('Sessions started after the first mode switch will use this baseline.');
      }
      for (const group of data.groups) {
        if (!upgrading && data.result === 'saved' && group.restart) console.log(`  ${group.sessionGroup}: ${configRestartMessage(group.restart)}`);
        else console.log(`  ${group.sessionGroup}: ${group.restart?.status ?? group.status}${group.restart?.reason ? ` (${group.restart.reason})` : ''}`);
      }
      if (!data.groupsComplete) console.error('Group observation incomplete:', data.observationErrors.map(error => `${error.source}: ${error.message}`).join('; '));
      for (const warning of data.warnings ?? []) console.error(`Warning [${warning.code}]: ${warning.message}`);
    }
    if (!result.ok) process.exitCode = 1;
    return result;
  }

  if (args.includes('--json')) console.log(JSON.stringify({ ok: false, error: { code: 'RUNTIME_UNSUPPORTED', message: `Unsupported runtime: ${sub}`, persisted: [] } }));
  else { console.error(`Unknown subcommand: ${sub}`); await showHelp(); }
  process.exitCode = 1;
}

// ── Status ────────────────────────────────────────────────────────────────

function showStatus() {
  const cfg = readRuntimeConfig();
  const current = cfg.runtime ?? DEFAULT_RUNTIME;
  const label = runtimeDisplayName(current);
  console.log(`Current runtime: ${bold(label)}`);
}

// ── Credential save helpers ───────────────────────────────────────────────

export async function applyCredentials(rt, creds, warnings = [], options = {}) {
  const kind = creds.setupToken ? 'setup-token' : creds.authToken ? 'auth-token' : creds.apiKey ? 'api-key' : null;
  const secret = creds.setupToken || creds.authToken || creds.apiKey;
  if (!kind || !rt.credentials) return false;
  const result = await saveDefaultSecret({ runtime: rt.id, kind, secret, baseUrl: options.baseUrl ?? null, confirmed: options.confirmed, skipVerification: options.skipVerification }, { ...options, deferRestart: true });
  if (!result.ok) return result;
  if (result.data?.unverified) warnings.push({ code: 'CREDENTIAL_UNVERIFIED', message: 'Credential saved but could not be verified.' });
  if (result.data?.notice) warnings.push({ code: 'CREDENTIAL_RELAY_NOTICE', message: result.data.notice });
  result.data.changed = result.data.changed !== false;
  return result;
}

export function applyBaseUrl(rt, baseUrl, warnings = []) {
  if (rt.auth.saveBaseUrl === UNSUPPORTED) return false;
  return rt.auth.saveBaseUrl(baseUrl, warnings);
}

export function parseRuntimeFlags(flags) {
  const apiKeyIdx = flags.indexOf('--save-apikey');
  const setupTokenIdx = flags.indexOf('--save-setup-token');
  const baseUrlIdx = flags.indexOf('--save-base-url');
  const apiKeyStdin = flags.includes('--save-apikey-stdin');
  const setupTokenStdin = flags.includes('--save-setup-token-stdin');
  return {
    flags,
    apiKey: apiKeyIdx >= 0 ? flags[apiKeyIdx + 1] : null,
    setupToken: setupTokenIdx >= 0 ? flags[setupTokenIdx + 1] : null,
    baseUrl: baseUrlIdx >= 0 ? flags[baseUrlIdx + 1] : null,
    apiKeyStdin,
    setupTokenStdin,
    hasApiKey: apiKeyIdx >= 0 || apiKeyStdin,
    hasSetupToken: setupTokenIdx >= 0 || setupTokenStdin,
    hasBaseUrl: baseUrlIdx >= 0,
    noWait: flags.includes('--no-wait'),
    noValidate: flags.includes('--no-validate'),
    yes: flags.includes('--yes'),
  };
}

export function validateRuntimeFlags(rt, parsed) {
  const valueFlags = new Set(['--save-apikey', '--save-setup-token', '--save-base-url']);
  const switches = new Set(['--json', '--no-wait', '--no-validate', '--yes', '--save-apikey-stdin', '--save-setup-token-stdin']);
  const seen = new Set();
  for (let index = 0; index < (parsed.flags || []).length; index++) {
    const flag = parsed.flags[index];
    if (seen.has(flag) || (!valueFlags.has(flag) && !switches.has(flag))) return { error: `Invalid or duplicate option: ${flag}` };
    seen.add(flag);
    if (valueFlags.has(flag)) index++;
  }
  if (rt.auth.saveBaseUrl === UNSUPPORTED && parsed.hasBaseUrl) return { error: `--save-base-url is not supported for ${rt.id}` };
  const kinds = rt.auth.credentialKinds === UNSUPPORTED ? {} : rt.auth.credentialKinds;
  if (parsed.hasSetupToken && !Object.hasOwn(kinds, 'setupToken')) {
    const flag = parsed.setupTokenStdin ? '--save-setup-token-stdin' : '--save-setup-token';
    return { error: `${flag} requires claude` };
  }
  if (parsed.hasApiKey && parsed.hasSetupToken) return { error: 'Choose either API key or setup token' };
  if (parsed.apiKeyStdin && seen.has('--save-apikey')) return { error: 'Choose either --save-apikey or --save-apikey-stdin' };
  if (parsed.setupTokenStdin && seen.has('--save-setup-token')) return { error: 'Choose either --save-setup-token or --save-setup-token-stdin' };
  if (parsed.hasApiKey && !parsed.apiKeyStdin && (!parsed.apiKey || parsed.apiKey.startsWith('--'))) {
    return {
      error: 'Missing value for --save-apikey.',
      example: `zylos runtime ${rt.id} --save-apikey ${kinds.apiKey}`,
    };
  }
  if (parsed.hasSetupToken && !parsed.setupTokenStdin && (!parsed.setupToken || parsed.setupToken.startsWith('--'))) {
    return {
      error: 'Missing value for --save-setup-token.',
      example: `zylos runtime ${rt.id} --save-setup-token ${kinds.setupToken}`,
    };
  }
  if (parsed.hasBaseUrl && (!parsed.baseUrl || parsed.baseUrl.startsWith('--'))) {
    return {
      error: 'Missing value for --save-base-url.',
      example: `zylos runtime ${rt.id} --save-base-url ${rt.auth.baseUrlExample}`,
    };
  }
  if (parsed.baseUrl && !isValidBaseUrl(parsed.baseUrl)) {
    return {
      error: 'Invalid base URL. Use an HTTP(S) URL without credentials, query, or fragment.',
      example: `zylos runtime ${rt.id} --save-base-url ${rt.auth.baseUrlExample}`,
    };
  }
  return null;
}

async function readRuntimeCredential(stdin, flag) {
  if (stdin.isTTY) throw new Error(`${flag} requires input from a pipe or file`);
  const chunks = [];
  let bytes = 0;
  try {
    for await (const chunk of stdin) {
      bytes += chunk.length;
      if (bytes > MAX_STDIN_CREDENTIAL_BYTES) break;
      chunks.push(chunk);
    }
  } catch {
    throw new Error(`Could not read stdin for ${flag}`);
  }
  if (bytes > MAX_STDIN_CREDENTIAL_BYTES) throw new Error(`${flag} input exceeds 64 KiB`);
  const value = Buffer.concat(chunks, bytes).toString('utf8').trim();
  if (!value) throw new Error(`Missing value on stdin for ${flag}`);
  if (/[\x00-\x1f\x7f]/.test(value)) throw new Error(`${flag} expects a single value without control characters`);
  return value;
}

// ── Switch ────────────────────────────────────────────────────────────────

export async function runtimeHooksReady(target) {
  const instruction = instructionPaths(target, { zylosDir: ZYLOS_DIR }).outputPath;
  const pendingMigration = !isSplitInstructionsActive({ zylosDir: ZYLOS_DIR });
  if (!fs.existsSync(instruction)) return { ready: false, pendingMigration };
  const rt = await getRuntime(target);
  return { ready: await rt.hooks.ready({ zylosDir: ZYLOS_DIR }), pendingMigration };
}

export async function executeRuntimeSwitch(target, flags, { read = readZylosConfigStrict, mode = readSessionMode,
  runtimeFor = getRuntime, prepareCli, credentials = applyCredentials, baseUrl = applyBaseUrl,
  hooksReady = runtimeHooksReady, write = updateZylosConfigLocked, observe = observeRuntimeGroups,
  restart = requestConfigRestart, restartOptions = {}, stdin = process.stdin, guard = assertNoUpgrade,
} = {}) {
  const credentialsSaved = [], warnings = [];
  let credentialObserved = null;
  // A failure after a save keeps the warnings collected so far (for example a
  // settings.json key that overrides the saved credential and fails the probe).
  const fail = (code, message, extra = {}) => ({ ok: false, error: { code, message, persisted: [...credentialsSaved],
    ...(warnings.length ? { warnings: [...warnings] } : {}), ...extra } });
  const confirmRestart = affected => {
    const groups = affected.map(row => row.sessionGroup);
    const message = groups.length ? `This change may interrupt ${groups.join(', ')}.` : 'Could not verify which sessions are running.';
    return fail('CONFIRMATION_REQUIRED', `${message} Rerun zylos runtime ${target} with --yes to confirm.`, { groups });
  };
  try { guard(); } catch (error) { return fail(error.code, error.message, upgradeErrorDetails(error)); }
  const parsed = parseRuntimeFlags(flags);
  if (!SUPPORTED_RUNTIMES.includes(target)) return fail('RUNTIME_UNSUPPORTED', 'Unsupported runtime');
  let selected;
  try { selected = await runtimeFor(target); } catch (error) { return fail('RUNTIME_UNSUPPORTED', error.message); }
  const invalid = validateRuntimeFlags(selected, parsed);
  if (invalid) return fail('INVALID_ARGUMENT', invalid.error);
  try {
    if (parsed.apiKeyStdin) parsed.apiKey = await readRuntimeCredential(stdin, '--save-apikey-stdin');
    if (parsed.setupTokenStdin) parsed.setupToken = await readRuntimeCredential(stdin, '--save-setup-token-stdin');
  } catch (error) { return fail('INVALID_ARGUMENT', error.message); }
  const readConfig = () => {
    const result = read();
    if (result.state === 'error') throw new Error(result.error?.message || 'Cannot read configuration');
    return result.state === 'ok' ? result.config : {};
  };
  let config;
  try { config = readConfig(); }
  catch (error) { return fail('CONFIG_UNREADABLE', error.message); }
  let previousBaseline = config.runtime ?? DEFAULT_RUNTIME;
  let baseline = previousBaseline, changed = false;
  let before, observedMode;
  const observeFor = async (runtime, sessionMode, afterSave = false) => {
    if (sessionMode === null) return { groups: [], groupsComplete: true, observationErrors: [] };
    try { return await observe(runtime, sessionMode, { afterSave }); }
    catch (error) { return { groups: [], groupsComplete: false, observationErrors: [{ source: 'session', sessionGroup: null, code: 'READ_FAILED', message: error.message }] }; }
  };
  const fullPath = previousBaseline !== target || parsed.hasApiKey || parsed.hasSetupToken || parsed.hasBaseUrl;
  if (fullPath) {
    if (selected.identity.findExecutable() === null) {
      try { guard(); } catch (error) { return fail(error.code, error.message, upgradeErrorDetails(error)); }
      try {
        const { installCliOnUse } = await import('./init.js');
        const installation = await installCliOnUse(selected, { prepare: prepareCli });
        if (!installation.attempted) return fail('RUNTIME_NOT_INSTALLED', `${target} CLI missing; run zylos init`);
        if (!installation.ok) return fail('RUNTIME_NOT_INSTALLED', installation.message);
        for (const { message } of installation.notices) {
          warnings.push({ code: 'RUNTIME_CLI_INSTALL_NOTICE', message });
        }
      } catch (error) {
        return fail('RUNTIME_NOT_INSTALLED', error.message);
      }
    }
    try { guard(); } catch (error) { return fail(error.code, error.message, upgradeErrorDetails(error)); }
    if (parsed.hasApiKey || parsed.hasSetupToken) {
      const pending = credentials === applyCredentials
        ? await observeDefaultCredential(target, { root: ZYLOS_DIR, observe, id: null })
        : await observeFor(target, config.session_mode ?? null);
      const affected = pending.groups.filter(row => row.inherits !== false && ['restart_needed', 'unknown', 'starting'].includes(row.status));
      credentialObserved = pending;
      if (!parsed.yes && (affected.length || !pending.groupsComplete)) return confirmRestart(affected);
    }
    try {
      for (const [key, value, save] of [
        ['apiKey', parsed.apiKey, () => credentials(selected, { apiKey: parsed.apiKey }, warnings, { confirmed: parsed.yes, skipVerification: parsed.noValidate, baseUrl: parsed.baseUrl, root: ZYLOS_DIR, observe, restart })],
        ['setupToken', parsed.setupToken, () => credentials(selected, { setupToken: parsed.setupToken }, warnings, { confirmed: parsed.yes, skipVerification: parsed.noValidate, baseUrl: parsed.baseUrl, root: ZYLOS_DIR, observe, restart })],
        ['baseUrl', parsed.baseUrl && !parsed.hasApiKey && !parsed.hasSetupToken, () => baseUrl(selected, parsed.baseUrl, warnings)],
      ]) {
        if (value) {
          const result = await save();
          if (!result || result.ok === false) {
            if (result?.error) return fail(result.error.code, `${result.error.message}${result.error.baseHost ? ` (address: ${result.error.baseHost})` : ''}`, {
              ...result.error, ...(result.error.groups ? { groups: result.error.groups } : {}),
            });
            return fail('CREDENTIAL_SAVE_FAILED', `Could not save ${key}`);
          }
          if (key === 'apiKey' || key === 'setupToken' ? result.data?.changed !== false : true) credentialsSaved.push(key);
        }
      }
      if (parsed.hasBaseUrl && !credentialsSaved.length
        && resolveCredentialId({ defaults: config.default_credentials, runtime: target }).id !== BUILTIN_CREDENTIAL) {
        warnings.push({ code: 'BASE_URL_BUILTIN_ONLY', message: 'Base URL changed for the built-in login; the selected saved credential keeps its own address.' });
      }
    } catch (error) {
      const message = parsed.apiKeyStdin || parsed.setupTokenStdin ? 'Could not save runtime credentials' : error.message;
      return fail('CREDENTIAL_SAVE_FAILED', message);
    }
    const name = runtimeDisplayName(target);
    const { outputPath: file } = instructionPaths(target, { zylosDir: ZYLOS_DIR });
    try {
      // Old split layouts need both generated files and the startup hook refreshed.
      if (fs.existsSync(legacyUserInstructionPath(ZYLOS_DIR))) {
        refreshSplitInstructions({ zylosDir: ZYLOS_DIR });
        await syncRuntimeHooks({ zylosDir: ZYLOS_DIR });
      }
      buildInstructionFile(target, { zylosDir: ZYLOS_DIR });
    }
    catch (error) { return fail('INSTRUCTIONS_UNAVAILABLE', `Could not rebuild ${file}: ${error.message}`); }
    if (!fs.existsSync(file)) {
      return fail('INSTRUCTIONS_UNAVAILABLE', 'Instruction file unavailable; run zylos migrate-instructions');
    }

    let ready;
    try {
      if (selected.hooks.syncPolicy === 'opted-in') {
        await selected.hooks.sync({ zylosDir: ZYLOS_DIR });
      }
      ready = await hooksReady(target);
    } catch (error) {
      return fail('RUNTIME_SETUP_INCOMPLETE', `Could not check Zylos setup for ${name}: ${error.message}`);
    }
    if (!ready.ready) {
      return fail('RUNTIME_SETUP_INCOMPLETE', `Zylos setup for ${name} is missing or out of date; run zylos init`);
    }
    if (ready.pendingMigration) warnings.push({ code: 'INSTRUCTION_PENDING_MIGRATION', message: 'Instruction migration pending; run zylos migrate-instructions' });
    const unverifiedSaved = warnings.some(item => item.code === 'CREDENTIAL_UNVERIFIED');
    if (unverifiedSaved && previousBaseline !== target && !parsed.noValidate) {
      return fail('AUTH_NOT_CONFIRMED', 'Credential was saved but could not be verified. Re-run with --no-validate to continue.', { authStatus: 'uncertain' });
    }
    if (parsed.noValidate) warnings.push({ code: 'AUTH_CHECK_SKIPPED', message: 'Authentication check skipped (--no-validate)' });
    else if (!credentialsSaved.some(key => key === 'apiKey' || key === 'setupToken')) {
      const id = credentialsSaved.length ? BUILTIN_CREDENTIAL : resolveCredentialId({ defaults: config.default_credentials, runtime: target }).id;
      let auth;
      try { auth = await checkCredentialAuth(selected, target, id); } catch { auth = { status: 'uncertain' }; }
      if (auth.status !== 'success') {
        const rejected = auth.status === 'failure';
        if (rejected && id !== BUILTIN_CREDENTIAL) {
          const credential = readCredentialDescription(ZYLOS_DIR, id);
          return fail('AUTH_FAILED', `${target} / ${credential.name} credentials rejected; ${originCredentialRemedy(target, credential)}`, { authStatus: 'failure' });
        }
        const message = rejected
          ? `${target} credentials rejected or not logged in; ${selected.auth.remedy}`
          : `${target} authentication could not be confirmed; check network/proxy connectivity, then retry zylos runtime ${target}`;
        return fail(rejected ? 'AUTH_FAILED' : 'AUTH_NOT_CONFIRMED', message, { authStatus: rejected ? 'failure' : 'uncertain' });
      }
    }
    // A credential save can outlive another command's engine switch.
    // Recheck the baseline before deciding whether this is still credential-only.
    if (previousBaseline === target) {
      try { config = readConfig(); }
      catch (error) { return fail('CONFIG_UNREADABLE', error.message); }
      previousBaseline = baseline = config.runtime ?? DEFAULT_RUNTIME;
    }
    if (previousBaseline !== target) {
      observedMode = config.session_mode ?? null;
      if (observedMode !== null) {
        before = await observeFor(target, observedMode);
        const affected = before.groups.filter(row => row.inherits !== false && ['restart_needed', 'unknown'].includes(row.status));
        if (!parsed.yes && (affected.length || !before.groupsComplete)) return confirmRestart(affected);
      }
      try { guard(); } catch (error) { return fail(error.code, error.message, upgradeErrorDetails(error)); }
      try {
        const saved = write({ set: { runtime: target } });
        previousBaseline = saved.previous.runtime ?? DEFAULT_RUNTIME; baseline = saved.config.runtime ?? DEFAULT_RUNTIME;
        config = saved.config; changed = saved.changed;
      } catch (error) {
        return fail(error.code || 'CONFIG_WRITE_FAILED', error.message, { ...(error.phase ? { phase: error.phase } : {}),
          ...(error.phase === 'after_rename' ? { persisted: null, persistedBeforeConfig: [...credentialsSaved] } : {}) });
      }
    }
  }
  let sessionMode;
  try { sessionMode = fullPath ? config.session_mode ?? null : mode().mode;
    if (![null, 'single', 'multi'].includes(sessionMode)) sessionMode = 'unreadable'; }
  catch { sessionMode = 'unreadable'; }
  const observedAt = (restartOptions.now ?? Date.now)();
  const switched = changed && previousBaseline !== baseline;
  const observed = await observeFor(baseline, sessionMode, switched);
  if (credentialsSaved.length && !switched && credentialObserved) {
    await restartObservedGroups(credentialObserved, { restart });
    if (restartRejectedByUpgrade(credentialObserved)) {
      return fail('UPGRADE_IN_PROGRESS', SAVED_DURING_UPGRADE, { persisted: [...credentialsSaved] });
    }
  }
  if (switched && before) {
    await restartAfterConfigSave(observed, sessionMode, {
      ...restartOptions, restart, observedAt, noWait: parsed.noWait, mode, modeChanged: sessionMode !== observedMode,
    });
    if (restartRejectedByUpgrade(observed)) {
      return fail('UPGRADE_IN_PROGRESS', SAVED_DURING_UPGRADE, { persisted: [...credentialsSaved, 'runtime'] });
    }
  } else if (!changed && baseline === target) {
    // A ready legacy session can have a known live runtime without launch config.
    const candidates = observed.groups.filter(group =>
      group.inherits === true && ['restart_needed', 'unknown'].includes(group.status) &&
      group.runId && SUPPORTED_RUNTIMES.includes(group.liveRuntime) && group.liveRuntime !== baseline);
    if (candidates.length) {
      if (!parsed.yes) return confirmRestart(candidates);
      try { guard(); } catch (error) { return fail(error.code, error.message, upgradeErrorDetails(error)); }
      // The helper writes restart outcomes to the same rows returned in observed.groups.
      const repair = { groups: candidates };
      await restartObservedGroups(repair, { restart });
      if (restartRejectedByUpgrade(repair)) {
        return fail('UPGRADE_IN_PROGRESS', 'Core upgrade is in progress. Some sessions may not have restarted. Retry after the upgrade finishes.');
      }
    }
  }
  return { ok: true, data: { result: changed ? 'saved' : 'unchanged', previousBaseline, baseline,
    credentialsSaved, sessionMode, ...observed, warnings } };
}

export async function executeRuntimeUpgrade(target, flags, { runtimeFor = getRuntime, mode = readSessionMode,
  observe = observeRuntimeGroups, restart = requestConfigRestart, runFile = exec, guard = assertNoUpgrade,
} = {}) {
  const fail = (code, message, extra = {}) => ({ ok: false, error: { code, message, ...extra } });
  try { guard(); } catch (error) { return fail(error.code, error.message, { persisted: [], ...upgradeErrorDetails(error) }); }
  if (!target || target.startsWith('-')) return fail('INVALID_ARGUMENT', 'Usage: zylos runtime upgrade <runtime> [--yes] [--json]');
  const invalid = flags.find((flag, index) => !['--yes', '--json'].includes(flag) || flags.indexOf(flag) !== index);
  if (invalid !== undefined) return fail('INVALID_ARGUMENT', `Invalid or duplicate option: ${invalid}`);
  if (!SUPPORTED_RUNTIMES.includes(target)) return fail('RUNTIME_UNSUPPORTED', `Unsupported runtime: ${target}`);
  let selected;
  try { selected = await runtimeFor(target); } catch (error) { return fail('RUNTIME_UNSUPPORTED', error.message); }
  if (selected.install.upgradeCli === UNSUPPORTED) {
    return fail('RUNTIME_UNSUPPORTED', `CLI upgrade is not supported for runtime: ${target}`);
  }
  const observeGroups = async () => {
    try {
      const { mode: sessionMode } = mode();
      if (!['single', 'multi'].includes(sessionMode)) throw new Error('Cannot verify groups before session mode is configured');
      return await observe(target, sessionMode, { upgrade: true });
    } catch (error) {
      return { groups: [], groupsComplete: false, observationErrors: [
        { source: 'session', sessionGroup: null, code: 'READ_FAILED', message: error.message },
      ] };
    }
  };
  const before = await observeGroups();
  const confirmed = flags.includes('--yes');
  if (!confirmed && (before.groups.length || !before.groupsComplete)) {
    const groups = before.groups.map(group => group.sessionGroup);
    const impact = groups.length ? `This upgrade may interrupt ${groups.join(', ')}.` : 'Could not verify which sessions are running.';
    return fail('CONFIRMATION_REQUIRED', `${impact} Rerun zylos runtime upgrade ${target} with --yes to confirm.`, { groups });
  }

  try { guard(); } catch (error) { return fail(error.code, error.message, { persisted: [], ...upgradeErrorDetails(error) }); }
  let update, timedOut = false;
  try {
    update = await selected.install.upgradeCli({ root: ZYLOS_DIR, execFile: async (...args) => {
      try { return await runFile(...args); }
      catch (error) {
        // Some adapters report a timed-out subprocess as a failed upgrade.
        timedOut = error.killed === true || error.code === 'ETIMEDOUT';
        throw error;
      }
    } });
  } catch (error) {
    update = { outcome: 'failed', error: error.message };
  }
  if (update.outcome !== 'updated') {
    if (timedOut || update.outcome === 'timeout') {
      return fail('RUNTIME_UPGRADE_TIMEOUT', `${runtimeDisplayName(target)} upgrade timed out. Check the installed version before retrying.`);
    }
    return fail('RUNTIME_UPGRADE_FAILED', update.error || `${runtimeDisplayName(target)} upgrade failed.`);
  }

  // Reobserve after the upgrade and use only these run IDs for a confirmed restart.
  const observed = confirmed ? await observeGroups() : before;
  if (confirmed) await restartObservedGroups(observed, { restart });
  if (restartRejectedByUpgrade(observed)) return fail('UPGRADE_IN_PROGRESS', UPDATED_DURING_UPGRADE, { persisted: ['binary'] });
  return { ok: true, data: { result: 'updated', ...observed } };
}

function readRuntimeConfig() {
  return readZylosConfigOrThrow();
}

// ── Help ──────────────────────────────────────────────────────────────────

export async function showHelp() {
  const authenticationOptions = [];
  const remedies = [];
  for (const id of SUPPORTED_RUNTIMES) {
    const { auth } = await getRuntime(id);
    const [first, ...rest] = auth.cliHelp;
    if (first !== undefined) {
      authenticationOptions.push(`  ${(id + ':').padEnd(9)}${first}`);
      authenticationOptions.push(...rest.map(line => `           ${line}`));
    }
    remedies.push(`       ${id}: ${auth.remedy}`);
  }
  console.log(`
zylos runtime — set the default agent runtime

Usage:
  zylos runtime <name>                        Switch to the specified runtime
  zylos runtime <name> --yes                  Confirm an immediate restart of affected sessions
  zylos runtime upgrade <runtime> [--yes] [--json]  Upgrade the CLI and restart affected sessions
  zylos runtime status                        Show currently configured runtime
  zylos runtime <name> --save-apikey <key>    Save API key and switch
  zylos runtime <name> --save-apikey-stdin    Read API key from stdin and switch
  zylos runtime <name> --save-base-url <url>  Save base URL and switch
  zylos runtime claude --save-setup-token <t> Save Claude setup token and switch
  zylos runtime claude --save-setup-token-stdin Read Claude setup token from stdin and switch
  zylos runtime <name> --no-validate          Skip switch-time auth probe

Supported runtimes:
  claude    Claude Code (Anthropic) — default
  codex     Codex CLI (OpenAI)
  agy       Antigravity CLI (Google, Gemini API key only)

Authentication options (if not already authenticated):
${authenticationOptions.join('\n')}

Credential input from stdin:
  Supply one value by pipe or file, up to 64 KiB including surrounding whitespace.

Restart checks:
  By default, the CLI waits for starting sessions to become ready before requesting a restart.
  --no-wait returns pending restart checks to programmatic callers such as Dashboard.

Validation:
  --no-validate skips only the switch-time auth probe. Use it for prepared,
  mocked, or gateway contexts where the target runtime cannot be probed yet.

Exit codes:
  0  Success
  1  Failed; AUTH_FAILED requires new credentials or login:
${remedies.join('\n')}
     AUTH_NOT_CONFIRMED requires checking network/proxy before retrying

Examples:
  zylos runtime status
  zylos runtime codex
  zylos runtime claude --save-apikey sk-ant-api-xxx
  zylos runtime claude --save-base-url https://claude-proxy.example.com
  zylos runtime claude --save-setup-token sk-ant-oat-xxx
  zylos runtime codex --save-apikey sk-proj-xxx
  zylos runtime codex --save-base-url https://proxy.example.com/v1
  zylos runtime codex --no-validate
`);
}
