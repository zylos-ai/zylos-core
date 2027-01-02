import { NOTICE_LANGUAGES, resolveNoticeLanguage } from '../../../comm-bridge/scripts/notice-language.js';
import { handleCoreAction, waitForDashboardRestarts } from './core-actions.js';
import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { getDashboardRuntime } from './runtime/index.js';
import { readCatalog, catalogEfforts } from './model-availability.js';
import { UNSUPPORTED } from './runtime/contract.js';
import { loadCoreModule } from './core-modules.js';
import { createInstalledVersionReader } from './installed-versions.js';

const { assertNoUpgrade, upgradeErrorDetails, restartRejectedByUpgrade, SAVED_DURING_UPGRADE } = await loadCoreModule('upgrade-block.js');
const { DEFAULT_RUNTIME, SUPPORTED_RUNTIMES, getRuntime, runtimesWith } = await loadCoreModule('runtime/index.js');
const { modelThreshold, thresholdLimit, loadRuntimeContexts, readModelWindows, migrateModelThresholds, setModelThreshold } = await loadCoreModule('model-rotation-thresholds.js');
// This module awaits both runtime factories at top level. Runtime implementations must not statically import it.
const thresholdContexts = await loadRuntimeContexts();
const { resolveSessionHotTtl, HOT_TTL_MIN_MINUTES, HOT_TTL_MAX_MINUTES } = await loadCoreModule('session-hot-ttl.js');
const { readConfigStrict, configUnreadable } = await loadCoreModule('config-store.js');
const { updateConfigWithLock } = await loadCoreModule('config-lock.js');
const { modelEntry, modelSelectionError, requiredRuntimeVersion } = await loadCoreModule('model-catalog.js');
const readInstalledVersions = createInstalledVersionReader();
const { dreamSettings, dreamSettingUpdate, dreamModelEntry, dreamEnabled, DREAM_ENABLED_KEY } = await loadCoreModule('dream-settings.js');
const CORE_RUNTIMES = new Map(await Promise.all(SUPPORTED_RUNTIMES.map(async id => [id, await getRuntime(id)])));
const modelRuntimeIds = runtimesWith('modelOverride');
const dashboardModelRuntimes = await Promise.all(modelRuntimeIds.map(id => getDashboardRuntime(id)));
const coreModelRuntimes = await Promise.all(modelRuntimeIds.map(id => getRuntime(id)));
const MODEL_RUNTIMES = new Map(coreModelRuntimes.map((runtime, index) => [
  runtime.id, { config: runtime.launch.modelConfig, validateOverride: runtime.launch.validateOverride, catalog: dashboardModelRuntimes[index].modelCatalog },
]));

const DEDUP_WINDOW_MS = 2000;
const recentInvocations = new Map();

function log(reqId, msg) {
  process.stderr.write(`[actions ${reqId}] ${msg}\n`);
}

function dedupKey(action, body) {
  const payload = body || {};
  if (['restart-session', 'interrupt', 'chop-chop'].includes(action)) {
    const { runId, sessionId, ...fields } = payload;
    return `${action}:${JSON.stringify(fields)}`;
  }
  return `${action}:${JSON.stringify(payload)}`;
}

function isDuplicate(action, body) {
  const key = dedupKey(action, body);
  const now = Date.now();
  for (const [k, ts] of recentInvocations) {
    if (now - ts > DEDUP_WINDOW_MS) recentInvocations.delete(k);
  }
  const prev = recentInvocations.get(key);
  if (prev && now - prev <= DEDUP_WINDOW_MS) return true;
  recentInvocations.set(key, now);
  return false;
}

export async function handleAction(action, body, config, { timezone, guard = assertNoUpgrade, loadCore = loadCoreModule } = {}) {
  const reqId = crypto.randomBytes(3).toString('hex');
  const zylosDir = config.zylosDir || path.join(os.homedir(), 'zylos');
  log(reqId, `=> ${action} ${JSON.stringify(body || {})}`);

  if (action === 'upgrade-cc' && !SUPPORTED_RUNTIMES.includes(body?.runtime)) {
    return handleCoreAction(action, body, { zylosDir });
  }

  if (action === 'set-notice-language' && !resolveNoticeLanguage(body?.language)) {
    return { ok: false, error: 'invalid_notice_language', status: 400 };
  }
  if (action === 'set-dream-enabled' && typeof body?.enabled !== 'boolean') {
    return { ok: false, error: 'invalid_dream_enabled', status: 400, messageKey: 'result.invalid_dream_enabled' };
  }
  if (action === 'set-sandbox-new-components-default' && typeof body?.enabled !== 'boolean') {
    return { ok: false, error: 'invalid_sandbox_new_components_default', status: 400, messageKey: 'result.invalid_sandbox_new_components_default' };
  }

  // Timezone restarts act only on the explicitly confirmed remaining services;
  // immediate partial-failure retries must reach fresh discovery.
  if (action !== 'restart-timezone-services' && action !== 'interrupt' && isDuplicate(action, body)) {
    log(reqId, `<= deduped (same payload within ${DEDUP_WINDOW_MS}ms)`);
    return { ok: false, error: 'duplicate_request', message: 'Identical request received within dedup window; ignored.', messageKey: 'result.duplicate_request' };
  }

  let result;
  try {
    switch (action) {
      case 'restart-timezone-services': result = timezone ? await timezone.restart(body) : { ok: false, error: 'service_discovery_unavailable', status: 503 }; break;
      case 'interrupt':
      case 'chop-chop':
      case 'restart-session':
      case 'switch-mode':
      case 'switch-runtime':
      case 'upgrade-cc': result = await handleCoreAction(action, body, { ...config, zylosDir }, { log: message => log(reqId, message) }); break;
      case 'switch-model': result = await switchModel(reqId, body, config, zylosDir, { guard, loadCore }); break;
      case 'switch-effort': result = await switchEffort(reqId, body, config, zylosDir, guard); break;
      case 'set-threshold': result = await setThreshold(reqId, body, config, zylosDir); break;
      case 'set-notice-language': result = setNoticeLanguage(body.language, zylosDir); break;
      case 'set-session-hot-ttl': result = await setSessionHotTtl(reqId, body, zylosDir); break;
      case 'set-dream-model': result = await setDreamSetting(reqId, 'model', body, zylosDir); break;
      case 'set-dream-effort': result = await setDreamSetting(reqId, 'effort', body, zylosDir); break;
      case 'set-dream-enabled': result = setDreamEnabled(reqId, body.enabled, zylosDir); break;
      case 'set-sandbox-new-components-default': result = setSandboxNewComponentsDefault(reqId, body.enabled, zylosDir); break;
      default: result = { ok: false, error: 'unknown_action', messageKey: 'result.unknown_action' };
    }
  } catch (err) {
    log(reqId, `<= unhandled error: ${err.message}`);
    if (['UPGRADE_IN_PROGRESS', 'UPGRADE_STATE_UNREADABLE'].includes(err.code)) {
      result = { ok: false, error: { code: err.code, message: err.message, persisted: err.persisted, ...upgradeErrorDetails(err) } };
    } else result = { ok: false, error: 'internal_error', message: err.message, messageKey: 'result.internal_error', messageParams: { error: err.message } };
  }

  if (action === 'switch-runtime' && !result.ok && ['AUTH_FAILED', 'AUTH_NOT_CONFIRMED', 'INSTRUCTIONS_UNAVAILABLE', 'RUNTIME_SETUP_INCOMPLETE'].includes(result.error?.code)) {
    result = { ...result, messageKey: null,
      message: [result.error.code, result.error.message].filter(Boolean).join(': ') };
  }

  // Command envelopes carry error as { code, message }; the log names the code instead of [object Object].
  const errorLabel = result.error && typeof result.error === 'object' ? result.error.code : result.error;
  log(reqId, `<= ${result.ok ? 'ok' : 'fail'}${errorLabel ? ' ' + errorLabel : ''}${result.message ? ' | ' + result.message : ''}`);
  return result;
}

function resolveModelRuntime(body, config) {
  const runtime = body?.runtime === undefined
    ? config.runtime || process.env.ZYLOS_RUNTIME || DEFAULT_RUNTIME
    : body.runtime;
  const implementation = MODEL_RUNTIMES.get(runtime);
  return implementation ? { runtime, ...implementation } : null;
}

async function switchModel(reqId, body, config, zylosDir, { guard, loadCore }) {
  guard({ zylosDir });
  if (body?.runtime !== undefined && !MODEL_RUNTIMES.has(body.runtime)) {
    return { ok: false, error: 'INVALID_RUNTIME' };
  }
  const resolved = resolveModelRuntime(body, config);
  if (!resolved) return { ok: false, error: 'INVALID_RUNTIME' };
  const { runtime, config: modelConfig, catalog, validateOverride } = resolved;
  const combined = catalog.combinedModelEffort === true;
  const editor = catalog.sessionModel === UNSUPPORTED ? null : catalog.sessionModel;
  const input = body?.model;
  const custom = typeof input === 'string' ? editor?.describe(input) : input;
  const model = custom ? editor?.encode(custom) : input;
  const invalidModel = () => ({ ok: false, status: 400, error: 'invalid_model', messageKey: 'result.invalid_model' });
  if (typeof model !== 'string' || !model.trim()) return invalidModel();

  const current = modelConfig.read(zylosDir);
  const status = await selectionError(runtime, model, current.model);
  if (status) return { ...invalidModel(), message: status };
  const effort = custom ? editor.effort : body.effort ?? null;
  if (custom) {
    const { catalogData: valid, catalogError } = await readCatalog(
      root => validateOverride({ model, effort }, { root }), zylosDir);
    if (catalogError) return { ok: false, status: 503, error: catalogError };
    if (valid !== true) return invalidModel();
  } else if (combined) {
    const { catalogData, catalogError } = await readCatalog(catalog.loadForSave, zylosDir);
    if (catalogError) return { ok: false, status: 503, error: catalogError };
    const allowed = catalogEfforts(catalogData, model);
    if (!allowed) return invalidModel();
    if (allowed.length ? !allowed.includes(effort) : effort !== null) {
      return { ok: false, status: 400, error: 'invalid_effort', messageKey: 'result.invalid_effort', messageParams: { values: allowed.join(', ') } };
    }
  } else {
    const allowed = catalog.effortsFor(model);
    if (effort !== null && !allowed?.includes(effort)) {
      return { ok: false, status: 400, error: 'invalid_effort', messageKey: 'result.invalid_effort',
        messageParams: { values: allowed?.join(', ') ?? '' } };
    }
  }
  const alreadySet = () => ({
    ok: false, error: 'already_set', message: `Model already set to ${model}`,
    messageKey: 'result.already_set_model', messageParams: { value: model },
  });
  if (current.model === model && (custom || !combined || current.effort === effort)) {
    log(reqId, `no-op: ${runtime} model already "${model}"`);
    return alreadySet();
  }

  let observed, readSessionMode, mode, observeRuntimeGroups, restartAfterConfigSave;
  if (body.runtime !== undefined) {
    ({ readSessionMode } = await loadCore('config.js'));
    mode = readSessionMode().mode;
    if (mode === 'single' || mode === 'multi') {
      ({ observeRuntimeGroups, restartAfterConfigSave } = await loadCore('config-restart.js'));
      observed = await observeRuntimeGroups(runtime, mode, { modelRuntime: runtime });
      if (body.confirmed !== true && (!observed.groupsComplete || observed.groups.some(group => ['restart_needed', 'unknown'].includes(group.status)))) {
        return { ok: false, status: 409, error: { code: 'CONFIRMATION_REQUIRED',
          message: 'Refresh the session list and confirm the affected sessions before saving.' },
        messageKey: 'wb.settings.modelConfirmationRequired' };
      }
    }
  }
  guard({ zylosDir });
  await migrateModelThresholds({ zylosDir });
  // Validation yields to other writes. Core reads the current file at save time.
  const { changed, previous, file, key } = await modelConfig.write(zylosDir, 'model', model, { effort });
  if (!changed) {
    log(reqId, `no-op: ${file}: ${key} already "${model}"`);
    return alreadySet();
  }
  log(reqId, `write ${file}: ${key} "${previous ?? '(unset)'}" → "${model}"`);
  if (observed) {
    const observedAt = Date.now();
    observed = await observeRuntimeGroups(runtime, mode, { modelRuntime: runtime, afterSave: true });
    let modeChanged = true;
    try { modeChanged = readSessionMode().mode !== mode; } catch { /* The save succeeded; the run cannot be safely targeted. */ }
    await restartAfterConfigSave(observed, mode, { observedAt, modeChanged, noWait: true, modelRuntime: runtime });
    waitForDashboardRestarts(observed, mode, message => log(reqId, message), { modelRuntime: runtime, loadCore });
    if (restartRejectedByUpgrade(observed)) {
      return { ok: false, error: { code: 'UPGRADE_IN_PROGRESS', message: SAVED_DURING_UPGRADE, persisted: [key] }, data: observed };
    }
  }
  return { ok: true, message: `Model changed to ${model}.`, previous, requires_restart: body.runtime === undefined, runtime,
    ...(custom && { model, session_model: editor.describe(model) }),
    ...(observed && { data: observed }), messageKey: 'result.model_changed', messageParams: { value: model, runtime } };
}

async function switchEffort(reqId, body, config, zylosDir, guard) {
  guard({ zylosDir });
  const resolved = resolveModelRuntime(body, config);
  if (!resolved) return { ok: false, error: 'INVALID_RUNTIME' };
  const { runtime, config: modelConfig, catalog } = resolved;
  const effort = body?.effort;
  const { catalogData, catalogError } = await readCatalog(catalog.loadForSave, zylosDir);
  if (catalogError) return { ok: false, status: 503, error: catalogError };
  const model = modelConfig.read(zylosDir).model ?? '';
  const valid = catalogData ? catalogEfforts(catalogData, model) : catalog.effortsFor(model);

  if (valid === null) {
    return { ok: false, error: 'unknown_model_capabilities', message: 'Effort capabilities are unknown for the configured model.', messageKey: 'result.unknown_model_capabilities' };
  }
  if (!effort || !valid.includes(effort)) {
    const values = valid.join(', ');
    return { ok: false, error: 'invalid_effort', message: `effort must be one of: ${values}`, messageKey: 'result.invalid_effort', messageParams: { values } };
  }

  guard({ zylosDir });
  const { changed, previous, file, key } = await modelConfig.write(zylosDir, 'effort', effort);
  if (!changed) {
    log(reqId, `no-op: ${file}: ${key} already "${effort}"`);
    return { ok: false, error: 'already_set', message: `Effort already set to ${effort}`, messageKey: 'result.already_set_effort', messageParams: { value: effort } };
  }
  log(reqId, `write ${file}: ${key} "${previous ?? '(unset)'}" → "${effort}"`);
  return { ok: true, message: `Effort changed to ${effort}.`, previous, requires_restart: body.runtime === undefined, runtime, messageKey: 'result.effort_changed', messageParams: { value: effort, runtime } };
}

async function setThreshold(reqId, body, config, zylosDir) {
  if (!SUPPORTED_RUNTIMES.includes(body?.runtime)) return { ok: false, error: 'INVALID_RUNTIME' };
  if (typeof body?.model !== 'string' || !body.model.trim()) return { ok: false, error: 'invalid_model', messageKey: 'result.invalid_model' };
  const value = typeof body.value === 'number' || (typeof body.value === 'string' && /^\d+$/.test(body.value.trim())) ? Number(body.value) : NaN;
  const limit = thresholdLimit({ runtime: body.runtime, context: thresholdContexts[body.runtime] });
  if (body.value === '' || !Number.isInteger(value) || value < 10 || value > limit) {
    return { ok: false, error: 'invalid_value', message: `Threshold must be between 10 and ${limit}`, messageKey: 'result.invalid_threshold', messageParams: { max: limit } };
  }
  try {
    const { assessment } = await setModelThreshold({ runtime: body.runtime, model: body.model, value, zylosDir });
    log(reqId, `threshold set: ${body.runtime}/${body.model} ${value}%`);
    return { ok: true, runtime: body.runtime, model: body.model, value,
      message: `Rotation threshold set to ${value}% of the model window`, messageKey: 'result.threshold_set', messageParams: { value },
      ...(assessment && { assessment }) };
  } catch (err) {
    return { ok: false, error: 'set_failed', message: err.message, messageKey: 'result.set_failed', messageParams: { error: err.message } };
  }
}

function setNoticeLanguage(language, zylosDir) {
  const configFile = path.join(zylosDir, '.zylos/config.json');
  try {
    updateConfigWithLock({ configFile, lockFile: `${configFile}.lock`, update: { set: { language } } });
    return { ok: true, language };
  } catch (error) {
    return { ok: false, error: 'set_failed', message: error.message };
  }
}

async function setSessionHotTtl(reqId, body, zylosDir) {
  const configFile = path.join(zylosDir, '.zylos/config.json');
  const current = readConfigStrict(configFile);
  if (current.state === 'error') throw configUnreadable(current.error);
  const effective = resolveSessionHotTtl(current.state === 'ok' ? current.config : {});
  if (effective.environment_set) {
    return { ok: false, error: 'environment_override', messageKey: 'result.hot_ttl_environment' };
  }
  if (effective.read_only) {
    return { ok: false, error: 'multi_session_required', messageKey: 'result.hot_ttl_multi_only' };
  }
  const minutes = typeof body?.minutes === 'number'
    || (typeof body?.minutes === 'string' && /^\d+$/.test(body.minutes.trim())) ? Number(body.minutes) : NaN;
  if (!Number.isSafeInteger(minutes) || minutes < HOT_TTL_MIN_MINUTES || minutes > HOT_TTL_MAX_MINUTES) {
    return { ok: false, error: 'invalid_value', messageKey: 'result.invalid_hot_ttl',
      messageParams: { min: HOT_TTL_MIN_MINUTES, max: HOT_TTL_MAX_MINUTES } };
  }
  try {
    const seconds = minutes * 60;
    updateConfigWithLock({ configFile, lockFile: `${configFile}.lock`, update: { set: { session_hot_ttl_seconds: seconds } } });
    log(reqId, `session hot TTL set: ${seconds}s`);
    return { ok: true, seconds, minutes, messageKey: 'result.hot_ttl_set', messageParams: { minutes } };
  } catch (err) {
    return { ok: false, error: 'set_failed', message: err.message, messageKey: 'result.set_failed', messageParams: { error: err.message } };
  }
}

async function selectionError(runtime, model, currentModel) {
  const entry = modelEntry(runtime, model);
  if (!entry || model === currentModel) return null;
  const version = entry.minRuntimeVersion ? (await readInstalledVersions())[runtime] : null;
  return modelSelectionError(entry, version, currentModel);
}

/** Save one runtime's dream model or effort (`null` restores its default); Core validates and builds the update. */
async function setDreamSetting(reqId, kind, body, zylosDir) {
  const runtime = CORE_RUNTIMES.get(body?.runtime);
  if (!runtime) return { ok: false, error: 'INVALID_RUNTIME' };
  if (!Object.hasOwn(body, kind)) return { ok: false, error: 'invalid_' + kind, messageKey: 'result.invalid_' + kind };
  const configFile = path.join(zylosDir, '.zylos/config.json');
  const before = readConfigStrict(configFile);
  const config = before.state === 'ok' ? before.config : {};
  const entry = kind === 'model' ? dreamModelEntry(runtime, body.model) : null;
  const installedVersion = entry?.minRuntimeVersion ? (await readInstalledVersions())[runtime.id] : null;
  let update;
  try { update = dreamSettingUpdate(runtime, kind, body[kind], { config, installedVersion }); }
  catch (err) {
    if (!err.code?.startsWith('invalid_')) throw err;
    const values = err.efforts?.join(', ') ?? '';
    return { ok: false, error: err.code, message: err.message, messageKey: 'result.' + err.code, messageParams: { values } };
  }
  try {
    updateConfigWithLock({ configFile, lockFile: `${configFile}.lock`, update });
  } catch (err) {
    return { ok: false, error: 'set_failed', message: err.message, messageKey: 'result.set_failed', messageParams: { error: err.message } };
  }
  const current = readConfigStrict(configFile);
  const dream = dreamApiSettings(current.state === 'ok' ? current.config : {}, runtime);
  log(reqId, `dream ${kind} for ${runtime.id}: ${dream[kind] ?? '(default)'}`);
  return { ok: true, runtime: runtime.id, dream, messageKey: 'result.dream_saved' };
}

/** Turn automatic dreaming on or off for the whole workspace; Core's reader decides what the saved value means. */
function setDreamEnabled(reqId, enabled, zylosDir) {
  const configFile = path.join(zylosDir, '.zylos/config.json');
  try {
    updateConfigWithLock({ configFile, lockFile: `${configFile}.lock`, update: { set: { [DREAM_ENABLED_KEY]: enabled } } });
  } catch (err) {
    return { ok: false, error: 'set_failed', message: err.message, messageKey: 'result.set_failed', messageParams: { error: err.message } };
  }
  const current = readConfigStrict(configFile);
  const saved = dreamEnabled(current.state === 'ok' ? current.config : {});
  log(reqId, `automatic dreaming ${saved ? 'on' : 'off'}`);
  return { ok: true, dream_enabled: saved, messageKey: 'result.dream_saved' };
}

/** The workspace's automatic-dreaming switch as the supervisor reads it. */
export function dreamEnabledSetting(config) {
  return dreamEnabled(config ?? {});
}

function setSandboxNewComponentsDefault(reqId, enabled, zylosDir) {
  const configFile = path.join(zylosDir, '.zylos/config.json');
  try { updateConfigWithLock({ configFile, lockFile: `${configFile}.lock`, update: { set: { sandbox_new_components_default: enabled } } }); }
  catch (err) { return { ok: false, error: 'set_failed', message: err.message, messageKey: 'result.set_failed', messageParams: { error: err.message } }; }
  const current = readConfigStrict(configFile);
  if (current.state !== 'ok') {
    const msg = current.error?.message || 'Failed to read saved configuration';
    return { ok: false, error: 'set_failed', message: msg, messageKey: 'result.set_failed', messageParams: { error: msg } };
  }
  const saved = current.config.sandbox_new_components_default === true;
  log(reqId, `new component sandbox default ${saved ? 'on' : 'off'}`);
  return { ok: true, sandbox_new_components_default: saved, messageKey: 'result.sandbox_default_saved' };
}

function dreamApiSettings(config, runtime) {
  const settings = dreamSettings(config, runtime);
  return { model: settings.configured.model, effort: settings.configured.effort,
    default_model: settings.defaults.model, default_effort: settings.defaults.effort, efforts: settings.efforts };
}

export async function getRuntimeOptions(config, installedVersion) {
  const catalog = MODEL_RUNTIMES.get(config.runtime)?.catalog;
  const catalogResult = await readCatalog(catalog?.load, config.zylosDir);
  return getActionsMeta(config, { ...catalogResult, installedVersion });
}

function modelOption(runtime, model, installedVersion) {
  const entry = modelEntry(runtime, model.id);
  return {
    ...model,
    deprecated: entry?.deprecated ?? false,
    requires_runtime_version: requiredRuntimeVersion(entry, installedVersion),
  };
}

export function getActionsMeta(config, options = {}) {
  const { catalogData, catalogError = null, installedVersion } = options ?? {};
  const runtime = config.runtime || process.env.ZYLOS_RUNTIME || DEFAULT_RUNTIME;
  const zylosDir = config.zylosDir || path.join(os.homedir(), 'zylos');
  const catalog = MODEL_RUNTIMES.get(runtime)?.catalog;
  const { model, effort: currentEffort } = instanceDefaults(runtime, zylosDir);
  const currentModel = model || null;
  const editor = catalog?.sessionModel;
  const sessionModel = editor && editor !== UNSUPPORTED ? {
    id: editor.id, label: editor.label, effort: editor.effort, current: editor.describe(currentModel),
    ...(editor.thresholdModel && { threshold_model: editor.thresholdModel }),
    ...(editor.thresholdModelDisplayName && { threshold_model_display_name: editor.thresholdModelDisplayName }),
  } : null;
  const models = (catalogData?.models ?? catalog?.models() ?? []).map(model => modelOption(runtime, model, installedVersion));
  if (catalog?.strict && currentModel && !sessionModel?.current && !models.some(model => model.id === currentModel)) {
    models.push(modelOption(runtime, { id: currentModel, display_name: currentModel }, installedVersion));
  }
  const efforts_by_model = catalogData?.effortsByModel ??
    Object.fromEntries(models.filter(() => catalog.combinedModelEffort !== true)
      .map(({ id }) => [id, catalog.effortsFor(id) ?? []]));
  if (catalog && catalog.defaultEfforts !== UNSUPPORTED) {
    efforts_by_model['*'] = [...catalog.defaultEfforts];
  }

  const windows = readModelWindows({ contexts: thresholdContexts });
  const thresholdModels = [...new Set([...models.map(item => item.id), currentModel, config.thresholdModel, sessionModel?.threshold_model].filter(Boolean))];
  const thresholdOptions = model => ({ runtime, context: thresholdContexts[runtime], model, defaultModel: currentModel, modelWindows: windows });
  const model_thresholds = Object.fromEntries(thresholdModels.map(model => [model, modelThreshold(config, thresholdOptions(model))]));
  const model_threshold_max = Object.fromEntries(thresholdModels.map(model => [model, thresholdLimit(thresholdOptions(model))]));
  const newSessionThreshold = modelThreshold(config, thresholdOptions(currentModel));

  return {
    runtime,
    current_model: currentModel,
    current_effort: currentEffort,
    models,
    efforts_by_model,
    model_thresholds,
    model_threshold_max,
    new_session_threshold: newSessionThreshold,
    session_hot_ttl: resolveSessionHotTtl(config),
    notice_language: { language: resolveNoticeLanguage(config.language),
      options: Object.entries(NOTICE_LANGUAGES).map(([code, label]) => ({ code, label })) },
    catalog_strict: catalog?.strict ?? null,
    catalog_error: catalogError,
    combined_model_effort: catalog?.combinedModelEffort === true,
    ...(sessionModel && { session_model: sessionModel }),
    dream: CORE_RUNTIMES.has(runtime) ? dreamApiSettings(config, CORE_RUNTIMES.get(runtime)) : null,
  };
}

export function instanceDefaults(runtime, zylosDir) {
  return MODEL_RUNTIMES.get(runtime)?.config.read(zylosDir) ?? { model: null, effort: null };
}

export function modelObservationMatch(runtime, observed, configured) {
  const compare = MODEL_RUNTIMES.get(runtime)?.catalog.matchesObservation;
  return typeof compare === 'function' ? compare(observed, configured) : undefined;
}
