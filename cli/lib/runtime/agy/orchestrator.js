import { currentModelVariants, loadReleaseCatalog, snapshotModelVariants } from './model-catalog.js';
import { customModel, efforts, modelRows, noEffort, parseModels, queryModels, queryModelsSync, splitModel, validateOverride } from './models.js';

export { customModel };
export const orchestratorPreset = 'gemini-pro-orchestrator-neon';
const prefix = customModel + ':';
const roleModels = {
  planner: new Set(['gemini-4-neon', 'gemini-4-carbon', 'claude-opus-5-5']),
  executor: new Set(['gemini-helium', 'gemini-4-hydrogen', 'gemini-4-neon', 'claude-sonnet-5-5']),
};
const roles = Object.keys(roleModels);
const snapshotLabels = new Map(snapshotModelVariants.map(({ id, label }) => [id, label]));

export function encodeOrchestrator(selections) {
  if (!Array.isArray(selections) || selections.length !== roles.length ||
      !roles.every((role, index) => selections[index] === '' || eligible(role, selections[index]))) return null;
  return prefix + selections.join(':');
}

function eligible(role, id) {
  const variant = currentModelVariants().find(variant => variant.id === id);
  return variant?.effort && roleModels[role].has(splitModel(id).model);
}

export function decodeOrchestrator(model) {
  if (typeof model !== 'string' || !model.startsWith(prefix)) return null;
  const selections = model.slice(prefix.length).split(':');
  // Saved selections keep their structure even when the directory removes a variant.
  if (selections.length !== roles.length || !roles.every((role, index) => {
    const id = selections[index];
    if (id === '') return true;
    const { model, effort } = splitModel(id);
    return roleModels[role].has(model) && efforts.includes(effort);
  })) {
    throw new Error('Invalid custom Orchestrator configuration.');
  }
  return selections;
}

export function orchestratorSettings(selections, launchOptions) {
  // Launches prefer native labels; Dashboard projections use the current catalog.
  let labels;
  if (launchOptions && selections.some(Boolean)) {
    try {
      labels = new Map(Array.from(modelRows(queryModelsSync(launchOptions)), ({ id, label }) => [id, label]));
    } catch {
      // A failed lookup falls back to catalog labels.
    }
  }
  const currentVariants = new Map(currentModelVariants().map(variant => [variant.id, variant]));
  return Object.fromEntries(roles.flatMap((role, index) => {
    const id = selections[index];
    const label = labels?.get(id) ?? currentVariants.get(id)?.label ?? snapshotLabels.get(id);
    // An unavailable historical label leaves the role unselected.
    return id && label !== undefined ? [[role, label]] : [];
  }));
}

function accountVariants(stdout) {
  const available = new Set(Array.from(modelRows(stdout), ({ id }) => id));
  if (!available.size) parseModels(stdout); // Keep the native catalog's empty-output error.
  if (!available.has(orchestratorPreset)) return null;
  return available;
}

function orchestratorChoices(available) {
  const { models } = loadReleaseCatalog();
  const currentVariants = currentModelVariants();
  return roles.map(role => ({
    role,
    models: models.filter(({ id }) => roleModels[role].has(id)).flatMap(({ id, display_name: label }) => {
      const variants = currentVariants.filter(variant => available.has(variant.id) && splitModel(variant.id).model === id)
        .sort((a, b) => efforts.indexOf(a.effort) - efforts.indexOf(b.effort));
      return variants.length ? [{ id, label, variants }] : [];
    }),
  }));
}

export async function loadOrchestratorChoices(root, options) {
  const available = accountVariants(await queryModels(root, options));
  return available ? orchestratorChoices(available) : null;
}

export function validateSessionOverride(pair, options) {
  let selections;
  try { selections = decodeOrchestrator(pair.model); }
  catch (error) { return { valid: false, message: error.message }; }
  if (!selections) return validateOverride(pair, options);
  const available = accountVariants(queryModelsSync(options));
  return pair.effort === noEffort && available && selections.every(id => !id || available.has(id))
    ? true : { valid: false, message: 'Choose custom Orchestrator variants available to this account.' };
}
