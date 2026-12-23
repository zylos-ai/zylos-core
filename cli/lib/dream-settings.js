/**
 * Nightly dreaming model and effort, configured per runtime in the instance configuration:
 * `memory_dream_model` and `memory_dream_effort` each map a runtime id to its value, for example
 * {"claude":"claude-opus-5-5"}. A runtime without a value uses its dream adapter's default, so
 * switching runtimes never hands one runtime's model name to another, and switching back keeps it.
 */
import { effectiveEffort, effortsFor, modelEntry, modelSelectionError } from './model-catalog.js';
import { UNSUPPORTED } from './runtime/contract.js';
import { runtimeDisplayName } from './runtime/descriptors.js';

export const DREAM_SETTING_KEYS = Object.freeze({ model: 'memory_dream_model', effort: 'memory_dream_effort' });

function stored(config, kind, id) {
  const values = config?.[DREAM_SETTING_KEYS[kind]];
  const value = values !== null && typeof values === 'object' && !Array.isArray(values) ? values[id] : undefined;
  return typeof value === 'string' && value.trim() ? value : null;
}

function fallbackEfforts(runtime) {
  return Array.isArray(runtime.launch.efforts) ? runtime.launch.efforts : [];
}

export function dreamEfforts(runtime, model = runtime.dream.defaultModel, catalog) {
  return runtime.dream.defaultEffort === UNSUPPORTED ? [] :
    [...effortsFor(runtime.id, model, fallbackEfforts(runtime), catalog)];
}

/** The model and effort used by dream, with its stored configuration and defaults. */
export function dreamSettings(config, runtime, { catalog } = {}) {
  const configuredModel = stored(config, 'model', runtime.id);
  const defaultModel = runtime.dream.defaultModel;
  const model = configuredModel ?? defaultModel;
  const efforts = dreamEfforts(runtime, model, catalog);
  const defaultEffort = efforts.length
    ? effectiveEffort(runtime.id, model, null, runtime.dream.defaultEffort, fallbackEfforts(runtime), catalog)
    : null;
  const savedEffort = stored(config, 'effort', runtime.id);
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
    const current = stored(config, 'model', runtime.id) ?? runtime.dream.defaultModel;
    if (kind === 'model') {
      const error = modelSelectionError(modelEntry(runtime.id, next, catalog), installedVersion, current);
      if (error) throw invalid('invalid_model', error);
    }
    const efforts = dreamEfforts(runtime, current, catalog);
    if (kind === 'effort' && !efforts.includes(next)) {
      throw Object.assign(invalid('invalid_effort', efforts.length
        ? `${DREAM_SETTING_KEYS.effort} must be one of: ${efforts.join(', ')}`
        : `${runtimeDisplayName(runtime.id)} has no separate dream effort`), { efforts });
    }
  }
  // A leaf merge keeps the other runtimes' values within the same locked write.
  return { merge: { [DREAM_SETTING_KEYS[kind]]: { [runtime.id]: next } } };
}
