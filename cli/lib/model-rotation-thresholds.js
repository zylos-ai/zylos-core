import os from 'node:os';
import path from 'node:path';
import { readConfigStrict, configUnreadable } from './config-store.js';
import { updateConfigWithLock } from './config-lock.js';
import { getRuntime, SUPPORTED_RUNTIMES } from './runtime/index.js';
import { UNSUPPORTED } from './runtime/contract.js';

export const LEGACY_KEYS = { claude: 'new_session_threshold', codex: 'codex_new_session_threshold' };
const object = value => value !== null && !Array.isArray(value) && typeof value === 'object';
const percent = value => {
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) value = Number(value);
  return Number.isInteger(value) && value > 0 && value <= 100 ? value : null;
};
const legacyPercent = value => {
  const parsed = Number.parseInt(value, 10);
  return parsed > 0 && parsed <= 100 ? parsed : null;
};
const cleanModel = model => typeof model === 'string' ? model.trim() : '';

export async function loadRuntimeContexts() {
  return Object.fromEntries(await Promise.all(SUPPORTED_RUNTIMES.map(async id => [id, (await getRuntime(id)).context])));
}

export function readModelWindows({ home = os.homedir(), env = process.env, contexts }) {
  return Object.fromEntries(SUPPORTED_RUNTIMES
    .filter(id => contexts[id].readModelWindows !== UNSUPPORTED)
    .map(id => [id, contexts[id].readModelWindows({ home, env })]));
}

// Threshold keys keep their window class at 1M, so entries the user stored are found as before.
const atLeast1M = value => Number(value) >= 1_000_000;
// The default counts windows above 900K as 1M, so a window reported slightly below 1M still gets the 1M default.
const above900K = value => Number(value) > 900_000;
const tableWindow = ({ runtime, context, modelWindows }, model) => context.contextWindowFor(model, modelWindows?.[runtime]);
const knownLargeWindow = (options, model) => atLeast1M(tableWindow(options, model));

function largeWindow(options, isLarge) {
  return cleanModel(options.model).toLowerCase().includes('[1m]')
    || isLarge(options.contextWindow)
    || isLarge(tableWindow(options, options.model));
}

const isLargeWindow = options => largeWindow(options, atLeast1M);

// The default follows the session's own window when the runtime reports it exactly, so a model table entry
// cannot give a smaller-window session the large-window default. Thresholds the user set are looked up as before.
function largeWindowDefault(options) {
  const measured = Number(options.contextWindow);
  return options.context.exactUsageWindow === true && measured > 0 ? above900K(measured) : largeWindow(options, above900K);
}

function requireContext({ context, runtime }) {
  if (!context) throw Object.assign(new TypeError(`Unsupported runtime: ${runtime}`), { code: 'RUNTIME_UNSUPPORTED' });
}

/** Keep the context class in keys when the runtime distinguishes window variants. */
export function modelThresholdKey(options = {}) {
  requireContext(options);
  const model = cleanModel(options.model);
  return model ? options.context.thresholdKeys.key(model, isLargeWindow(options)) : '';
}

function candidates(options) {
  const key = modelThresholdKey(options);
  if (!key) return [];
  const alias = options.context.thresholdKeys.alias(key, isLargeWindow(options));
  const launch = options.launchConfig;
  const startedModel = launch?.runtime === options.runtime ? cleanModel(launch.mode === 'override'
    ? launch.model : launch.mode === 'default' ? options.defaultModel : null) : '';
  // Settings store the launch model's own key without the observed window (e.g. `opus` for a session that runs at 1M);
  // that entry is what settings show, so it comes first. Use it only when the launch model, at the observed window,
  // is the model this session runs.
  const sameModel = startedModel && [key, alias].includes(options.context.thresholdKeys.key(startedModel, isLargeWindow(options)));
  const launchKey = sameModel ? modelThresholdKey({ ...options, model: startedModel, contextWindow: undefined }) : '';
  // Entries stored before the runtime's window table knew a model keep its plain name (e.g. `opus` before `opus[1m]`);
  // each plain name follows its own key.
  const withPlain = (candidate, name) => candidate ? [candidate, ...(knownLargeWindow(options, name) ? [name] : [])] : [];
  return [...new Set([...withPlain(launchKey, startedModel), ...withPlain(key, cleanModel(options.model))])];
}
function defaultMatches(options) {
  const { defaultModel } = options;
  if (!cleanModel(options.model) || !cleanModel(defaultModel)) return false;
  const defaultKey = modelThresholdKey({ ...options, model: defaultModel, contextWindow: undefined });
  return defaultKey === modelThresholdKey(options)
    || (options.context.thresholdKeys.isAlias(defaultModel) && candidates(options).includes(defaultKey));
}

export function thresholdLimit(options = {}) {
  requireContext(options);
  return 95;
}

export function rotationThresholdWarning(value, contextWindow, compactionTriggerTokens) {
  if (!Number.isFinite(value) || !Number.isFinite(contextWindow) || contextWindow <= 0 ||
      !Number.isFinite(compactionTriggerTokens)) return null;
  const thresholdTokens = contextWindow * value / 100;
  return thresholdTokens > compactionTriggerTokens ? {
    thresholdTokens: Math.round(thresholdTokens), compactionTriggerTokens: Math.round(compactionTriggerTokens),
  } : null;
}

async function assessModelThreshold({ runtime, context, modelWindows, key, value, config, zylosDir, env,
  readSessionStates }) {
  if (typeof context.compactionTriggerTokens !== 'function') return undefined;
  let samples;
  try {
    if (!readSessionStates) {
      const { createSessionReader } = await import('./session-state-reader-async.js');
      readSessionStates = createSessionReader({ env: { ...env, ZYLOS_DIR: zylosDir } }).readSessionStates;
    }
    samples = await readSessionStates([], { freshnessMs: 5000, usageFreshnessMs: Infinity, includeAllLive: true });
  } catch {
    // Saving remains available when no live sample can be established.
    return { status: 'unknown' };
  }
  let observed = false;
  const defaultModel = typeof context.readDefaultModel === 'function' ? context.readDefaultModel({ zylosDir }) : null;
  for (const { identity, target, usage } of samples.values()) {
    if (identity.runtime !== runtime || !usage.valid) continue;
    const facts = context.usageFacts(usage.value);
    if (!cleanModel(facts.model) || !facts.contextWindow) continue;
    const sampleOptions = { runtime, context, modelWindows, ...facts, launchConfig: target.launchConfig, defaultModel };
    const selected = configuredThreshold(config, sampleOptions);
    if (selected?.key !== key || selected.value !== value) continue;
    const trigger = context.compactionTriggerTokens(usage.value);
    if (!Number.isFinite(trigger)) continue;
    observed = true;
    const warning = rotationThresholdWarning(value, facts.contextWindow, trigger);
    if (warning) return { status: 'above_trigger', ...warning };
  }
  return { status: observed ? 'within_trigger' : 'unknown' };
}

function configuredThreshold(config, options) {
  const runtimeMap = config.model_rotation_thresholds?.[options.runtime];
  if (object(runtimeMap)) {
    for (const key of candidates(options)) {
      const value = Object.hasOwn(runtimeMap, key) ? percent(runtimeMap[key]) : null;
      if (value !== null) return { key, value };
    }
  } else if (defaultMatches(options)) {
    const value = legacyPercent(config[LEGACY_KEYS[options.runtime]]);
    if (value !== null) return { key: LEGACY_KEYS[options.runtime], value };
  }
  return null;
}

/** Pure policy shared by settings, session displays and the Supervisor. */
export function modelThreshold(config = {}, options = {}) {
  if (!options.context) return null;
  return configuredThreshold(config, options)?.value ?? (largeWindowDefault(options) ? 20 : 75);
}

export function readDefaultModels({ zylosDir = process.env.ZYLOS_DIR || path.join(os.homedir(), 'zylos'), contexts }) {
  return Object.fromEntries(SUPPORTED_RUNTIMES
    .filter(id => contexts[id].readDefaultModel !== UNSUPPORTED)
    .map(id => [id, contexts[id].readDefaultModel({ zylosDir })]));
}

function configPath(zylosDir) { return path.join(zylosDir, '.zylos/config.json'); }
function loadConfig(file) {
  const result = readConfigStrict(file);
  if (result.state === 'error') throw configUnreadable(result.error);
  return result.state === 'ok' ? result.config : {};
}
function writer(zylosDir, updateConfig) {
  const configFile = configPath(zylosDir);
  const options = { configFile, lockFile: `${configFile}.lock`, waitMs: 2000 };
  return update => updateConfig ? updateConfig(update, options) : updateConfigWithLock({ ...options, update });
}

/** Pin legacy values to the native defaults once; retain old scalar keys for old readers. */
export async function migrateModelThresholds({
  zylosDir = process.env.ZYLOS_DIR || path.join(os.homedir(), 'zylos'),
  defaultModels,
  config,
  updateConfig,
} = {}) {
  defaultModels ??= readDefaultModels({ zylosDir, contexts: await loadRuntimeContexts() });
  if (config === undefined) config = loadConfig(configPath(zylosDir));
  const thresholds = {};
  for (const runtime of ['claude', 'codex']) {
    const model = cleanModel(defaultModels[runtime]);
    if (!model || object(config.model_rotation_thresholds?.[runtime])) continue;
    const value = legacyPercent(config[LEGACY_KEYS[runtime]]);
    if (value === null) continue;
    thresholds[runtime] = { [model]: value };
  }
  if (!Object.keys(thresholds).length) return { changed: false, written: [], skipped: [], config };
  return writer(zylosDir, updateConfig)({ mergeIfAbsent: { model_rotation_thresholds: thresholds } });
}

export async function setModelThreshold({
  runtime, model, value, contextWindow,
  zylosDir = process.env.ZYLOS_DIR || path.join(os.homedir(), 'zylos'),
  home = os.homedir(), env = process.env, modelWindows, updateConfig, readSessionStates,
} = {}) {
  if (!SUPPORTED_RUNTIMES.includes(runtime) || !cleanModel(model)) {
    throw Object.assign(new TypeError('runtime and model are required'), { code: 'INVALID_MODEL_THRESHOLD' });
  }
  const contexts = await loadRuntimeContexts();
  modelWindows ??= readModelWindows({ home, env, contexts });
  const options = { runtime, context: contexts[runtime], model, contextWindow, modelWindows };
  const parsed = percent(value);
  if (parsed === null || parsed < 10 || parsed > thresholdLimit(options)) {
    throw Object.assign(new RangeError(`threshold must be an integer from 10 to ${thresholdLimit(options)}`), { code: 'INVALID_MODEL_THRESHOLD' });
  }
  // Pin both legacy engine defaults before the first per-model write.
  await migrateModelThresholds({ zylosDir, updateConfig });
  const key = modelThresholdKey(options);
  const result = await writer(zylosDir, updateConfig)({ merge: { model_rotation_thresholds: { [runtime]: { [key]: parsed } } } });
  const assessment = await assessModelThreshold({ ...options, key, value: parsed, config: result.config, zylosDir, env, readSessionStates });
  return assessment ? { ...result, assessment } : result;
}
