import { checkModelAvailability } from './model-availability.js';
import { UNSUPPORTED } from './runtime/contract.js';
import { getDashboardRuntime } from './runtime/index.js';
import { getActionsMeta, getRuntimeOptions } from './actions.js';
import { sendJson } from './http.js';
import { isNewerVersion } from './version-utils.js';
import { loadCoreModule } from './core-modules.js';

const { SUPPORTED_RUNTIMES } = await loadCoreModule('runtime/descriptors.js');

export const DASHBOARD_RUNTIMES = SUPPORTED_RUNTIMES;

export function runtimeVersionRecord(runtime, { installed = {}, latest = {}, unsupported = [] } = {}) {
  const current = installed[runtime] ?? null;
  if (unsupported.includes(runtime)) {
    return { installed: current, latest: null, update: null, update_check: 'unsupported' };
  }
  const available = latest[runtime] ?? null;
  return { installed: current, latest: available,
    update: current && available && isNewerVersion(available, current) ? available : null };
}

export function runtimeDefaults(zylosConfig) {
  return Object.fromEntries(DASHBOARD_RUNTIMES.map(runtime => {
    const meta = getActionsMeta({ ...zylosConfig, runtime });
    return [runtime, { model: meta.current_model, effort: meta.current_effort, combined_model_effort: meta.combined_model_effort,
      threshold: meta.new_session_threshold, model_thresholds: meta.model_thresholds,
      session_hot_ttl: meta.session_hot_ttl, dream: meta.dream,
      ...(meta.session_model && { session_model: meta.session_model }) }];
  }));
}

export async function handleRuntimeOptions(url, res, { activeRuntime, zylosConfig, zylosVersion, installedVersions }) {
  const runtime = url.searchParams.get('runtime') ?? activeRuntime;
  if (!DASHBOARD_RUNTIMES.includes(runtime)) {
    sendJson(res, 400, { error: 'INVALID_RUNTIME' }); return;
  }
  const checkModel = url.searchParams.get('check_model');
  const checkEffort = url.searchParams.get('check_effort');
  if ((checkModel === null) !== (checkEffort === null)) {
    sendJson(res, 400, { error: 'invalid_model_check' });
    return;
  }
  if (checkModel !== null) {
    const { modelCatalog } = await getDashboardRuntime(runtime);
    const model_check = await checkModelAvailability(modelCatalog, zylosConfig.zylosDir, checkModel, checkEffort);
    sendJson(res, 200, { model_check });
    return;
  }
  if (url.searchParams.get('session_model_choices') === '1') {
    const editor = (await getDashboardRuntime(runtime)).modelCatalog?.sessionModel;
    let session_model = null;
    if (editor && editor !== UNSUPPORTED) {
      const { id, label, effort } = editor;
      session_model = { id, label, effort };
      try { session_model.roles = await editor.choices(zylosConfig.zylosDir); }
      catch { session_model.error = 'catalog_unavailable'; }
    }
    sendJson(res, 200, { session_model });
    return;
  }
  const meta = await getRuntimeOptions({ ...zylosConfig, runtime, thresholdModel: url.searchParams.get('model') },
    installedVersions[runtime]);
  sendJson(res, 200, { ...meta, zylos_version: zylosVersion, runtime_cli: runtime,
    cc_version: installedVersions[runtime] ?? null });
}
