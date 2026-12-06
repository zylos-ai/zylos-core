import { loadCoreModule } from '../../core-modules.js';
import { UNSUPPORTED } from '../contract.js';
import { matchesObservation } from './observation.js';
import activityVocabulary from './activity-vocabulary.js';

const { loadModelCatalog } = await loadCoreModule('runtime/agy/models.js');

export default Object.freeze({
  id: 'agy',
  collector: UNSUPPORTED,
  history: UNSUPPORTED,
  pricing: UNSUPPORTED,
  activityVocabulary,
  modelCatalog: Object.freeze({
    models: () => [],
    effortsFor: () => null,
    defaultEfforts: UNSUPPORTED,
    strict: true,
    load: loadModelCatalog,
    combinedModelEffort: true,
    matchesObservation,
  }),
});
