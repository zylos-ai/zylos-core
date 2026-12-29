import { UNSUPPORTED } from '../runtime/contract.js';
import { describeSessionModel, getDashboardRuntime } from '../runtime/index.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { configFailure, createConfigHandler } from '../../../../comm-bridge/scripts/c4-config-handler.js';
import { loadCoreModule as defaultLoadCoreModule } from '../core-modules.js';
import { CREDENTIAL_ID } from '../../../public/js/wb/dashboard-routes.js';

const CREDENTIAL_KINDS = new Set(['api-key', 'setup-token', 'auth-token', 'login']);
const RESOLVED_SOURCES = new Set(['group', 'default', 'builtin']);
const RESTART_STATUSES = new Set(['accepted', 'not_restarted', 'unknown']);
const credentialId = value => typeof value === 'string' && CREDENTIAL_ID.test(value) ? value : null;
// The session-config credential branch answers only with these codes and this wording.
const CREDENTIAL_CONFIG_ERRORS = Object.freeze({
  CONFIRMATION_REQUIRED: 'This change restarts the running session group; confirm to continue',
  CREDENTIAL_NOT_FOUND: 'The selected credential no longer exists',
  CREDENTIAL_RUNTIME_MISMATCH: 'The selected credential belongs to a different engine',
  CREDENTIAL_OVERRIDDEN: "The engine's own settings on this machine override the selected credential, so nothing was changed",
  CREDENTIAL_UNAVAILABLE: 'Credential storage could not be read',
  SESSION_STARTING: 'The session group is starting or changed while it was checked; nothing was changed',
  SESSION_GROUP_NOT_FOUND: 'The session group does not exist',
  INVALID_ARGUMENT: 'A runtime and a credential id or null are required',
  INVALID_ARGS: 'Core did not accept the credential request',
  SESSION_GROUP_INVALID: 'Invalid session group',
  UPGRADE_IN_PROGRESS: 'An upgrade is in progress; try again after it finishes',
  CONFIG_UNREADABLE: 'The configuration could not be read',
  RESULT_UNKNOWN: 'The result of the change is unknown',
  CREDENTIAL_ERROR: 'The credential setting could not be read or changed',
});

const SAVED_DURING_UPGRADE = 'The credential was saved, but an upgrade is in progress; restart the session group after it finishes';
const STARTING_REASONS = new Set(['starting', 'scope_changed']);

/**
 * A known code with our wording; anything else is CREDENTIAL_ERROR. Of Core's error only the fields the page acts on
 * pass: which group was starting or changed, and whether the credential was saved before an upgrade blocked the restart.
 */
export function credentialConfigError(code, error = {}) {
  const known = typeof code === 'string' && Object.hasOwn(CREDENTIAL_CONFIG_ERRORS, code) ? code : 'CREDENTIAL_ERROR';
  if (known === 'SESSION_STARTING') {
    return { code: known, message: CREDENTIAL_CONFIG_ERRORS[known],
      reason: STARTING_REASONS.has(error?.reason) ? error.reason : null,
      sessionGroup: typeof error?.sessionGroup === 'string' && error.sessionGroup.length <= 512 ? error.sessionGroup : null,
      ...(error?.stateUnverified === true && { stateUnverified: true }) };
  }
  if (known === 'UPGRADE_IN_PROGRESS' && Array.isArray(error?.persisted) && error.persisted.includes('credential')) {
    return { code: known, message: SAVED_DURING_UPGRADE, persisted: ['credential'] };
  }
  return { code: known, message: CREDENTIAL_CONFIG_ERRORS[known] };
}

/** `config.credential` for the group detail, rebuilt from the named fields; anything else is dropped. */
export function projectCredentialConfig(data, options) {
  const resolved = data?.resolved;
  const running = data?.running;
  return {
    configured: credentialId(data?.configured),
    resolved: credentialId(resolved?.id) && RESOLVED_SOURCES.has(resolved?.source) ? { id: resolved.id, source: resolved.source } : null,
    running: running === null ? null : credentialId(running) ?? 'unknown',
    options: (Array.isArray(options) ? options : []).flatMap(item => credentialId(item?.id) ? [{ id: item.id,
      name: typeof item.name === 'string' && item.name.length <= 64 ? item.name : null,
      kind: CREDENTIAL_KINDS.has(item.kind) ? item.kind : null }] : []),
  };
}

/**
 * The result of a credential change in the shape the other configuration writes answer with, from Core's reply
 * (`configured` is the credential the group now names, null when it follows the default); only the named fields pass.
 */
export function projectCredentialChange(result, sessionGroup) {
  if (result?.ok === true) {
    const data = result.data ?? {};
    const restart = RESTART_STATUSES.has(data.restart?.status) ? { restart: { status: data.restart.status } } : {};
    return { ok: true, data: { sessionGroup, desired: { credential: credentialId(data.configured) }, ...restart } };
  }
  const code = result?.error?.code;
  return { ok: false, ...(code === 'RESULT_UNKNOWN' || result?.unknown === true ? { unknown: true } : {}),
    error: credentialConfigError(result?.unknown === true ? 'RESULT_UNKNOWN' : code, result?.error) };
}

const unknown = message => ({ ok: false, unknown: true, error: { code: 'RESULT_UNKNOWN', message } });
function parse(stdout) {
  try {
    const value = JSON.parse(stdout);
    return typeof value?.ok === 'boolean' ? value : null;
  } catch { return null; }
}

async function describeResult(result) {
  const desired = result?.data?.desired;
  if (!result?.ok || desired?.mode !== 'override') return result;
  const custom = await describeSessionModel(desired.runtime, desired.model);
  return custom ? { ...result, data: { ...result.data, desired: { ...desired, custom } } } : result;
}

/** Configuration writes are submitted once; the caller owns the one readback. */
export function createGroupConfig({ zylosDir, execute = promisify(execFile), env = process.env,
  loadCoreModule = defaultLoadCoreModule, loadCredentials = () => loadCoreModule('credentials/api.js'),
  createHandler = createConfigHandler } = {}) {
  const childEnv = { ...env, ZYLOS_DIR: zylosDir };
  delete childEnv.ZYLOS_SESSION_GROUP;
  async function command(args) {
    try {
      const { stdout } = await execute('zylos', args, { env: childEnv, timeout: 15000, maxBuffer: 1024 * 1024 });
      return parse(stdout) ?? unknown('Core returned no result envelope');
    } catch (error) {
      return parse(error.stdout) ?? unknown(error.message ?? 'Core command failed');
    }
  }
  async function get(key, observeRunning = () => undefined) {
    try {
      const [{ openReadStore }, { readSessionMode }] = await Promise.all([
        loadCoreModule('c4-read-store.js'), loadCoreModule('config.js'),
      ]);
      const { store, close } = await openReadStore(zylosDir);
      try {
        const handle = createHandler({ store, readSessionMode: () => readSessionMode().mode, observeRunning });
        const runtime = await handle('runtime', { action: 'get', sessionGroup: key });
        const resolvedRuntime = runtime.data.resolved?.runtime;
        if (typeof resolvedRuntime !== 'string') {
          return { runtime: unknown('Core returned no resolved runtime'), model: null };
        }
        const model = await handle('model', { action: 'get', sessionGroup: key, runtime: resolvedRuntime })
          .catch(error => configFailure(error));
        return { runtime, model: await describeResult(model), ...await readCredential(handle, key, resolvedRuntime) };
      } finally {
        close();
      }
    } catch (error) {
      return { runtime: configFailure(error), model: null };
    }
  }
  // A failed credential read leaves the engine and model as they are and shows only a known code.
  async function readCredential(handle, key, runtime) {
    try {
      const [result, list] = await Promise.all([
        handle('credential', { action: 'get', sessionGroup: key, runtime }),
        loadCredentials().then(module => module.listCredentials({ runtime })),
      ]);
      if (result?.ok !== true || list?.ok !== true) {
        return { credential: null, credentialError: credentialConfigError(result?.ok !== true ? result?.error?.code : list?.error?.code) };
      }
      return { credential: projectCredentialConfig(result.data, (Array.isArray(list.data) ? list.data : []).filter(item => item?.runtime === runtime)) };
    } catch (error) {
      return { credential: null, credentialError: credentialConfigError(error?.code) };
    }
  }
  async function submit(key, change) {
    if (change?.kind === 'credential') {
      if (typeof change.runtime !== 'string' || !change.runtime ||
          (change.credentialId !== null && !credentialId(change.credentialId)) ||
          (Object.hasOwn(change, 'confirmed') && typeof change.confirmed !== 'boolean')) {
        return { ok: false, error: credentialConfigError('INVALID_ARGUMENT') };
      }
      const args = change.credentialId === null
        ? ['group', 'credential', 'reset', '--group', key, '--runtime', change.runtime, '--json']
        : ['group', 'credential', 'set', '--group', key, '--runtime', change.runtime, '--credential', change.credentialId, '--json'];
      if (change.confirmed === true) args.push('--yes');
      return projectCredentialChange(await command(args), key);
    }
    if (change?.kind === 'runtime') {
      const args = change.value === 'inherit'
        ? ['group', 'runtime', 'reset', '--group', key, '--json']
        : ['group', 'runtime', 'set', '--group', key, '--runtime', change.value, '--json'];
      if (typeof change.value !== 'string' || !change.value) {
        return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'A runtime is required' } };
      }
      if (change.confirmed === true) args.push('--yes');
      return command(args);
    }
    if (change?.kind === 'model') {
      let model = change.model;
      if (!change.reset && model && typeof model === 'object') {
        const editor = (await getDashboardRuntime(change.runtime).catch(() => null))?.modelCatalog?.sessionModel;
        if (editor && editor !== UNSUPPORTED) model = editor.encode(model);
      }
      if (typeof change.runtime !== 'string' || !change.runtime || (!change.reset &&
          (typeof model !== 'string' || !model.trim() || typeof change.effort !== 'string' || !change.effort.trim()))) {
        return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'A runtime and a complete model/effort pair are required' } };
      }
      const args = change.reset
        ? ['group', 'model', 'reset', '--group', key, '--runtime', change.runtime, '--json']
        : ['group', 'model', 'set', '--group', key, '--runtime', change.runtime,
          '--model', model, '--effort', change.effort, '--json'];
      if (change.confirmed === true) args.push('--yes');
      return describeResult(await command(args));
    }
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: 'Submit one runtime, model or credential change' } };
  }
  return { get, submit };
}
