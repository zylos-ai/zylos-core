import { loadCoreModule } from '../core-modules.js';

export const { UNSUPPORTED } = await loadCoreModule('runtime/contract.js');

export const DASHBOARD_CAPABILITIES = Object.freeze({
  collector: Object.freeze({ required: false, members: Object.freeze({
    create: 'required',
    taskName: 'required',
    logName: 'required',
    eventDriven: 'required',
    sourceHealth: 'required',
    discover: 'optional',
    resolveTranscript: 'optional',
    onRegistered: 'optional',
    currentTranscript: 'optional',
    ownedFiles: 'required',
    discoverChildren: 'optional',
    flush: 'required',
    projectWeights: 'optional',
    callUsageDims: 'optional',
  }) }),
  // A HistoryParser class. Override sanitizeRecord for native fields that
  // must be excluded from both ordinary records and deferred detail views.
  history: Object.freeze({ required: false }),
  pricing: Object.freeze({ required: false, members: Object.freeze({
    id: 'required',
    defaultModelPrices: 'required',
    serviceTiers: 'optional',
    fastMode: 'optional',
    legacyKeys: 'optional',
  }) }),
  modelCatalog: Object.freeze({ required: false, members: Object.freeze({
    models: 'required',
    effortsFor: 'required',
    defaultEfforts: 'optional',
    strict: 'required',
    load: 'optional',
    // Live validation for combined overrides, independent of options discovery.
    loadForSave: 'optional',
    combinedModelEffort: 'optional',
    matchesObservation: 'optional',
    // Optional session editor: public choice and description data, plus encoding for storage.
    sessionModel: 'optional',
  }) }),
  activityVocabulary: Object.freeze({ required: false, members: Object.freeze({
    toolEvents: 'required',
    stepLabel: 'required',
    opensStep: 'optional',
    subagentLaunchTools: 'required',
    resumesCells: 'required',
    commentary: 'optional',
  }) }),
});
