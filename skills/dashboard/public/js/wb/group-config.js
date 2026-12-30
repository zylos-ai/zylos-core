import { renderModelRole } from './group-model-role.js';
import { SUPPORTED_RUNTIMES, runtimesWith } from '../../runtime-descriptors.js';
import { groupDetailPath } from './group-data.js';
import { CREDENTIAL_ID } from './dashboard-routes.js';
import { element, icon, runtimeName } from './plain-text.js';
import { credentialName } from './draft-launch-config.js';
import { catalogMessage, effortAfterModelChange, mismatchText, modelEfforts, NO_MODEL_EFFORT, visibleEffort } from '../runtime-ui.js';

export function responseError(value, fallback = 'request_failed') {
  const error = value?.error;
  return typeof error === 'string' ? error : [...new Set([error?.code, error?.message].filter(Boolean))].join(' · ') || fallback;
}

export async function fetchJson(fetch, path, options = {}) {
  const response = await fetch(path, options);
  let value;
  try { value = await response.json(); }
  catch { throw Object.assign(new Error('non_json'), { unknown: true }); }
  if (!response.ok) throw Object.assign(new Error(responseError(value)), { body: value, status: response.status });
  return value;
}

// running is null without a comparison: a pre-migration instance (sessionMode null) uses its
// baseline; a model pair for another runtime is kept; in native single only Origin runs, so
// other groups show the configuration they will use after switching back to multi.
// runtimeInfo comes from the group detail read after the save: a run started with the saved
// override can still report another model, so "applied" alone does not prove what runs.
export function runningText(data, kind, t = key => key, { runtimeInfo = null } = {}) {
  if (data?.running == null && data?.sessionMode === null) return t('wb.config.single');
  if (data?.running == null && kind === 'model' && data?.runtime !== data?.resolved?.runtime) return t('wb.config.otherRuntime');
  if (data?.running == null && data?.sessionMode === 'single' && data?.sessionGroup !== 'origin') {
    const resolved = data?.resolved;
    const config = [runtimeName(resolved?.runtime), resolved?.model, visibleEffort(resolved?.effort)].filter(Boolean).join(' · ');
    return t('wb.config.afterMulti', { config });
  }
  const running = data?.running;
  if (running?.status === 'unknown') return t('wb.config.unknown', { reason: running.reason ?? '' });
  if (running?.status === 'applied' && runtimeInfo?.runtime === (data?.resolved?.runtime ?? data?.runtime)) {
    const mismatch = mismatchText(runtimeInfo, t);
    if (mismatch) return mismatch;
  }
  return t('wb.config.' + ({ not_running: 'nextStart', pending: 'pending', applied: 'applied' }[running?.status] ?? 'resultUnknown'));
}

function restartText(restart, t) {
  if (restart.status === 'accepted') return t('wb.actions.accepted');
  const key = restart.status === 'unknown' ? 'wb.actions.unknown' : 'wb.actions.notSubmitted';
  return t(key) + (restart.reason ? ' · ' + restart.reason : '');
}

export function validConfigChange(change) {
  if (change?.kind === 'credential') {
    return SUPPORTED_RUNTIMES.includes(change.runtime) &&
      (change.credentialId === null || (typeof change.credentialId === 'string' && CREDENTIAL_ID.test(change.credentialId)));
  }
  return change?.kind === 'runtime' ? ['inherit', ...SUPPORTED_RUNTIMES].includes(change.value)
    : change?.kind === 'model' && runtimesWith('modelOverride').includes(change.runtime) &&
      (change.reset === true || ((typeof change.model === 'string' && change.model.trim() !== '' ||
        typeof change.model?.id === 'string' && Array.isArray(change.model.selections)) &&
        typeof change.effort === 'string' && change.effort.trim() !== ''));
}

export function createGroupConfig({ key, request, onChange = () => {}, t = key => key, active = () => true }) {
  const state = { value: null, runtimeInfo: null, modelCheck: null, result: '', restartResult: '', error: null, busy: false, meta: {} };
  const publish = () => { if (active()) onChange(state); };
  // Catalog metadata is cached per editor opening: the default model can change on the AI settings page meanwhile.
  let thresholdRequests = new Set();
  let confirming = false;
  async function loadThreshold(runtime, model) {
    if (!model || !SUPPORTED_RUNTIMES.includes(runtime) || state.meta[runtime]?.combined_model_effort ||
        Number.isFinite(state.meta[runtime]?.model_thresholds?.[model])) return;
    const id = runtime + ':' + model;
    if (thresholdRequests.has(id)) return;
    thresholdRequests.add(id);
    const cache = state.meta;
    try {
      const value = await request('/api/instance/runtime-options?' + new URLSearchParams({ runtime, model }));
      if (!active() || state.meta !== cache || !value?.model_thresholds) return;
      // Take only the thresholds into a loaded catalog: the rest of this reply, the default model included,
      // can predate a catalog reload.
      const current = state.meta[runtime];
      if (!current) return;
      state.meta[runtime] = { ...current, model_thresholds: { ...current.model_thresholds, ...value.model_thresholds } };
      publish();
    } catch { /* Keep the threshold explicitly unknown until the editor is opened again. */ }
  }
  // The editor accepts a typed model when the catalog is unavailable.
  async function loadMeta(runtime, { retry = false } = {}) {
    if (!SUPPORTED_RUNTIMES.includes(runtime) || (runtime in state.meta && !retry)) return state.meta[runtime];
    state.meta[runtime] = undefined;
    const cache = state.meta;
    let value = null;
    try { value = await request('/api/instance/runtime-options?runtime=' + runtime); }
    catch { value = { models: [], catalog_error: { code: 'command_failed' } }; }
    if (!active() || state.meta !== cache) return null;
    state.meta[runtime] = Array.isArray(value?.models) ? value : null;
    publish();
    return state.meta[runtime];
  }
  // Separate from loadMeta: the live catalog can take seconds and must not lock the model field.
  // A reply for another runtime, model, effort or editor opening is dropped.
  // No model means the target has nothing to check: forget any earlier check so its late reply is dropped too.
  async function checkModel(runtime, model, effort, { retry = false } = {}) {
    if (!model) { state.modelCheck = null; return; }
    const id = JSON.stringify([runtime, model, effort]);
    if (!retry && state.modelCheck?.id === id) return;
    const pending = { id, pending: true };
    state.modelCheck = pending;
    if (retry) publish();
    let check;
    try {
      // The server requires both check parameters together.
      const params = new URLSearchParams({ runtime, check_model: model, check_effort: effort ?? '' });
      check = (await request('/api/instance/runtime-options?' + params))?.model_check;
    } catch { check = null; }
    if (state.modelCheck !== pending || !active()) return;
    state.modelCheck = check ? { id, available: check.available ?? null, catalog_error: check.catalog_error ?? null }
      : { id, available: null, catalog_error: { code: 'command_failed' } };
    publish();
  }
  // The instance credential list names each engine's credentials and its default; read once per editor opening.
  // A failed read (a key without instance.read, for one) leaves the row to the detail's own options. Each read has
  // its own ticket, and closing the editor drops it, so a reply from an earlier opening is never taken for this one.
  let credentialsRequest = null;
  async function loadCredentials() {
    if (state.credentials !== undefined) return state.credentials;
    const ticket = {};
    credentialsRequest = ticket;
    state.credentials = null;
    let list = null;
    try {
      const value = await request('/api/instance/credentials');
      list = Array.isArray(value?.items) ? value.items : null;
    } catch { list = null; }
    if (!active() || credentialsRequest !== ticket) return state.credentials;
    credentialsRequest = null;
    state.credentials = list;
    if (list) publish();
    return list;
  }
  async function loadCustom(runtime) {
    const pending = { runtime };
    state.custom = pending;
    const params = new URLSearchParams({ runtime, session_model_choices: '1' });
    let editor;
    try { editor = (await request('/api/instance/runtime-options?' + params)).session_model; }
    catch { editor = null; }
    if (state.custom !== pending || !active()) return;
    pending.roles = editor?.roles;
    pending.error = !editor || Boolean(editor.error);
    publish();
  }
  async function load(detail) {
    detail ??= await request(groupDetailPath(key, 'config'));
    const value = detail.config;
    if (active()) {
      state.value = value;
      state.runtimeInfo = detail.runtimeInfo ?? null;
      state.error = detail.configError ? responseError({ error: detail.configError }) : value == null ? t('wb.readFailed')
        : value.runtime?.ok === false ? responseError(value.runtime) : value.model?.ok === false ? responseError(value.model) : null;
      publish();
    }
    return value;
  }
  async function refreshDetail() {
    try {
      const detail = await request(groupDetailPath(key, 'config'));
      if (active() && detail?.config) {
        state.value = detail.config;
        state.runtimeInfo = detail.runtimeInfo ?? null;
      } else if (active()) state.runtimeInfo = null;
    } catch {
      // Keep rememberWrite baseline if canonical readback fails; the old run report may predate the save.
      if (active()) state.runtimeInfo = null;
    }
  }
  return {
    key, state, load, loadMeta, loadThreshold, loadCustom, loadCredentials, checkModel, redraw: publish,
    closeCustom() { state.custom = null; },
    // Closing the editor also forgets the saved-model check, the catalog and the credential list; field edits only
    // close the custom roles.
    closeEditor() {
      state.custom = null; state.modelCheck = null; state.meta = {}; state.credentials = undefined; credentialsRequest = null;
      thresholdRequests = new Set();
    },
    async save(changes, { confirm } = {}) {
      if (!active() || confirming || state.busy || !changes.length) return;
      if (!changes.every(validConfigChange)) {
        state.error = t('wb.config.pairRequired');
        publish();
        return;
      }
      if (confirm) {
        confirming = true;
        try {
          if (!await confirm() || !active()) return;
        } finally { confirming = false; }
      }
      state.busy = true;
      state.error = null;
      state.result = '';
      state.restartResult = '';
      publish();
      let needsRefresh = false, summary = null;
      try {
        let last;
        for (const change of changes) {
          let result;
          try {
            result = await request(`/api/groups/${encodeURIComponent(key)}/config`, {
              method: 'PUT', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(confirm ? { ...change, confirmed: true } : change),
            });
          } catch (error) {
            if (error.name === 'AbortError' || !active()) return;
            result = error.body ?? { unknown: true };
          }
          if (!active()) return;
          const setting = t(change.kind === 'runtime' ? 'wb.term.runtime' : change.kind === 'credential' ? 'wb.cred.setting' : 'wb.config.model');
          const unknown = result?.unknown === true || typeof result?.ok !== 'boolean';
          if (unknown) {
            // Check the saved settings once after a lost reply, with no second write.
            needsRefresh = false;
            try { await load(); } catch { /* Keep the previously confirmed settings visible. */ }
            if (active()) state.error = t('wb.config.saveUncertain', { setting });
            return;
          }
          if (result.ok !== true) {
            if (result.error?.code === 'SESSION_STARTING') {
              const reason = result.error.reason === 'starting' ? 'sessionStarting'
                : result.error.stateUnverified ? 'sessionUnverified' : 'sessionChanged';
              state.error = t('wb.config.' + reason, { setting, group: result.error.sessionGroup ?? key });
            } else {
              state.error = t('wb.config.saveFailed', { setting, reason: responseError(result) });
            }
            return;
          }

          const data = result.data ?? result;
          if (data.restart) state.restartResult = restartText(data.restart, t);
          last = { data, kind: change.kind };
          rememberWrite(state, change, result);
          needsRefresh = true;
          state.result = t(change.kind === 'model' ? 'wb.config.modelSaved' : change.kind === 'credential' ? 'wb.cred.saved'
            : change.value === 'inherit' ? 'wb.config.followGlobalSaved' : 'wb.config.runtimeSaved');
          // If the effective engine changed elsewhere, Core may report a
          // restart on the first write. Leave the remaining draft for review.
          if (data.restart && change !== changes.at(-1)) return;
        }

        state.draft = {};
        const followsGlobal = changes.some(change => change.kind === 'runtime' && change.value === 'inherit');
        const saved = t(followsGlobal ? 'wb.config.followGlobalSaved' : 'wb.config.saved');
        state.result = saved;
        // The running-state summary describes engine and model reads; a credential reply has no such fields.
        if (!state.restartResult && last?.kind !== 'credential') summary = last;
      } finally {
        if (needsRefresh && active()) {
          state.modelCheck = null;
          await refreshDetail();
        }
        if (summary && active()) state.result += ' · ' + runningText(summary.data, summary.kind, t, { runtimeInfo: state.runtimeInfo });
        if (active()) { state.busy = false; publish(); }
      }
    },
  };
}

// Keep each successful write as the editor's baseline, including when the next write fails.
function rememberWrite(state, change, result) {
  if (change.kind === 'credential') {
    // The detail read after the save brings the resolved and running credential.
    const configured = result.data?.desired?.credential;
    if (state.value?.credential) {
      state.value = { ...state.value, credential: { ...state.value.credential,
        configured: configured === undefined ? change.credentialId : configured } };
    }
    return;
  }
  const desired = result.data?.desired ?? (change.kind === 'runtime'
    ? (change.value === 'inherit' ? { mode: 'inherit' } : { mode: 'override', runtime: change.value })
    : { runtime: change.runtime, mode: change.reset ? 'default' : 'override', model: change.model, effort: change.effort });
  const envelope = { ...result, data: { ...result.data, desired } };
  state.value = { ...state.value, [change.kind]: envelope };
  if (change.kind === 'runtime' && change.value === 'inherit') {
    const resolvedRuntime = result.data?.resolved?.runtime ?? state.value?.model?.data?.runtime;
    if (state.value?.model?.data) {
      state.value.model = {
        ...state.value.model,
        data: {
          runtime: resolvedRuntime,
          desired: { runtime: resolvedRuntime, mode: 'default' },
          ...(result.data?.resolved ? { resolved: result.data.resolved } : {}),
          ...(result.data?.running !== undefined ? { running: result.data.running } : {}),
          ...(result.data?.sessionMode !== undefined ? { sessionMode: result.data.sessionMode } : {}),
          ...(result.data?.sessionGroup !== undefined ? { sessionGroup: result.data.sessionGroup } : {}),
        },
      };
    }
    if (Array.isArray(state.value.modelOverrides)) state.value.modelOverrides = [];
  } else if (change.kind === 'model') {
    if (!change.reset && state.value?.runtime?.data && state.value.runtime.data.desired?.mode !== 'override') {
      state.value.runtime = {
        ...state.value.runtime,
        data: {
          ...state.value.runtime.data,
          desired: { mode: 'override', runtime: change.runtime },
          ...(result.data?.resolved ? { resolved: result.data.resolved } : {}),
        },
      };
    }
    if (Array.isArray(state.value.modelOverrides)) {
      const overrides = state.value.modelOverrides.filter(item => item.runtime !== change.runtime);
      if (desired.mode === 'override') overrides.push(desired);
      state.value.modelOverrides = overrides;
    }
  }
}

export function configSummary(value) {
  const runtime = value?.runtime?.data?.resolved;
  if (!runtime) return '';
  return [runtime.runtime, runtime.model, visibleEffort(runtime.effort)].filter(Boolean).join(' · ');
}

function modelChoices(meta, current) {
  const list = (meta?.models ?? []).map(item => ({ value: item.id, label: item.display_name ?? item.id }));
  if (current && !list.some(item => item.value === current)) list.unshift({ value: current, label: current });
  return list;
}
export function effortChoices(meta, model, current) {
  const listed = modelEfforts(meta, model);
  if (meta?.combined_model_effort) return listed ?? (visibleEffort(current) ? [current] : []);
  const list = listed?.length ? [...listed] : ['low', 'medium', 'high'];
  if (current && !list.includes(current)) list.push(current);
  return list;
}

function savedPair(value, runtime) {
  if (runtimesWith('modelOverride', 'unsupported').includes(runtime)) return { model: '', effort: '' };
  const envelope = value?.model;
  const data = envelope?.data;
  const hasCurrentPair = envelope?.ok !== false && (data?.runtime ?? data?.desired?.runtime) === runtime && Boolean(runtime);
  const pair = hasCurrentPair ? (data.desired?.mode === 'override' ? data.desired : null)
    : value?.modelOverrides?.find(item => item.runtime === runtime);
  if (!hasCurrentPair && !Array.isArray(value?.modelOverrides)) return null;
  // stored keeps the raw saved value: for a custom model, model is the editor id instead.
  return { model: pair?.custom?.id ?? pair?.model ?? '', stored: pair?.model ?? '', effort: pair?.effort ?? '', custom: pair?.custom };
}

export function renderGroupConfig(root, controller, { document = root.ownerDocument, t = key => key, writable = true,
  defaultRuntime, rotationThreshold = null, onSave = controller.save, onCancel = () => {},
  notFound = [], onRecheck = async () => {}, saveLabel = 'wb.config.save', pinModel = true, cancelFirst = false } = {}) {
  const { state } = controller;
  state.draft ??= {};
  const engine = state.value?.runtime;
  const ready = Boolean(engine?.data && engine.ok !== false);
  const locked = !writable || state.busy || !ready;
  const option = (value, label = value) => { const node = element(document, 'option', label); node.value = value; return node; };
  const select = (label, choices, value) => {
    const node = element(document, 'select', undefined, 'wb-input wb-select');
    node.setAttribute('aria-label', label);
    for (const item of choices) node.append(option(item.value ?? item, item.label ?? item));
    node.value = value;
    return node;
  };
  const field = (label, control) => {
    const wrapper = element(document, 'label', undefined, 'wb-cfg-field');
    wrapper.append(element(document, 'span', label, 'wb-cfg-label'));
    if (control.tagName === 'SELECT') {
      const selectWrap = element(document, 'span', undefined, 'wb-select-wrap');
      selectWrap.append(control, icon(document, 'chev', 'xs'));
      wrapper.append(selectWrap);
    } else {
      wrapper.append(control);
    }
    return wrapper;
  };
  const savedRuntimeOverride = engine?.data?.desired?.mode === 'override' ? engine.data.desired.runtime : null;
  const savedHasModelOverride = state.value?.model?.data?.desired?.mode === 'override' || Boolean(state.value?.modelOverrides?.length);
  const savedFollowGlobal = !savedRuntimeOverride && !savedHasModelOverride;
  const resolved = engine?.data?.resolved?.runtime;
  const globalRuntime = defaultRuntime ?? (!savedRuntimeOverride ? resolved : null) ?? resolved ?? SUPPORTED_RUNTIMES[0];
  let followGlobal = state.draft.followGlobal ?? savedFollowGlobal;
  // An on/off choice: a switch with its label in front, as on the other settings pages.
  const followCheckbox = element(document, 'input', undefined, 'wb-switch');
  followCheckbox.type = 'checkbox';
  followCheckbox.setAttribute('role', 'switch');
  followCheckbox.checked = followGlobal;
  followCheckbox.disabled = locked;
  const followLabelEl = element(document, 'label', undefined, 'wb-cfg-follow');
  followLabelEl.append(element(document, 'span', t('wb.config.followGlobal')), followCheckbox);
  const runtimeLabel = t('wb.term.runtime');
  const runtimeValue = followGlobal ? globalRuntime : (state.draft.runtime ?? savedRuntimeOverride ?? resolved ?? globalRuntime);
  const runtime = select(runtimeLabel, SUPPORTED_RUNTIMES.map(value => ({
    value, label: runtimeName(value),
  })), runtimeValue);
  const blocked = !followGlobal && notFound.includes(runtime.value) && runtime.value !== savedRuntimeOverride;
  runtime.disabled = locked;
  const target = runtime.value;
  const supportsModelOverride = !runtimesWith('modelOverride', 'unsupported').includes(target);
  const start = savedPair(state.value, target);
  const meta = state.meta[target];
  const modelLabel = t('wb.config.model');
  const effortLabel = t('wb.term.effort');
  const pairLocked = locked || !supportsModelOverride || start == null;
  const draft = state.draft.modelRuntime === target ? state.draft : {};
  const manualModel = start != null && supportsModelOverride && meta != null &&
    !meta.combined_model_effort && !meta.catalog_error && !meta.models?.length;
  const editor = meta?.session_model;
  const globalCustom = editor?.current?.id ? editor.current : null;
  const defaultModel = globalCustom?.id ?? (typeof meta?.current_model === 'string' && meta.current_model.trim() ? meta.current_model.trim() : '');
  const defaultEffort = globalCustom ? editor.effort
    : defaultModel && modelEfforts(meta, defaultModel)?.length === 0 ? NO_MODEL_EFFORT
    : (visibleEffort(meta?.current_effort) ?? '');
  const defaultSelections = globalCustom ? [...globalCustom.selections] : null;
  const baselineModel = start?.model || defaultModel;
  const baselineEffort = start?.model ? (start.effort ?? '') : defaultEffort;
  const baselineSelections = start?.custom?.selections ?? (start?.model ? null : defaultSelections);
  const allowCustomDefault = Boolean(defaultModel && defaultModel !== editor?.id && meta && !meta.catalog_error && !meta.catalog_strict && !meta.combined_model_effort);
  const modelValue = followGlobal ? defaultModel : (draft.model ?? baselineModel);
  const choicesList = modelChoices(!supportsModelOverride ? null : meta, modelValue === editor?.id ? null : modelValue);
  if (supportsModelOverride && !manualModel && allowCustomDefault && !choicesList.some(item => item.value === defaultModel)) {
    choicesList.unshift({ value: defaultModel, label: defaultModel });
  }
  const modelOptions = [
    ...(!choicesList.length && !editor ? [{ value: '', label: t('wb.unknown') }] : []),
    ...choicesList,
    ...(editor ? [{ value: editor.id, label: t(editor.label) }] : []),
  ];
  const model = manualModel ? element(document, 'input') : select(modelLabel, modelOptions, modelValue);
  if (manualModel) {
    model.type = 'text';
    model.value = modelValue;
    model.placeholder = t('wb.config.followGlobal');
    model.setAttribute('aria-label', modelLabel);
  }
  model.disabled = pairLocked || meta === undefined || Boolean(meta?.catalog_error);
  const modelId = () => model.value.trim() ? model.value : '';
  const effort = select(effortLabel, [], '');
  const effortField = field(effortLabel, effort);
  const noEffort = () => Boolean(modelId() && modelEfforts(meta, modelId())?.length === 0);
  const customSelected = () => Boolean(editor && modelId() === editor.id);
  const effortValue = () => customSelected() ? editor.effort : modelId() && noEffort() ? NO_MODEL_EFFORT : effort.value;
  const setEffort = value => {
    const selected = modelId();
    const hiddenNoEffort = noEffort();
    const displayValue = visibleEffort(value) ?? '';
    const choices = selected && !hiddenNoEffort ? effortChoices(meta, selected, displayValue) : [];
    const current = choices.includes(displayValue) ? displayValue : (choices.includes(defaultEffort) ? defaultEffort : '');
    const options = [
      ...(!current ? [option('', t('wb.config.pickEffort'))] : []),
      ...choices.map(item => option(item)),
    ];
    effort.replaceChildren(...options);
    effort.value = current;
    effortField.hidden = Boolean(customSelected() || hiddenNoEffort || value === NO_MODEL_EFFORT);
    effort.disabled = model.disabled || !selected || hiddenNoEffort;
  };
  setEffort(followGlobal ? defaultEffort : (draft.effort ?? baselineEffort));
  if (ready && supportsModelOverride) void controller.loadMeta(target);
  // With no saved override model, the saved configuration runs the default model of its saved runtime.
  // Check that default with the values the AI settings page checks. Draft edits do not change it.
  // The override list alone cannot confirm the default: it can be readable while the group's model read failed.
  const followsDefaultModel = ready && supportsModelOverride && start != null && !start.stored &&
    state.value?.model?.ok === true && target === (savedRuntimeOverride ?? resolved);
  const savedDefault = followsDefaultModel && typeof meta?.current_model === 'string' && meta.current_model
    ? { model: meta.current_model, effort: meta.current_effort ?? NO_MODEL_EFFORT } : null;
  const checked = ready && supportsModelOverride && start?.stored ? { model: start.stored, effort: start.effort } : savedDefault;
  const checkId = checked && JSON.stringify([target, checked.model, checked.effort]);
  // While the catalog loads the default is unknown: it is checked once the catalog arrives.
  void controller.checkModel(target, checked?.model, checked?.effort);
  const check = checkId && state.modelCheck?.id === checkId ? state.modelCheck : null;
  const recheck = () => void controller.checkModel(target, checked.model, checked.effort, { retry: true });

  const threshold = element(document, 'p', '', 'wb-note wb-cfg-threshold');
  threshold.setAttribute('aria-live', 'polite');
  const showThreshold = () => {
    const selected = modelId() || meta?.current_model;
    const value = selected ? state.meta[target]?.model_thresholds?.[selected] : target === resolved ? rotationThreshold : null;
    threshold.textContent = Number.isFinite(value) ? t('wb.config.modelThreshold', { value }) : t('wb.config.modelThresholdUnknown');
    if (selected && !Number.isFinite(value) && meta) void controller.loadThreshold(target, selected);
  };
  if (supportsModelOverride && !customSelected()) showThreshold();

  const custom = state.custom?.runtime === target ? state.custom : null;
  const rawSelections = followGlobal ? (defaultSelections ?? ['', '']) : (draft.selections ?? baselineSelections ?? ['', '']);
  const selections = custom?.roles ? custom.roles.map((_, index) => rawSelections[index] ?? '') : [...rawSelections];
  if (customSelected() && !custom && !locked) void controller.loadCustom(target);
  const validSelections = () => Boolean(custom?.roles?.length) && custom.roles.every(({ models }, index) =>
    !selections[index] || models.some(({ variants }) => variants.some(({ id }) => id === selections[index])));
  const customChanged = () => validSelections() && (!baselineSelections || selections.some((id, index) => id !== (baselineSelections[index] ?? '')));

  // Engine credential. The saved choice is known for the engine the detail read (a new conversation: its
  // own selection, none for another engine); for another engine of a started group it is saved after the engine.
  const credentialData = state.value?.credential ?? null;
  const credentialList = Array.isArray(state.credentials) ? state.credentials : null;
  if (ready && controller.loadCredentials) void controller.loadCredentials();
  const draftEditor = controller.key == null;
  const credentialKnown = target === resolved ? Boolean(credentialData) : draftEditor;
  // A new conversation that follows the global defaults sends no launch configuration, which carries no credential: it
  // starts on the default credential, so that is what the row shows.
  const credentialBaseline = target === resolved && !(draftEditor && followGlobal) ? (credentialData?.configured ?? null) : null;
  const credentialOptions = credentialList ? credentialList.filter(item => item?.runtime === target)
    : target === resolved ? (credentialData?.options ?? []) : [];
  const nameOf = id => credentialName(id, credentialOptions, t);
  // Without the instance list, the detail names the default only while the group follows it: its resolved credential
  // is then the default ('default'), or the engine's own login when none is set ('builtin'). A group credential,
  // including an explicit 'builtin', says nothing about the default.
  const followsDefault = target === resolved && credentialData?.configured === null &&
    ['default', 'builtin'].includes(credentialData?.resolved?.source);
  const defaultId = credentialList ? (credentialOptions.find(item => item.isDefault)?.id ?? 'builtin')
    : followsDefault ? credentialData.resolved.id : null;
  // An engine with only its own login has nothing to choose.
  const credentialChoosable = credentialOptions.some(item => item.id !== 'builtin') || Boolean(credentialBaseline && credentialBaseline !== 'builtin');
  const credentialShown = credentialKnown && credentialChoosable;
  const credentialLabel = t('wb.cred.setting');
  const credentialChoices = [
    { value: '', label: defaultId ? t('wb.cred.follow', { name: nameOf(defaultId) }) : t('wb.cred.followUnknown') },
    ...(credentialOptions.some(item => item.id === 'builtin') ? [] : [{ value: 'builtin', label: t('wb.cred.builtin') }]),
    ...credentialOptions.map(item => ({ value: item.id, label: nameOf(item.id) })),
    // A saved credential that is no longer listed stays visible instead of reading as the default.
    ...(credentialBaseline && !credentialOptions.some(item => item.id === credentialBaseline) && credentialBaseline !== 'builtin'
      ? [{ value: credentialBaseline, label: t('wb.cred.missing') }] : []),
  ];
  const credentialValue = state.draft.credentialRuntime === target ? state.draft.credential : (credentialBaseline ?? '');
  const credential = select(credentialLabel, credentialChoices, credentialValue);
  credential.disabled = locked;
  credential.addEventListener('change', () => {
    // A new conversation's credential travels in its launch configuration, which names the engine: choosing one leaves
    // the global defaults as choosing the engine alone does, and the model and effort keep following that engine.
    if (draftEditor && followGlobal && credential.value) {
      controller.closeCustom();
      state.draft = { followGlobal: false, runtime: target, credentialRuntime: target, credential: credential.value };
      controller.redraw();
      return;
    }
    Object.assign(state.draft, { credentialRuntime: target, credential: credential.value });
    syncSave();
  });
  const credentialEdit = () => credentialShown && credential.value !== (credentialBaseline ?? '')
    ? { kind: 'credential', runtime: target, credentialId: credential.value || null } : null;
  const credentialNotes = [];
  if (target === resolved && state.value?.credentialError) credentialNotes.push(['wb.cred.readFailed', 'wb-note wb-txt-warn']);
  else if (!credentialKnown && credentialOptions.some(item => item.id !== 'builtin')) credentialNotes.push(['wb.cred.saveEngineFirst', 'wb-note']);
  if (credentialShown && target === resolved && !draftEditor && credentialData.running !== null) {
    if (credentialData.running === 'unknown') credentialNotes.push(['wb.cred.runningUnknown', 'wb-note']);
    else if (credentialData.resolved && credentialData.running !== credentialData.resolved.id) {
      credentialNotes.push([t('wb.cred.runningDiffers', { running: nameOf(credentialData.running), next: nameOf(credentialData.resolved.id) }), 'wb-note', true]);
    }
  }

  // Only a new conversation sends an engine and a credential together, as one launch configuration; a started group
  // saves them one at a time (splitSave below).
  const changes = () => {
    const edits = engineChanges();
    const edit = credentialEdit();
    if (!edit) return edits;
    return target !== resolved ? [edit, ...edits] : [...edits, edit];
  };
  const engineChanges = () => {
    if (followGlobal) {
      return savedFollowGlobal ? [] : [{ kind: 'runtime', value: 'inherit' }];
    }
    const edits = [];
    const selected = modelId();
    const savedDisplayRuntime = savedRuntimeOverride ?? resolved;
    const runtimeChanged = target !== savedDisplayRuntime;
    // A started group pins the shown model pair when it leaves the global defaults or switches to an engine without a
    // saved pair. A new conversation (pinModel false) keeps an engine chosen alone, so its model and effort follow
    // that engine's defaults.
    const mustPinModel = pinModel && supportsModelOverride && (savedFollowGlobal || (runtimeChanged && !start?.model));
    let modelEdit = null;
    if (supportsModelOverride) {
      if (model.disabled) return [];
      if (customSelected()) {
        if (!validSelections()) return [];
        if (mustPinModel || customChanged()) {
          modelEdit = { kind: 'model', runtime: target,
            model: { id: editor.id, selections: [...selections] }, effort: editor.effort };
        }
      } else if (mustPinModel || selected !== baselineModel || effortValue() !== baselineEffort) {
        if (!selected || !effortValue()) return [];
        modelEdit = { kind: 'model', runtime: target, model: selected, effort: effortValue() };
      }
      if (mustPinModel && !modelEdit) return [];
    }
    // When no runtime override exists yet, setSessionModelConfig pins the runtime
    // atomically in the same transaction; emit a separate runtime edit only when
    // switching from an existing runtime override or when no model edit applies.
    if ((savedFollowGlobal || runtimeChanged) && (savedRuntimeOverride || !modelEdit)) edits.push({ kind: 'runtime', value: target });
    if (modelEdit) edits.push(modelEdit);
    // Save the setting that can restart the group last. A model for an inactive
    // engine is staged first, while an engine preference with the same effective
    // engine can be saved before updating that engine's model.
    return edits.length === 2 && target !== resolved ? edits.reverse() : edits;
  };
  const save = element(document, 'button', t(saveLabel), 'wb-btn wb-btn-primary wb-btn-sm');
  save.type = 'button';
  // Core writes one setting at a time, and each write that changes what a running group runs restarts it. An engine or
  // model change and a credential change for the engine the group runs are therefore saved one at a time: saved
  // together, the first restart would stop the loop with the credential unsaved.
  const splitSave = () => !draftEditor && target === resolved && Boolean(credentialEdit()) && engineChanges().length > 0;
  const splitNote = element(document, 'p', t('wb.cred.saveSeparately'), 'wb-note wb-txt-warn');
  const syncSave = () => {
    const edits = changes();
    const split = splitSave();
    splitNote.hidden = !split;
    save.disabled = locked || blocked || split || edits.length === 0 || !edits.every(validConfigChange);
  };
  // The credential choice is its own setting: following the global engine or switching engines keeps it for its engine.
  // A new conversation is the exception for following the defaults, which leaves it no engine to keep the credential for.
  const credentialDraft = () => 'credentialRuntime' in state.draft
    ? { credentialRuntime: state.draft.credentialRuntime, credential: state.draft.credential } : {};
  const rememberPair = () => {
    Object.assign(state.draft, { followGlobal, runtime: target, modelRuntime: target, model: modelId(), effort: effortValue() });
  };
  const leaveFollowGlobal = () => {
    if (!followGlobal) return;
    followGlobal = false;
    followCheckbox.checked = false;
  };
  followCheckbox.addEventListener('change', () => {
    if (followCheckbox.checked) {
      controller.closeCustom();
      state.draft = { followGlobal: true, ...(draftEditor ? {} : credentialDraft()) };
      controller.redraw();
      return;
    }
    followGlobal = false;
    rememberPair();
    syncSave();
  });
  runtime.addEventListener('change', () => {
    controller.closeCustom();
    state.draft = { followGlobal: false, runtime: runtime.value, ...credentialDraft() };
    controller.redraw();
  });
  model.addEventListener(manualModel ? 'input' : 'change', () => {
    leaveFollowGlobal();
    const selected = modelId();
    const saved = selected === start?.model ? visibleEffort(start.effort) ?? '' : '';
    setEffort(effortAfterModelChange(selected ? effortChoices(meta, selected) : [], effort.value, saved));
    rememberPair();
    if (editor) {
      if (!customSelected()) controller.closeCustom();
      controller.redraw();
    } else {
      showThreshold();
      syncSave();
    }
  });
  effort.addEventListener('change', () => {
    leaveFollowGlobal();
    rememberPair();
    syncSave();
  });
  syncSave();
  save.addEventListener('click', () => { if (!save.disabled) void onSave(changes()); });
  const cancel = element(document, 'button', t('wb.cancel'), 'wb-btn wb-btn-sm');
  cancel.type = 'button';
  cancel.disabled = state.busy;
  cancel.addEventListener('click', () => { state.draft = {}; controller.closeEditor(); onCancel(); });

  const form = element(document, 'div', undefined, 'wb-cfg-edit');
  const engineRow = element(document, 'div', undefined, 'wb-cfg-controls wb-cfg-engine');
  engineRow.append(field(runtimeLabel, runtime));
  const modelRow = element(document, 'div', undefined, 'wb-cfg-controls wb-cfg-model');
  modelRow.append(field(modelLabel, model), effortField);
  const actions = element(document, 'div', undefined, 'wb-cfg-controls wb-cfg-actions');
  // Page order is the order shown, so keyboard focus meets the buttons left to right.
  if (cancelFirst) actions.append(cancel, save); else actions.append(save, cancel);
  form.append(followLabelEl, engineRow);
  if (blocked) {
    const prefix = ['zylos', 'group', 'runtime', 'set', '--group'];
    const command = [...prefix, controller.key, '--runtime', runtime.value];
    const commandText = command.join(' ');
    // A new conversation has no group to name in the install command yet.
    const message = controller.key == null ? t('chat.launch.runtimeNotFound', { runtime: runtimeName(runtime.value) })
      : t('wb.runtimeNotFound', { runtime: runtimeName(runtime.value), command: commandText });
    const hint = element(document, 'span');
    const start = controller.key == null ? -1 : message.indexOf(commandText);
    if (start === -1) {
      hint.textContent = message;
    } else {
      hint.append(message.slice(0, start));
      command.forEach((word, index) => {
        if (index > 0) hint.append(' ');
        hint.append(element(document, 'span', word, index === prefix.length ? 'wb-cfg-command-group' : 'wb-cfg-command-word'));
      });
      hint.append(message.slice(start + commandText.length));
    }
    const note = element(document, 'p', undefined, 'wb-note wb-note-act');
    const recheck = element(document, 'button', t('wb.recheck'), 'wb-btn wb-btn-sm');
    recheck.type = 'button';
    recheck.disabled = locked;
    recheck.addEventListener('click', async () => {
      if (recheck.disabled) return;
      recheck.disabled = true;
      await onRecheck();
    });
    note.append(hint, recheck);
    form.append(note);
  }
  if (supportsModelOverride && meta?.catalog_error) {
    const retry = element(document, 'button', t('wb.catalog.retry'), 'wb-btn wb-btn-sm');
    retry.type = 'button';
    retry.addEventListener('click', () => {
      retry.disabled = true;
      // The saved-model check's own Retry is hidden behind this one. A default is checked once the catalog
      // has reloaded, since the reloaded catalog can name another default.
      if (check?.catalog_error && checked === savedDefault) void controller.checkModel(target, null);
      void controller.loadMeta(target, { retry: true });
      if (check?.catalog_error && checked !== savedDefault) recheck();
    });
    const note = element(document, 'div', undefined, 'wb-action-row');
    note.append(element(document, 'span', catalogMessage(meta.catalog_error, t), 'wb-note'), retry);
    form.append(note);
  }
  const observed = state.runtimeInfo?.runtime === target ? mismatchText(state.runtimeInfo, t) : null;
  if (supportsModelOverride && observed) form.append(element(document, 'p', observed, 'wb-note wb-txt-warn'));
  if (check?.available === false && checked === savedDefault) {
    // Named as on the AI settings page, which is where the default is changed.
    const listed = meta.models?.find(item => item.id === savedDefault.model);
    const config = editor?.current ? t(editor.label)
      : [listed?.display_name ?? savedDefault.model, visibleEffort(meta.current_effort)].filter(Boolean).join(' · ');
    form.append(element(document, 'p', t('wb.config.defaultNotOffered', { config }), 'wb-note wb-txt-warn'));
  } else if (check?.available === false) {
    const listed = meta?.models?.find(item => item.id === start.model);
    const config = start.custom ? (start.custom.id === editor?.id ? t(editor.label) : start.model)
      : [listed?.display_name ?? start.model, visibleEffort(start.effort)].filter(Boolean).join(' · ');
    form.append(element(document, 'p', t('wb.config.modelNotOffered', { config }), 'wb-note wb-txt-warn'));
  } else if (check?.catalog_error && !meta?.catalog_error) {
    const retry = element(document, 'button', t('wb.catalog.retry'), 'wb-btn wb-btn-sm');
    retry.type = 'button';
    retry.addEventListener('click', () => {
      retry.disabled = true;
      recheck();
    });
    const note = element(document, 'div', undefined, 'wb-action-row');
    note.append(element(document, 'span', catalogMessage(check.catalog_error, t), 'wb-note'), retry);
    form.append(note);
  }
  form.append(modelRow);
  if (customSelected()) {
    if (custom?.roles) {
      custom.roles.forEach(({ label, models }, index) => {
        form.append(renderModelRole({ document, t, select, field, label, models, variantId: selections[index],
          disabled: model.disabled, onChange(id) {
            leaveFollowGlobal();
            selections[index] = id;
            rememberPair();
            state.draft.selections = [...selections];
            syncSave();
          } }));
      });
    } else {
      const status = element(document, 'div', undefined, 'wb-action-row');
      const key = custom?.error ? 'customFailed' : custom?.roles === null ? 'customUnavailable' : 'customLoading';
      const note = element(document, 'span', t('wb.config.' + key), 'wb-note');
      note.setAttribute('role', 'status');
      status.append(note);
      const previewLabels = followGlobal ? globalCustom?.labels : start?.custom?.labels;
      if (previewLabels?.some(Boolean)) {
        const labelText = previewLabels.map(label => label ?? t('wb.config.roleDefault')).join(' · ');
        if (!custom?.roles) status.append(element(document, 'span', labelText, 'wb-note'));
      }
      if (custom?.error && !model.disabled) {
        const retry = element(document, 'button', t('wb.catalog.retry'), 'wb-btn wb-btn-sm');
        retry.type = 'button';
        retry.addEventListener('click', () => { void controller.loadCustom(target); controller.redraw(); });
        status.append(retry);
      }
      form.append(status);
    }
  } else {
    form.append(!supportsModelOverride
      ? element(document, 'p', t('wb.config.modelUnavailable', { runtime: runtimeName(target) }), 'wb-note') : threshold);
  }
  if (credentialShown) {
    const credentialRow = element(document, 'div', undefined, 'wb-cfg-controls wb-cfg-credential');
    credentialRow.append(field(credentialLabel, credential));
    form.append(credentialRow);
  }
  for (const [key, className, translated] of credentialNotes) form.append(element(document, 'p', translated ? key : t(key), className));
  if (credentialShown) form.append(splitNote);
  form.append(actions);
  root.append(form);
  if (!writable) root.append(element(document, 'p', t('wb.readOnly'), 'wb-note'));
  const feedback = element(document, 'div');
  feedback.setAttribute('role', 'status');
  if (state.result) feedback.append(element(document, 'p', state.result, 'wb-config-result'));
  if (state.restartResult) feedback.append(element(document, 'p', state.restartResult, 'wb-config-result'));
  root.append(feedback);
  if (state.error) root.append(element(document, 'p', state.error, 'wb-config-error'));
}
