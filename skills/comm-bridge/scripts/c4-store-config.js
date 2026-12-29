import { dataError, requireGroup } from './c4-session-group.js';
import { loadCoreModule } from './router/core-modules.js';

const { DEFAULT_RUNTIME, SUPPORTED_RUNTIMES } = await loadCoreModule('runtime/descriptors.js');

const { resolveCredentialId } = await loadCoreModule('credentials/resolve.js');

const PAGE = 100;
export const CREDENTIAL_REJECTIONS = Object.freeze([
  'CREDENTIAL_NOT_FOUND', 'CREDENTIAL_RUNTIME_MISMATCH', 'CREDENTIAL_OVERRIDDEN', 'CREDENTIAL_UNAVAILABLE',
]);

function validRunRecord({ runtime, runtimeSource, mode, model, effort }) {
  return SUPPORTED_RUNTIMES.includes(runtime) && ['override', 'default'].includes(runtimeSource) &&
    (mode === 'default' || (mode === 'override' && model && effort));
}

export function credentialAffected(record, { runtime, before, after }) {
  return !validRunRecord(record) || (record.runtime === runtime && before !== after);
}

export function runAffected(record, next) {
  const { runtime, mode, model, effort } = record;
  if (!validRunRecord(record)) return true;
  return runtime !== next.runtime || mode !== next.mode || (mode === 'override' && (model !== next.model || effort !== next.effort));
}

export function configFunctions({ read, write, snapshot, get, all, run, knownGroup, dependencies }) {
  function runtime(value) {
    if (typeof value !== 'string' || !value) throw dataError('INVALID_ARGS', 'runtime is required');
    const supported = dependencies.supportedRuntimes ?? SUPPORTED_RUNTIMES;
    if (!supported.includes(value)) throw dataError('RUNTIME_UNSUPPORTED', `Unsupported runtime: ${value}`);
    return value;
  }
  function baseline() {
    let result;
    try { result = dependencies.readConfig(); }
    catch (cause) { throw dataError('CONFIG_UNREADABLE', 'Cannot read instance configuration', { cause }); }
    if (!result || !['missing', 'ok'].includes(result.state)) throw dataError('CONFIG_UNREADABLE', 'Cannot read instance configuration', { cause: result?.error });
    const config = result.state === 'missing' ? {} : result.config;
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw dataError('CONFIG_UNREADABLE', 'Invalid instance configuration');
    const selected = config.runtime ?? DEFAULT_RUNTIME;
    try { runtime(selected); } catch (cause) { throw dataError('CONFIG_UNREADABLE', 'Invalid baseline runtime', { cause }); }
    if (config.session_mode !== undefined && !['single', 'multi'].includes(config.session_mode)) throw dataError('CONFIG_UNREADABLE', 'Invalid baseline session mode');
    return { runtime: selected, sessionMode: config.session_mode ?? 'single', keyPresent: Object.hasOwn(config, 'session_mode'), defaultCredentials: config.default_credentials ?? {} };
  }
  const modelValue = (c, group, rt) => {
    const row = get(c, 'SELECT model,effort FROM group_model_overrides WHERE session_group=? AND runtime=?', group, rt);
    return row ? { runtime: rt, mode: 'override', ...row } : { runtime: rt, mode: 'default' };
  };
  function credentialRows(c, groups) {
    const placeholders = groups.map(() => '?').join(',');
    return all(c, `SELECT session_group AS sessionGroup, runtime, credential_id AS credentialId
      FROM group_credential_overrides WHERE session_group IN (${placeholders})
      ORDER BY session_group COLLATE BINARY, runtime`, ...groups);
  }
  function withLaunchCredential(launch, defaults, group, overrides) {
    const { id } = resolveCredentialId({ overrides, defaults, runtime: launch.runtime, group });
    return id === 'builtin' ? launch : { ...launch, credential: id };
  }
  const runtimeValue = (c, group) => {
    const row = get(c, 'SELECT runtime FROM group_runtime_overrides WHERE session_group=?', group);
    return row ? { mode: 'override', runtime: row.runtime } : { mode: 'inherit' };
  };
  const effectiveRuntime = (c, group) => runtimeValue(c, group).runtime ?? baseline().runtime;
  function guardRestart(c, group, launchConfig, affectsRunning, beforeRestartingChange) {
    if (!beforeRestartingChange) return;
    const table = group === 'origin' ? 'origin_run' : 'slot_occupancy';
    const state = group === 'origin' ? '' : " AND state='running'";
    const record = get(c, `SELECT run_id AS runId,phase,launch_runtime AS runtime,launch_runtime_source AS runtimeSource,
      launch_mode AS mode,launch_model AS model,launch_effort AS effort FROM ${table}
      WHERE session_group=? AND phase IS NOT NULL${state}`, group);
    beforeRestartingChange({ launchConfig, record, affectsRunning });
  }
  function configWrite(operation) {
    try { return write(operation); }
    catch (error) {
      if (['DB_BUSY', 'DB_WRITE_FAILED'].includes(error.code)) throw dataError('CONFIG_STORE_FAILED', error.message, { cause: error });
      throw error;
    }
  }
  function validateModel(rt, model, effort, currentModel) {
    if ([model, effort].some(value => typeof value !== 'string' || !value.trim())) throw dataError('MODEL_PAIR_REQUIRED', 'Provide both nonempty model and effort');
    if (typeof dependencies.validateModel !== 'function') throw dataError('MODEL_CONFIG_INVALID', 'Runtime adapter validation is unavailable');
    const validation = dependencies.validateModel(rt, { model, effort }, { currentModel });
    if (validation === false || validation?.valid === false) throw dataError('MODEL_CONFIG_INVALID', validation?.message ?? 'Invalid model/effort pair');
  }
  const writeModel = (c, group, rt, model, effort) =>
    run(c, 'INSERT INTO group_model_overrides(session_group,runtime,model,effort) VALUES(?,?,?,?) ON CONFLICT(session_group,runtime) DO UPDATE SET model=excluded.model,effort=excluded.effort', group, rt, model, effort);
  const writeRuntime = (c, group, rt) =>
    run(c, 'INSERT INTO group_runtime_overrides(session_group,runtime) VALUES(?,?) ON CONFLICT(session_group) DO UPDATE SET runtime=excluded.runtime', group, rt);
  function checkCredentialRuntime(rt, credential) {
    if (credential === 'builtin') return;
    if (typeof credential !== 'string' || !/^[a-z0-9]{12}$/.test(credential)) {
      throw dataError('CREDENTIAL_NOT_FOUND', 'Credential not found');
    }
    let meta;
    try { meta = dependencies.readCredentialMeta(credential); }
    catch (error) {
      if (error.code === 'CREDENTIAL_NOT_FOUND') throw dataError(error.code, 'Credential not found');
      if (error.code === 'CREDENTIAL_UNAVAILABLE') throw dataError(error.code, error.message);
      throw error;
    }
    if (meta.runtime !== rt) {
      throw dataError('CREDENTIAL_RUNTIME_MISMATCH', 'Credential belongs to a different runtime');
    }
  }
  function validateCredential(rt, credential) {
    checkCredentialRuntime(rt, credential);
    if (credential === 'builtin') return;
    try { dependencies.checkCredentialOverride(rt, credential); }
    catch (error) {
      if (CREDENTIAL_REJECTIONS.includes(error.code)) throw dataError(error.code, error.message);
      throw error;
    }
  }
  const savedCredential = (c, group, rt) =>
    get(c, 'SELECT credential_id FROM group_credential_overrides WHERE session_group=? AND runtime=?', group, rt)?.credential_id;
  const writeCredential = (c, group, rt, credential) =>
    run(c, 'INSERT INTO group_credential_overrides(session_group,runtime,credential_id) VALUES(?,?,?) ON CONFLICT(session_group,runtime) DO UPDATE SET credential_id=excluded.credential_id', group, rt, credential);
  function prepareStart(c, group, { runtime: requestedRuntime, model, effort, credential }) {
    if ([requestedRuntime, model, effort, credential].every(value => value === undefined)) return null;
    const selectedRuntime = requestedRuntime === undefined ? effectiveRuntime(c, group) : runtime(requestedRuntime);
    const currentModel = modelValue(c, group, selectedRuntime).model;
    if (model !== undefined || effort !== undefined) {
      try { validateModel(selectedRuntime, model, effort, currentModel); }
      catch (error) {
        if (error.code === 'MODEL_CONFIG_INVALID') throw dataError(error.code, error.message, { cause: error });
        throw error;
      }
    }
    if (credential !== undefined) validateCredential(selectedRuntime, credential);
    return { requestedRuntime, selectedRuntime, model, effort, currentModel, ...(credential !== undefined && { credential }) };
  }

  function applyStart(c, group, config) {
    if (!config) return;
    const { requestedRuntime, selectedRuntime, model, effort, currentModel, credential } = config;
    if (get(c, "SELECT 1 FROM slot_occupancy WHERE session_group=? AND state='running'", group)) {
      throw dataError('start_config_conflict', 'The group is already starting');
    }
    const currentRuntime = effectiveRuntime(c, group);
    if (requestedRuntime === undefined && currentRuntime !== selectedRuntime) {
      throw dataError('start_config_conflict', 'The effective runtime changed during admission');
    }
    const current = modelValue(c, group, selectedRuntime);
    if (model !== undefined && model === currentModel && current.model !== currentModel) {
      throw dataError('start_config_conflict', 'The saved model changed during admission');
    }
    const changesLaunch = currentRuntime !== selectedRuntime ||
      (model !== undefined && (current.model !== model || current.effort !== effort)) ||
      (credential !== undefined && credential !== savedCredential(c, group, selectedRuntime));
    if (changesLaunch && get(c, 'SELECT 1 FROM run_endings WHERE session_group=? AND continuation_pending=1', group)) {
      throw dataError('start_config_conflict', 'A different launch configuration is already queued');
    }
    if (credential !== undefined) checkCredentialRuntime(selectedRuntime, credential);
    if (requestedRuntime !== undefined) writeRuntime(c, group, requestedRuntime);
    else if ((model !== undefined || credential !== undefined) && runtimeValue(c, group).mode !== 'override') writeRuntime(c, group, selectedRuntime);
    if (model !== undefined) writeModel(c, group, selectedRuntime, model, effort);
    if (credential !== undefined) writeCredential(c, group, selectedRuntime, credential);
  }

  function credentialConfig(c, group, rt, configured = savedCredential(c, group, rt)) {
    const overrides = configured == null ? [] : [{ sessionGroup: group, runtime: rt, credentialId: configured }];
    const resolved = resolveCredentialId({ overrides, defaults: baseline().defaultCredentials, runtime: rt, group });
    return { configured: configured ?? null, resolved };
  }

  function changeCredential(c, { sessionGroup, runtime: rt, credential, beforeRestartingChange }) {
    knownGroup(c, sessionGroup);
    if (credential !== null) checkCredentialRuntime(rt, credential);
    const old = credentialConfig(c, sessionGroup, rt);
    const changed = old.configured !== credential;
    if (!changed) return { ...old, changed };
    const next = credentialConfig(c, sessionGroup, rt, credential);
    const before = old.resolved.id, after = next.resolved.id;
    const affectsRunning = effectiveRuntime(c, sessionGroup) === rt && before !== after;
    guardRestart(c, sessionGroup, { credential: { runtime: rt, before, after } }, affectsRunning, beforeRestartingChange);
    if (credential === null) run(c, 'DELETE FROM group_credential_overrides WHERE session_group=? AND runtime=?', sessionGroup, rt);
    else writeCredential(c, sessionGroup, rt, credential);
    return { ...next, changed };
  }

  const api = {
    getSessionCredentialConfig: ({ sessionGroup, runtime: rt }) => snapshot(c => {
      knownGroup(c, sessionGroup);
      return credentialConfig(c, sessionGroup, runtime(rt));
    }),
    setSessionCredentialConfig: args => {
      validateCredential(runtime(args.runtime), args.credential);
      return configWrite(c => changeCredential(c, args));
    },
    resetSessionCredentialConfig: args => {
      runtime(args.runtime);
      return configWrite(c => changeCredential(c, { ...args, credential: null }));
    },
    getSessionModelConfig: ({ sessionGroup, runtime: rt }) => read(c => { knownGroup(c, sessionGroup); runtime(rt); return modelValue(c, sessionGroup, rt); }),
    setSessionModelConfig: ({ sessionGroup, runtime: rt, model, effort, beforeRestartingChange }) => {
      runtime(rt);
      const currentModel = read(c => modelValue(c, sessionGroup, rt).model);
      validateModel(rt, model, effort, currentModel);
      return configWrite(c => {
        knownGroup(c, sessionGroup);
        const old = modelValue(c, sessionGroup, rt);
        if (model === currentModel && old.model !== currentModel) {
          throw dataError('MODEL_CONFIG_INVALID', 'The saved model changed during validation');
        }
        const currentRt = runtimeValue(c, sessionGroup);
        const pinRuntime = currentRt.mode !== 'override';
        const modelChanged = old.mode !== 'override' || old.model !== model || old.effort !== effort;
        const changed = modelChanged || pinRuntime;
        if (changed) {
          if (beforeRestartingChange) {
            const activeRuntime = effectiveRuntime(c, sessionGroup);
            const affectsRunning = (pinRuntime && activeRuntime !== rt) || (modelChanged && (pinRuntime || activeRuntime === rt));
            const next = pinRuntime || activeRuntime === rt
              ? { runtime: rt, mode: 'override', model, effort } : modelValue(c, sessionGroup, activeRuntime);
            guardRestart(c, sessionGroup, next, affectsRunning, beforeRestartingChange);
          }
          if (pinRuntime) writeRuntime(c, sessionGroup, rt);
          if (modelChanged) writeModel(c, sessionGroup, rt, model, effort);
        }
        return { changed, desired: { runtime: rt, mode: 'override', model, effort } };
      });
    },
    resetSessionModelConfig: ({ sessionGroup, runtime: rt, beforeRestartingChange }) => { runtime(rt); return configWrite(c => {
      knownGroup(c, sessionGroup);
      const changed = modelValue(c, sessionGroup, rt).mode === 'override';
      if (changed) {
        if (beforeRestartingChange) {
          const active = effectiveRuntime(c, sessionGroup);
          const affectsRunning = active === rt;
          const next = affectsRunning ? { runtime: rt, mode: 'default' } : modelValue(c, sessionGroup, active);
          guardRestart(c, sessionGroup, next, affectsRunning, beforeRestartingChange);
        }
        run(c, 'DELETE FROM group_model_overrides WHERE session_group=? AND runtime=?', sessionGroup, rt);
      }
      return { changed, desired: { runtime: rt, mode: 'default' } };
    }); },
    getSessionRuntimeConfig: ({ sessionGroup }) => read(c => { knownGroup(c, sessionGroup); return runtimeValue(c, sessionGroup); }),
    setSessionRuntimeConfig: ({ sessionGroup, runtime: rt, beforeRestartingChange }) => { runtime(rt); return configWrite(c => {
      knownGroup(c, sessionGroup);
      const changed = runtimeValue(c, sessionGroup).runtime !== rt;
      if (changed) {
        if (beforeRestartingChange) {
          guardRestart(c, sessionGroup, modelValue(c, sessionGroup, rt), effectiveRuntime(c, sessionGroup) !== rt, beforeRestartingChange);
        }
        writeRuntime(c, sessionGroup, rt);
      }
      return { changed, desired: { mode: 'override', runtime: rt } };
    }); },
    resetSessionRuntimeConfig: ({ sessionGroup, beforeRestartingChange }) => configWrite(c => {
      knownGroup(c, sessionGroup);
      const { runtime: previous } = runtimeValue(c, sessionGroup);
      const hasModelOverride = Boolean(get(c, 'SELECT 1 FROM group_model_overrides WHERE session_group=? LIMIT 1', sessionGroup));
      const changed = previous !== undefined || hasModelOverride;
      if (changed) {
        const baseRuntime = baseline().runtime;
        const activeBefore = modelValue(c, sessionGroup, previous ?? baseRuntime);
        const affectsRunning = activeBefore.runtime !== baseRuntime || activeBefore.mode !== 'default';
        guardRestart(c, sessionGroup, { runtime: baseRuntime, mode: 'default' }, affectsRunning, beforeRestartingChange);
        if (previous !== undefined) run(c, 'DELETE FROM group_runtime_overrides WHERE session_group=?', sessionGroup);
        if (hasModelOverride) run(c, 'DELETE FROM group_model_overrides WHERE session_group=?', sessionGroup);
      }
      return { changed, desired: { mode: 'inherit' } };
    }),
    resolveSessionLaunchConfig: args => api.readSessionLaunchConfig(args).launchConfig,
    readSessionLaunchConfig: ({ sessionGroup, sessionMode }) => snapshot(c => {
      const base = baseline();
      if (sessionMode === 'single' && (!base.keyPresent || sessionGroup === null)) {
        const launch = { runtime: base.runtime, mode: 'default' };
        return { launchConfig: withLaunchCredential(launch, base.defaultCredentials, sessionGroup, []), runtimeSource: 'default' };
      }
      if (!['single', 'multi'].includes(sessionMode)) throw dataError('SESSION_GROUP_INVALID', 'Invalid session mode');
      requireGroup(sessionGroup);
      const override = runtimeValue(c, sessionGroup).runtime;
      const launch = modelValue(c, sessionGroup, override ?? base.runtime);
      return {
        launchConfig: withLaunchCredential(launch, base.defaultCredentials, sessionGroup, credentialRows(c, [sessionGroup])),
        runtimeSource: override ? 'override' : 'default',
      };
    }),
    listGroupRuntimeOverrides: () => snapshot(c => all(c, 'SELECT session_group AS sessionGroup,runtime FROM group_runtime_overrides ORDER BY session_group COLLATE BINARY')),
    listOverridesForGroups: groups => {
      groups.forEach(group => requireGroup(group));
      return snapshot(c => {
        const placeholders = groups.map(() => '?').join(',');
        return {
          runtime: all(c, `SELECT session_group AS sessionGroup,runtime FROM group_runtime_overrides WHERE session_group IN (${placeholders}) ORDER BY session_group COLLATE BINARY`, ...groups),
          model: all(c, `SELECT session_group AS sessionGroup,runtime,model,effort FROM group_model_overrides WHERE session_group IN (${placeholders}) ORDER BY session_group COLLATE BINARY,runtime`, ...groups),
          credential: credentialRows(c, groups),
          defaultCredentials: baseline().defaultCredentials,
        };
      });
    },
    listRuntimeOverridesPage: ({ match, after }) => snapshot(c => {
      const total = get(c, 'SELECT COUNT(*) AS total FROM group_runtime_overrides').total;
      const conditions = [], values = [];
      if (after !== undefined) { conditions.push('session_group > ? COLLATE BINARY'); values.push(after); }
      if (match !== undefined) { conditions.push('instr(lower(session_group), lower(?)) > 0'); values.push(match); }
      const rows = all(c, `SELECT session_group AS sessionGroup,runtime FROM group_runtime_overrides${conditions.length ? ` WHERE ${conditions.join(' AND ')}` : ''} ORDER BY session_group COLLATE BINARY LIMIT ?`, ...values, PAGE + 1);
      return { total, rows: rows.slice(0, PAGE), nextAfter: rows.length > PAGE ? rows[PAGE - 1].sessionGroup : null };
    }),
    readBaseline: baseline,
  };
  return { api, baseline, prepareStart, applyStart };
}
