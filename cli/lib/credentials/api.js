import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { notifyAuthCompleted } from '../am-sock-client.js';
import { ZYLOS_DIR, updateZylosConfigLocked } from '../config.js';
import { observeRuntimeGroups, requestConfigRestart, restartObservedGroups } from '../config-restart.js';
import { readConfigStrict } from '../config-store.js';
import { writePrivateFile } from '../private-file.js';
import { DEFAULT_RUNTIME, SUPPORTED_RUNTIMES, getRuntime } from '../runtime/index.js';
import { healthFileName, healthTarget, quotaStateFiles } from '../runtime-credential.js';
import { createSessionReader } from '../session-state-reader-async.js';
import { UNSUPPORTED } from '../runtime/contract.js';
import { launchEnvironment } from '../runtime/session-command.js';
import { readRuntimeHealth } from '../session-state-reader.js';
import { assertCredentialNotOverridden } from './override.js';
import { resolveCredentialId } from './resolve.js';
import {
  cleanupStaleCredentials, commitReplace, credentialDirectory, credentialStoreRoot, isCredentialAddress, loadCredential, newCredentialId, readCredentialMeta, removeStoreEntry, withCredentialLock,
} from './store.js';

export { startLogin, submitLoginCode, loginStatus, cancelLogin } from './login.js';

const VERIFY_REASONS = new Set(['unauthorized', 'forbidden', 'rate_limited', 'server_error', 'network', 'timeout', 'bad_response', 'unavailable']);
const NETWORK_ERRORS = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT']);

function fail(code, message, fields = {}) {
  return { ok: false, error: { code, message, ...fields } };
}

function invalid(message) {
  return fail('INVALID_ARGUMENT', message);
}

function success(data) {
  return { ok: true, data };
}

function readCredentialConfig(root) {
  const config = readConfigStrict(path.join(root, '.zylos', 'config.json'));
  if (config.state === 'error') throw new Error('Cannot read instance configuration');
  return config.config ?? {};
}

function configuredDefaults(root) {
  return readCredentialConfig(root).default_credentials ?? {};
}

export function savedMetadata(root) {
  let entries;
  try {
    entries = fs.readdirSync(credentialStoreRoot(root), { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return entries.flatMap(entry => {
    if (!entry.isDirectory() || !/^[a-z0-9]{12}$/.test(entry.name)) return [];
    try { return [readCredentialMeta(root, entry.name)]; }
    catch (error) {
      console.warn({ credential: entry.name, reason: error.reason ?? error.code ?? 'corrupt' });
      return [];
    }
  });
}

async function verifyMaterial(adapter, cred) {
  try {
    const result = await adapter.verify(cred);
    if (result.ok === true) return null;
    return fail('CREDENTIAL_VERIFY_FAILED', 'Credential verification failed', {
      baseHost: cred.baseUrl ? new URL(cred.baseUrl).origin : null,
      reason: VERIFY_REASONS.has(result.reason) ? result.reason : 'unspecified',
      ...(result.uncertain === true && { uncertain: true }),
    });
  } catch (error) {
    let reason = 'verify_error';
    if (NETWORK_ERRORS.has(error?.code)) reason = 'network';
    else if (['AbortError', 'TimeoutError'].includes(error?.name)) reason = 'timeout';
    return fail('CREDENTIAL_VERIFY_FAILED', 'Credential verification failed', {
      baseHost: cred.baseUrl ? new URL(cred.baseUrl).origin : null, reason,
      uncertain: true,
    });
  }
}

export function safeStoreError(error) {
  if (error?.code === 'CREDENTIAL_OVERRIDDEN') return fail(error.code, error.message);
  if (error?.code === 'CREDENTIAL_NOT_FOUND') return fail(error.code, 'Credential not found');
  if (error?.code === 'CREDENTIAL_UNAVAILABLE') return fail(error.code, 'Credential storage unavailable');
  if (error?.code === 'INVALID_ARGUMENT') return invalid('Invalid credential argument');
  return fail('CREDENTIAL_UNAVAILABLE', 'Credential operation failed');
}

async function getDatabase() {
  return (await import('../../../skills/comm-bridge/scripts/c4-db.js')).getDb();
}

async function writeVerifiedDirectory(root, adapter, meta, secret, commit, afterVerify, { skipVerification = false } = {}) {
  const dir = fs.mkdtempSync(path.join(credentialStoreRoot(root), '.tmp-' + meta.id + '-'));
  try {
    if (typeof adapter.store === 'function') {
      await adapter.store(dir, { kind: meta.kind, secret, baseUrl: meta.baseUrl });
    } else {
      writePrivateFile(path.join(dir, 'secret'), secret);
    }
    const writeMeta = value => writePrivateFile(path.join(dir, 'meta.json'), JSON.stringify(value) + '\n');
    if (!afterVerify) writeMeta(meta);
    const cred = { ...meta, dir, meta, secret, builtin: false };
    assertCredentialNotOverridden(adapter, cred);
    const rejected = skipVerification ? null : await verifyMaterial(adapter, cred);
    if (rejected && rejected.error?.uncertain !== true) return rejected;
    if (afterVerify) writeMeta(afterVerify(meta));
    commit(dir);
    return success({ id: meta.id, ...(rejected && { unverified: true }) });
  } finally {
    try { removeStoreEntry(root, dir); }
    catch { console.warn({ credential: meta.id, reason: 'temporary_cleanup_failed' }); }
  }
}

export async function describeEngines() {
  const descriptions = {};
  for (const runtime of SUPPORTED_RUNTIMES) {
    const { credentials } = await getRuntime(runtime);
    if (credentials?.kinds) descriptions[runtime] = { kinds: Object.values(credentials.kinds).map(kind => ({ ...kind })) };
  }
  return success(descriptions);
}

export async function addCredential({ runtime, name, kind, secret, baseUrl = null }, { root = ZYLOS_DIR, runtimeFor = getRuntime, skipVerification, prepare } = {}) {
  if (!SUPPORTED_RUNTIMES.includes(runtime)) return invalid('Unsupported runtime');
  if (typeof name !== 'string' || !name.trim()) return invalid('Credential name is required');
  if (typeof secret !== 'string' || !secret.trim() || /[\x00-\x1f\x7f]/.test(secret)) {
    return invalid('A key or token without control characters is required');
  }
  try {
    const { credentials } = await runtimeFor(runtime);
    const type = Object.hasOwn(credentials.kinds, kind) ? credentials.kinds[kind] : null;
    if (!type || type.input !== 'secret') return invalid('Unsupported credential kind');
    if (baseUrl === null ? type.baseUrl === 'required' : type.baseUrl === 'none' || !isCredentialAddress(baseUrl)) {
      return invalid('Invalid address for this credential kind');
    }
    return await withCredentialLock(root, async () => {
      cleanupStaleCredentials(root);
      if (prepare) {
        const prepared = await prepare(credentials);
        if (prepared.result) return prepared.result;
        name = prepared.name;
      }
      if (savedMetadata(root).some(meta => meta.runtime === runtime && meta.name === name.trim())) {
        return fail('CREDENTIAL_NAME_TAKEN', 'A credential with that name already exists for this runtime');
      }
      const id = newCredentialId(root);
      const createdAt = new Date().toISOString();
      const meta = { v: 1, id, runtime, name: name.trim(), kind, baseUrl, account: null,
        last4: secret.length < 20 ? null : secret.slice(-4), rev: randomBytes(8).toString('hex'), createdAt, updatedAt: createdAt };
      return writeVerifiedDirectory(root, credentials, meta, secret, dir => fs.renameSync(dir, credentialDirectory(root, id)), undefined, { skipVerification });
    });
  } catch (error) {
    return safeStoreError(error);
  }
}

export async function listCredentials({ runtime } = {}, {
  root = ZYLOS_DIR, database = getDatabase, readHealth = (engine, id) => readRuntimeHealth(engine, id, { root }),
  readQuotas = createSessionReader({ env: { ...process.env, ZYLOS_DIR: root } }).readCredentialQuotas,
} = {}) {
  if (runtime !== undefined && !SUPPORTED_RUNTIMES.includes(runtime)) return invalid('Unsupported runtime');
  try {
    const db = await database();
    const config = readCredentialConfig(root);
    const defaults = config.default_credentials ?? {};
    const overrides = db.prepare('SELECT session_group AS sessionGroup, runtime, credential_id AS credentialId FROM group_credential_overrides').all();
    const groups = db.prepare(`SELECT session_group AS sessionGroup FROM group_heads
      UNION SELECT session_group FROM group_runtime_overrides
      UNION SELECT session_group FROM group_model_overrides
      UNION SELECT session_group FROM group_credential_overrides`).all().map(row => row.sessionGroup);
    groups.push('origin');
    const runtimes = db.prepare('SELECT session_group AS sessionGroup, runtime FROM group_runtime_overrides').all();
    const runtimeByGroup = new Map(runtimes.map(row => [row.sessionGroup, row.runtime]));
    const saved = savedMetadata(root);
    const listed = [];
    for (const engine of runtime ? [runtime] : SUPPORTED_RUNTIMES) {
      let builtinKind = null;
      try {
        const adapter = await getRuntime(engine);
        const sessionEnv = launchEnvironment(root, process.env, { runtimeEnv: adapter.launch?.env });
        builtinKind = await adapter.credentials?.builtinKind?.({ root, env: sessionEnv }) ?? null;
      } catch { /* an unreadable built-in credential must not hide the list */ }
      let quotas;
      try {
        quotas = await readQuotas(engine);
      } catch { /* Listing credentials does not require usage samples. */ }
      const runtimeGroups = new Set(groups.filter(group => (runtimeByGroup.get(group) ?? config.runtime ?? DEFAULT_RUNTIME) === engine));
      const items = [{ id: 'builtin', name: 'Built-in', kind: builtinKind ?? 'builtin', baseUrl: null, last4: null }, ...saved.filter(meta => meta.runtime === engine)];
      for (const { id, name, kind, baseUrl, last4 } of items) {
        let count = 0;
        for (const group of runtimeGroups) {
          if (resolveCredentialId({ overrides, defaults, runtime: engine, group }).id === id) count++;
        }
        const record = readHealth(engine, id);
        const rawState = record.publicHealth ?? record.state;
        const state = ['ok', 'rate_limited', 'auth_failed'].includes(rawState) ? rawState : 'unknown';
        const reset = Date.parse(record.rateLimitResetTime);
        const cooldown = Number.isSafeInteger(record.cooldownUntil) ? record.cooldownUntil * 1000 : 0;
        const until = Math.max(cooldown, Number.isFinite(reset) ? reset : 0);
        const health = { state, ...(state === 'rate_limited' && until > Date.now() && { until: new Date(until).toISOString() }) };
        listed.push({ id, runtime: engine, name, kind, baseHost: baseUrl ? new URL(baseUrl).origin : null,
          last4, builtin: id === 'builtin', isDefault: id === (defaults[engine] ?? 'builtin'),
          health, quota: quotas?.get(id) ?? null, users: { count } });
      }
    }
    return success(listed);
  } catch (error) {
    return safeStoreError(error);
  }
}

export async function removeCredential({ id, runtime }, {
  root = ZYLOS_DIR, database = getDatabase, observe = observeRuntimeGroups, readIdentity,
} = {}) {
  if (id === 'builtin') return invalid('The builtin credential cannot be removed');
  if (runtime !== undefined && !SUPPORTED_RUNTIMES.includes(runtime)) return invalid('Unsupported runtime');
  try {
    return await withCredentialLock(root, async () => {
      cleanupStaleCredentials(root);
      const dir = credentialDirectory(root, id);
      let meta;
      try { meta = readCredentialMeta(root, id); }
      catch (error) {
        if (!['CREDENTIAL_NOT_FOUND', 'CREDENTIAL_UNAVAILABLE'].includes(error.code) ||
            !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw error;
      }
      if (meta && runtime !== undefined && runtime !== meta.runtime) {
        return fail('CREDENTIAL_RUNTIME_MISMATCH', 'Credential belongs to a different runtime');
      }
      const observed = await observeCredentialChange(root, observe, classifyCredentialUse(id, meta?.runtime), readIdentity);
      const liveReferences = observed.groups
        .filter(group => ['restart_needed', 'starting'].includes(group.status))
        .map(group => group.sessionGroup);
      const db = await database();
      const tomb = path.join(credentialStoreRoot(root), '.del-' + id + '-' + randomBytes(8).toString('hex'));
      const result = db.transaction(() => {
        const savedReferences = db.prepare('SELECT session_group FROM group_credential_overrides WHERE credential_id=?')
          .pluck().all(id);
        const references = [...new Set([...savedReferences, ...liveReferences])].sort();
        const isDefault = Object.values(configuredDefaults(root)).includes(id);
        if (references.length || isDefault) return fail('IN_USE', 'Credential is in use', { references, isDefault });
        if (observed.observationErrors?.some(error => error.source === 'tmux')) {
          return fail('CREDENTIAL_UNAVAILABLE', 'Cannot read running sessions. The credential was not removed. Try again.');
        }
        fs.renameSync(dir, tomb);
        return null;
      }).immediate();
      if (result) return result;
      for (const runtime of meta ? [meta.runtime] : SUPPORTED_RUNTIMES) {
        const filename = healthFileName(healthTarget(runtime, id));
        for (const directory of ['runtime-health', 'message-router-probe-cache']) {
          try {
            fs.unlinkSync(path.join(root, 'activity-monitor', directory, filename));
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
          }
        }
      }
      for (const engine of meta ? [meta.runtime] : SUPPORTED_RUNTIMES) {
        try {
          const { usage } = await getRuntime(engine);
          if (!usage?.accountQuota || usage.accountQuota === UNSUPPORTED) continue;
          for (const file of Object.values(quotaStateFiles(usage.accountQuota, id))) {
            try { fs.unlinkSync(path.join(root, 'activity-monitor', file)); }
            catch (error) {
              if (error.code !== 'ENOENT') console.warn('Cannot remove credential quota state: ' + file);
            }
          }
        } catch { console.warn('Cannot load quota state filenames for ' + engine); }
      }
      removeStoreEntry(root, tomb);
      return success({});
    });
  } catch (error) {
    return safeStoreError(error);
  }
}


export function classifyCredentialUse(id, runtime) {
  return (group, launch) =>
    (runtime === undefined || group.liveRuntime === runtime) && launch?.credential === id ? null : 'effective';
}

export async function observeCredentialChange(root, observe, classify, readIdentity) {
  const mode = readCredentialConfig(root).session_mode ?? 'single';
  const identity = readIdentity ?? (await import('../session-state-reader.js')).readLiveIdentity;
  const snapshots = new Map();
  const observed = await observe(null, mode, {
    overrides: () => [],
    async identity(group) {
      const live = await identity(group);
      snapshots.set(group, live?.launchConfig);
      return live;
    },
  });
  const groups = await Promise.all(observed.groups.map(async group => {
    if (!['restart_needed', 'starting'].includes(group.status)) return group;
    const status = await classify(group, snapshots.get(group.sessionGroup));
    return status ? { ...group, status } : group;
  }));
  return { ...observed, groups };
}

export function confirmation(observed) {
  const affected = observed.groups
    .filter(group => ['restart_needed', 'starting', 'unknown'].includes(group.status))
    .map(({ sessionGroup, runId }) => ({ sessionGroup, ...(runId && { runId }) }));
  if (!affected.length && observed.groupsComplete) return null;
  const groups = observed.groups.map(({ sessionGroup, status }) => ({ sessionGroup, status }));
  if (observed.observationErrors?.some(error => error.source === 'tmux')) {
    return fail('CONFIRMATION_REQUIRED',
      'Running sessions could not all be read, so some session groups may restart. Confirm the credential change.',
      { affected: [], groups });
  }
  return fail('CONFIRMATION_REQUIRED', 'Confirm the credential change and session restarts', { affected, groups });
}

export async function finishCredentialChange(observeChange, restart, { preserveOutcomes = false } = {}) {
  let observed;
  try {
    observed = await observeChange();
    const restartGroup = preserveOutcomes ? async group => {
      try { return await (restart ?? requestConfigRestart)(group); }
      catch { return { status: 'unknown', reason: 'restart_failed' }; }
    } : restart;
    await restartObservedGroups(observed, { restart: restartGroup });
  } catch {
    return { accepted: [], not_restarted: [], unknown: [{ reason: 'observation_failed' }] };
  }
  const result = { accepted: [], not_restarted: [], unknown: [] };
  for (const group of observed.groups) {
    const { sessionGroup, restart: outcome } = group;
    if (outcome) result[outcome.status].push({
      sessionGroup, ...(outcome.reason && { reason: outcome.reason }),
    });
  }
  if (!observed.groupsComplete) result.unknown.push({ reason: 'observation_failed' });
  return result;
}

export async function replaceCredential(input, {
  root = ZYLOS_DIR, observe = observeRuntimeGroups, restart, readIdentity, log = console.warn,
  runtimeFor = getRuntime, now = Date.now, notify = notifyAuthCompleted,
} = {}) {
  if (Object.hasOwn(input, 'baseUrl')) return invalid('Credential replacement does not accept an address');
  const { id, runtime, secret, confirmed } = input;
  if (typeof secret !== 'string' || !secret.trim()) return invalid('A new key is required to replace the credential');
  if (/[\x00-\x1f\x7f]/.test(secret)) return invalid('The new key must not contain control characters');
  if (id === 'builtin') return invalid('The builtin credential cannot be replaced');
  try {
    const current = readCredentialMeta(root, id);
    if (runtime !== undefined && current.runtime !== runtime) {
      return fail('CREDENTIAL_RUNTIME_MISMATCH', 'Credential belongs to a different runtime');
    }
    const { credentials } = await runtimeFor(current.runtime);
    if (current.kind === 'login') return invalid('Unsupported credential kind');
    const observeChange = () => observeCredentialChange(root, observe, classifyCredentialUse(id, current.runtime), readIdentity);
    const before = await observeChange();
    const needed = confirmation(before);
    if (needed && confirmed !== true) return needed;
    const result = await withCredentialLock(root, () => {
      cleanupStaleCredentials(root);
      const meta = readCredentialMeta(root, id);
      if (meta.runtime !== current.runtime) return fail('CREDENTIAL_RUNTIME_MISMATCH', 'Credential belongs to a different runtime');
      const next = { ...meta, last4: secret.length < 20 ? null : secret.slice(-4), rev: randomBytes(8).toString('hex') };
      return writeVerifiedDirectory(root, credentials, next, secret, temp => {
        const backup = commitReplace(root, id, temp);
        try {
          removeStoreEntry(root, backup);
        } catch {
          log({ code: 'CREDENTIAL_UNAVAILABLE', reason: 'backup_cleanup_failed' });
        }
      }, verified => ({ ...verified, updatedAt: new Date(now()).toISOString() }));
    });
    if (!result.ok) return result;
    const outcome = await finishCredentialChange(observeChange, restart);
    try {
      if (!await notify(current.runtime, { credential: id })) throw new Error();
    } catch {
      log({ code: 'CREDENTIAL_UNAVAILABLE', reason: 'auth_notification_failed' });
    }
    return success({ ...result.data, restart: outcome });
  } catch (error) {
    return safeStoreError(error);
  }
}

export async function observeDefaultCredential(runtime, { root = ZYLOS_DIR, observe = observeRuntimeGroups,
  readIdentity, database = getDatabase, id } = {}) {
  const db = await database();
  const override = db.prepare('SELECT 1 FROM group_credential_overrides WHERE session_group=? AND runtime=?');
  return observeCredentialChange(root, observe, (group, launch) => {
    if (group.liveRuntime !== runtime || (id && launch?.credential === id)) return 'effective';
    return override.get(group.sessionGroup, runtime) ? 'override_kept' : null;
  }, readIdentity);
}

/** CLI and setup entry points share address selection and secret deduplication. */
export async function credentialSaveAddress(runtime, kind, baseUrl, { root = ZYLOS_DIR, runtimeFor = getRuntime } = {}) {
  const { credentials } = await runtimeFor(runtime);
  if (baseUrl) return baseUrl;
  const id = configuredDefaults(root)[runtime] ?? 'builtin';
  const inherited = id === 'builtin'
    ? await credentials.builtinBaseUrl({ root })
    : readCredentialMeta(root, id).baseUrl;
  return inherited || (credentials.kinds[kind]?.baseUrl === 'required' ? credentials.defaultBaseUrl : null);
}

export async function saveDefaultSecret({ runtime, kind, secret, baseUrl, skipVerification, confirmed }, {
  root = ZYLOS_DIR, runtimeFor = getRuntime, beforeChange, deferRestart = false, ...dependencies
} = {}) {
  try {
    const address = await credentialSaveAddress(runtime, kind, baseUrl, { root, runtimeFor });
    const config = readCredentialConfig(root);
    const label = kind === 'setup-token' ? (config.language === 'zh' ? '订阅 token' : 'Subscription token')
      : kind === 'auth-token' ? 'Auth token' : 'API key';
    let before;
    const saved = await addCredential({ runtime, name: label, kind, secret, baseUrl: address }, {
      root, runtimeFor, skipVerification,
      async prepare(adapter) {
        const entries = savedMetadata(root).filter(meta => meta.runtime === runtime);
        const current = configuredDefaults(root)[runtime] ?? 'builtin';
        const existing = entries.sort((a, b) => Number(b.id === current) - Number(a.id === current))
          .find(meta => {
            if (meta.kind !== kind || meta.baseUrl !== address) return false;
            try {
              const loaded = loadCredential(runtime, meta.id, { root, adapter });
              return (typeof adapter.readSecret === 'function' ? adapter.readSecret(loaded) : loaded.secret) === secret;
            } catch { return false; }
          });
        if (existing?.id !== current && config.session_mode) {
          before = await observeDefaultCredential(runtime, { root, ...dependencies });
        }
        const needed = beforeChange ? await beforeChange(before)
          : before && !confirmed && confirmation(before);
        if (needed) return { result: needed };
        if (existing) {
          const checked = await verifyMaterial(adapter, loadCredential(runtime, existing.id, { root, adapter }));
          if (checked && checked.error?.uncertain !== true) return { result: checked };
          return { result: success({ id: existing.id, changed: false, ...(checked && { unverified: true }) }) };
        }
        const names = new Set(entries.map(meta => meta.name));
        let name = label;
        for (let suffix = 2; names.has(name); suffix++) name = label + ' ' + suffix;
        return { name };
      },
    });
    if (!saved.ok) return saved;
    const id = saved.data.id;
    const selected = await setDefaultCredential({ runtime, id, confirmed: true }, {
      root, runtimeFor, ...dependencies, preconfirmed: true, deferRestart,
    });
    if (!selected.ok) return fail(selected.error.code, selected.error.message + '. The credential was saved.', { savedId: id });
    const { credentials } = await runtimeFor(runtime);
    const notice = typeof credentials.savedNotice === 'function' ? credentials.savedNotice({ kind, baseUrl: address }) : null;
    return success({ ...saved.data, ...selected.data,
      changed: saved.data.changed !== false || selected.data?.changed === true, notice });
  } catch (error) {
    return safeStoreError(error);
  }
}

export async function setDefaultCredential({ runtime, id, confirmed }, {
  root = ZYLOS_DIR, observe = observeRuntimeGroups, restart, readIdentity, database = getDatabase, updateConfig = updateZylosConfigLocked, runtimeFor = getRuntime, preconfirmed = false, deferRestart = false,
} = {}) {
  if (!SUPPORTED_RUNTIMES.includes(runtime)) return invalid('Unsupported runtime');
  async function checkTarget() {
    if (id === 'builtin') return null;
    if (readCredentialMeta(root, id).runtime !== runtime) {
      return fail('CREDENTIAL_RUNTIME_MISMATCH', 'Credential belongs to a different runtime');
    }
    const { credentials: adapter } = await runtimeFor(runtime);
    assertCredentialNotOverridden(adapter, loadCredential(runtime, id, { root, adapter }));
    return null;
  }
  try {
    const rejected = await checkTarget();
    if (rejected) return rejected;
    if ((configuredDefaults(root)[runtime] ?? 'builtin') === id) return success({ restart: null });
    const observeChange = () => observeDefaultCredential(runtime, { root, observe, readIdentity, database, id });
    if (!preconfirmed) {
      const needed = confirmation(await observeChange());
      if (needed && confirmed !== true) return needed;
    }
    const saved = await withCredentialLock(root, async () => {
      cleanupStaleCredentials(root);
      const invalidTarget = await checkTarget();
      if (invalidTarget) return invalidTarget;
      const defaults = configuredDefaults(root);
      if ((defaults[runtime] ?? 'builtin') === id) return success({ changed: false });
      const next = { ...defaults };
      if (id === 'builtin') delete next[runtime];
      else next[runtime] = id;
      const configFile = path.join(root, '.zylos', 'config.json');
      updateConfig({ set: { default_credentials: next } }, { configFile, lockFile: configFile + '.lock' });
      return success({ changed: true });
    });
    if (!saved.ok) return saved;
    return success({ restart: saved.data.changed && !deferRestart ? await finishCredentialChange(observeChange, restart) : null, ...(preconfirmed && { changed: saved.data.changed }) });
  } catch (error) {
    return safeStoreError(error);
  }
}
