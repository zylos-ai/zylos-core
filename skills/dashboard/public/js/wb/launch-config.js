// No imports: the conversation state and the stored composer drafts use these without the runtime catalog.

// A new conversation's AI configuration lives only in its composer until the first message: it is sent with that
// message as `launchConfig`, and Core writes it in the same transaction that stores the message. null follows the
// global defaults; { runtime } picks only the engine; { runtime, model, effort } also picks the model pair (a custom
// model is the editor's { id, selections } object, which the server encodes).

const text = value => typeof value === 'string' && value.trim() !== '';
const customModel = model => !!model && typeof model === 'object' && text(model.id) && Array.isArray(model.selections)
  && model.selections.every(item => typeof item === 'string');

/** Whether a value is a launch configuration this page can send: null, an engine, or an engine with a model pair. */
export function validLaunchConfig(value) {
  if (value === null) return true;
  // The engine itself is checked by the server against the installed adapters.
  if (!value || typeof value !== 'object' || !text(value.runtime)) return false;
  const keys = Object.keys(value);
  if (keys.length === 1) return true;
  return keys.length === 3 && 'model' in value && 'effort' in value
    && (text(value.model) || customModel(value.model)) && text(value.effort);
}

/** Two launch configurations select the same thing (the custom model's selections included). */
export function sameLaunchConfig(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * The selection after the configuration editor's changes (the same changes the editor saves for a started
 * conversation): following the global defaults clears it, an engine alone keeps no model pair, and a model pair
 * carries its engine.
 */
export function launchConfigFromChanges(current, changes) {
  let next = current ?? null;
  for (const change of changes ?? []) {
    if (change?.kind === 'runtime') {
      next = change.value === 'inherit' ? null : next?.runtime === change.value ? next : { runtime: change.value };
    } else if (change?.kind === 'model') {
      next = change.reset === true ? { runtime: change.runtime }
        : { runtime: change.runtime, model: change.model, effort: change.effort };
    }
  }
  return next;
}

/**
 * The selection in the shape the configuration editor reads for a started conversation, as if it were saved:
 * the engine override, the engine's model pair, and that pair as the only model override.
 */
export function draftConfigValue(launchConfig, { defaultRuntime } = {}) {
  const runtime = launchConfig?.runtime ?? defaultRuntime ?? null;
  const model = launchConfig?.model;
  const pair = model == null ? { runtime, mode: 'default' }
    : typeof model === 'object' ? { runtime, mode: 'override', model: model.id, effort: launchConfig.effort,
      custom: { id: model.id, selections: [...model.selections] } }
      : { runtime, mode: 'override', model, effort: launchConfig.effort };
  return {
    runtime: { ok: true, data: { desired: launchConfig ? { mode: 'override', runtime } : { mode: 'inherit' }, resolved: { runtime } } },
    model: { ok: true, data: { runtime, desired: pair } },
    modelOverrides: pair.mode === 'override' ? [pair] : [],
  };
}
