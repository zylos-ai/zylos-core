import { UNSUPPORTED } from '../contract.js';
import { loadCoreModule } from '../../core-modules.js';

const { modelsFor, effortsFor: catalogEfforts } = await loadCoreModule('model-catalog.js');
const defaultEfforts = Object.freeze(['low', 'medium', 'high']);

function models() {
  return modelsFor('claude').map(({ id, displayName }) => ({ id, display_name: displayName ?? id }));
}

function effortsFor(model) {
  return [...catalogEfforts('claude', model, defaultEfforts)];
}

export default Object.freeze({
  load: UNSUPPORTED,
  loadForSave: UNSUPPORTED,
  sessionModel: UNSUPPORTED,
  combinedModelEffort: UNSUPPORTED,
  matchesObservation: UNSUPPORTED,
  models,
  effortsFor,
  defaultEfforts,
  strict: false,
});
