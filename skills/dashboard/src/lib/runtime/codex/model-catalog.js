import { UNSUPPORTED } from '../contract.js';
import { loadCoreModule } from '../../core-modules.js';

const { modelsFor, modelEntry } = await loadCoreModule('model-catalog.js');

export function getCodexModels() {
  return modelsFor('codex').map(({ id, displayName, efforts }) =>
    ({ id, display_name: displayName ?? id, efforts: [...efforts] }));
}

export function codexEffortsForModel(id) {
  return [...(modelEntry('codex', id)?.efforts ?? [])];
}

export default Object.freeze({
  load: UNSUPPORTED,
  loadForSave: UNSUPPORTED,
  sessionModel: UNSUPPORTED,
  combinedModelEffort: UNSUPPORTED,
  matchesObservation: UNSUPPORTED,
  models() {
    return getCodexModels().map(({ id, display_name }) => ({ id, display_name }));
  },
  effortsFor(id) {
    return modelEntry('codex', id) ? codexEffortsForModel(id) : null;
  },
  defaultEfforts: UNSUPPORTED,
  strict: true,
});
