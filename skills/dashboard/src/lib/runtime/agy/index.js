import sessionModel from './session-model.js';
import collector from './collector.js';
import history from './history.js';
import pricing from './pricing.js';
import { loadCoreModule } from '../../core-modules.js';
import { UNSUPPORTED } from '../contract.js';
import { matchesObservation } from './observation.js';
import activityVocabulary from './activity-vocabulary.js';

const { loadReleaseCatalog } = await loadCoreModule('runtime/agy/model-catalog.js');
const { loadModelCatalog } = await loadCoreModule('runtime/agy/models.js');

export default Object.freeze({
  id: 'agy',
  collector,
  history,
  pricing,
  activityVocabulary,
  modelCatalog: Object.freeze({
    models: () => [],
    effortsFor: () => null,
    defaultEfforts: UNSUPPORTED,
    strict: true,
    load: loadReleaseCatalog,
    loadForSave: loadModelCatalog,
    combinedModelEffort: true,
    matchesObservation,
    sessionModel,
  }),
});
