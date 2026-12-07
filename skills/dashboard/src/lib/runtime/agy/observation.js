import { loadCoreModule } from '../../core-modules.js';

const { observedModelId, splitModel } = await loadCoreModule('runtime/agy/models.js');

const { decodeOrchestrator } = await loadCoreModule('runtime/agy/orchestrator.js');

export function matchesObservation(observed, configured) {
  if (!configured?.model) return undefined;
  // The sampled model is a preset, with no planner or executor details.
  try { if (decodeOrchestrator(configured.model)) return null; }
  catch { return null; }
  if (typeof observed?.model !== 'string' || !observed.model.trim()) return null;
  const { model, effort: embedded } = splitModel(observedModelId(observed.model));
  const expectedEffort = configured.effort === 'not_applicable' ? null : configured.effort ?? null;
  const sampledEffort = typeof observed.effort === 'string' ? observed.effort.toLowerCase() : null;
  const effort = sampledEffort || embedded || null;
  if (model !== observedModelId(configured.model)) return false;
  if (expectedEffort && !effort) return null;
  if (embedded && sampledEffort && embedded !== effort) return false;
  return effort === expectedEffort;
}
