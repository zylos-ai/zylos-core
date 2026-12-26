/**
 * Nightly dreaming model and effort, configured per runtime in the instance configuration:
 * `memory_dream_model` and `memory_dream_effort` each map a runtime id to its value, for example
 * {"claude":"claude-opus-5-5"}. A runtime without a value uses its dream adapter's default, so
 * switching runtimes never hands one runtime's model name to another, and switching back keeps it.
 */
import { effectiveEffort, effortsFor, modelEntry, modelSelectionError } from './model-catalog.js';
import { UNSUPPORTED } from './runtime/contract.js';
import { runtimeDisplayName } from './runtime/descriptors.js';

export const DREAM_ENABLED_KEY = 'memory_dream_enabled';

export function dreamEnabled(config) {
  const value = config?.[DREAM_ENABLED_KEY];
  return value !== false && value !== 'false';
}

export const DREAM_SETTING_KEYS = Object.freeze({ model: 'memory_dream_model', effort: 'memory_dream_effort' });

function stored(config, kind, id) {
  const values = config?.[DREAM_SETTING_KEYS[kind]];
  const value = values !== null && typeof values === 'object' && !Array.isArray(values) ? values[id] : undefined;
  return typeof value === 'string' && value.trim() ? value : null;
}

function fallbackEfforts(runtime) {
  return Array.isArray(runtime.dream.fallbackEfforts) ? runtime.dream.fallbackEfforts :
    Array.isArray(runtime.launch.efforts) ? runtime.launch.efforts : [];
}

export function dreamEfforts(runtime, model = runtime.dream.defaultModel, catalog) {
  return runtime.dream.defaultEffort === UNSUPPORTED ? [] :
    [...effortsFor(runtime.id, model, fallbackEfforts(runtime), catalog)];
}

function normalizeModel(runtime, model, catalog) {
  return typeof runtime.dream.normalizeModel === 'function'
    ? runtime.dream.normalizeModel(model, catalog)
    : { model, effort: null };
}

/** Catalog entry for a submitted dream model, including supported legacy model IDs. */
export function dreamModelEntry(runtime, value, catalog) {
  if (typeof value !== 'string') return null;
  return modelEntry(runtime.id, normalizeModel(runtime, value.trim(), catalog).model, catalog);
}

/** The model and effort used by dream, with its stored configuration and defaults. */
export function dreamSettings(config, runtime, { catalog } = {}) {
  const { model: configuredModel, effort: legacyEffort } = normalizeModel(runtime, stored(config, 'model', runtime.id), catalog);
  const defaultModel = runtime.dream.defaultModel;
  const model = configuredModel ?? defaultModel;
  const efforts = dreamEfforts(runtime, model, catalog);
  const defaultEffort = efforts.length
    ? effectiveEffort(runtime.id, model, null, runtime.dream.defaultEffort, fallbackEfforts(runtime), catalog)
    : null;
  const storedEffort = stored(config, 'effort', runtime.id);
  const savedEffort = typeof runtime.dream.normalizeModel === 'function'
    ? [storedEffort, legacyEffort].find(value => efforts.includes(value)) ?? null
    : storedEffort;
  return {
    runtime: runtime.id,
    model,
    effort: efforts.includes(savedEffort) ? savedEffort : defaultEffort,
    configured: { model: configuredModel, effort: efforts.length ? savedEffort : null },
    defaults: { model: defaultModel, effort: defaultEffort },
    efforts,
  };
}

function invalid(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * The configuration update that saves one runtime's dream model or effort; `null` restores the default.
 * Throws `invalid_model` / `invalid_effort` (with `efforts`) for a value the runtime cannot use.
 */
export function dreamSettingUpdate(runtime, kind, value, { config, installedVersion, catalog } = {}) {
  if (!Object.hasOwn(DREAM_SETTING_KEYS, kind)) throw new TypeError(`unknown dream setting: ${kind}`);
  let next = value;
  if (next !== null) {
    if (typeof next !== 'string' || !next.trim() || next.includes('\0')) {
      throw invalid(`invalid_${kind}`, `${DREAM_SETTING_KEYS[kind]} must be a non-empty value`);
    }
    next = next.trim();
    const current = dreamSettings(config, runtime, { catalog }).model;
    if (kind === 'model') {
      const error = modelSelectionError(dreamModelEntry(runtime, next, catalog), installedVersion, current);
      if (error) throw invalid('invalid_model', error);
    }
    const efforts = dreamEfforts(runtime, current, catalog);
    if (kind === 'effort' && !efforts.includes(next)) {
      throw Object.assign(invalid('invalid_effort', efforts.length
        ? `${DREAM_SETTING_KEYS.effort} must be one of: ${efforts.join(', ')}`
        : `${runtimeDisplayName(runtime.id)} has no separate dream effort`), { efforts });
    }
  }
  if (typeof runtime.dream.normalizeModel === 'function') {
    const current = dreamSettings(config, runtime, { catalog });
    const selection = kind === 'model' ? normalizeModel(runtime, next, catalog) : current.configured;
    const allowed = dreamEfforts(runtime, selection.model ?? runtime.dream.defaultModel, catalog);
    const effort = kind === 'effort' ? next :
      [selection.effort, current.configured.effort].find(value => allowed.includes(value)) ?? null;
    return { merge: {
      [DREAM_SETTING_KEYS.model]: { [runtime.id]: selection.model },
      [DREAM_SETTING_KEYS.effort]: { [runtime.id]: effort },
    } };
  }
  // A leaf merge keeps the other runtimes' values within the same locked write.
  return { merge: { [DREAM_SETTING_KEYS[kind]]: { [runtime.id]: next } } };
}
