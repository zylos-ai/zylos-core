import { loadCoreModule } from '../../core-modules.js';

const { noEffort } = await loadCoreModule('runtime/agy/models.js');
const { currentModelVariants } = await loadCoreModule('runtime/agy/model-catalog.js');
const { customModel, decodeOrchestrator, encodeOrchestrator, loadOrchestratorChoices, orchestratorPreset, orchestratorSettings } =
  await loadCoreModule('runtime/agy/orchestrator.js');

const label = 'wb.config.customOrchestrator';

export default Object.freeze({
  id: customModel,
  label,
  effort: noEffort,
  thresholdModel: orchestratorPreset,
  get thresholdModelDisplayName() { return currentModelVariants().find(({ id }) => id === orchestratorPreset)?.label; },
  async choices(root) {
    const choices = await loadOrchestratorChoices(root);
    return choices?.map(({ role, models }) => ({ label: 'wb.config.' + role, models })) ?? null;
  },
  encode(model) {
    return model?.id === customModel ? encodeOrchestrator(model.selections) : null;
  },
  describe(model) {
    try {
      const selections = decodeOrchestrator(model);
      if (!selections) return null;
      const settings = orchestratorSettings(selections);
      return { id: customModel, label, selections, labels: [settings.planner ?? null, settings.executor ?? null] };
    } catch { return null; }
  },
});
