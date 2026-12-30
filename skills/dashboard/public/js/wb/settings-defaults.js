import { SUPPORTED_RUNTIMES, runtimeInstallPolicy, runtimesWith } from '../../runtime-descriptors.js';
import { createActionFeedback } from '../action-result.js';
import { countLabel } from '../count-label.js';
import { catalogMessage, effortAfterModelChange, effortOptionState, modelEfforts, modelOptionState, NO_MODEL_EFFORT, visibleEffort } from '../runtime-ui.js';
import { element, fallbackName, icon, runtimeName } from './plain-text.js';
import { annotateStatus } from './board.js';
import { knownGroupTotal, modelFollowerFilter, readSettingsGroups, runtimeFollowerFilter, runtimeOverrideFilter, settingsCard } from './settings.js';
import { mountPagedList } from './paged-list.js';
import { renderModelRole } from './group-model-role.js';
import { renderDream } from './settings-dream.js';
import { mountCredentials } from './settings-credentials.js';

export function runtimeNotFound(snapshot, runtime) {
  return runtimeInstallPolicy(runtime) === 'whenUsed' && snapshot?.instance?.versions?.[runtime]?.installed === null;
}

function hasRuntimeHealthRecord(record) {
  return record != null && record.source !== 'missing';
}

export function runtimeHealth(instance, runtime, checked) {
  const record = instance?.runtimeHealth?.[runtime];
  if (!hasRuntimeHealthRecord(record)) return checked ?? 'unknown';
  const health = record?.health;
  return health === 'auth_failed' ? 'unavailable' : health == null ? 'unknown' : 'available';
}
const groupName = (row, t) => row.displayName ?? fallbackName({ ...row, sessionGroup: row.id }, t);

function interruptFollowers(page, t, label = 'wb.settings.interruptFollowers') {
  const count = knownGroupTotal(page);
  if (count == null) return t('wb.settings.cannotList');
  return [countLabel(t, label, count), ...page.items.map(row => groupName(row, t)),
    ...(count > 5 ? [t('wb.settings.moreGroups', { count })] : [])].join('\n');
}

function savedModelDraft(meta) {
  const current = meta.session_model?.current;
  return { model: current?.id ?? meta.current_model ?? '', effort: meta.current_effort ?? '',
    ...(current && { selections: [...current.selections] }) };
}

function thresholdModelFor(meta, model) {
  const editor = meta.session_model;
  return editor && model === editor.id ? editor.threshold_model ?? '' : model;
}

/** Drafted model/effort pairs that differ from what each engine's metadata reports. */
export function modelDraftChanges(metadata = {}, drafts = {}) {
  const changes = [];
  for (const runtime of runtimesWith('modelOverride')) {
    const meta = metadata[runtime], draft = drafts[runtime];
    if (!meta || !draft) continue;
    const saved = savedModelDraft(meta);
    if (meta.session_model && draft.model === meta.session_model.id) {
      if (draft.model !== saved.model || draft.selections?.some((id, index) => id !== saved.selections?.[index])) {
        changes.push({ runtime, action: 'switch-model', key: 'model',
          value: { id: draft.model, selections: draft.selections } });
      }
    } else {
      const modelChanged = draft.model && draft.model !== saved.model;
      if (modelChanged) changes.push({ runtime, action: 'switch-model', key: 'model', value: draft.model,
        ...(meta.combined_model_effort && { effort: draft.effort || null }) });
      if (!(modelChanged && meta.combined_model_effort) && draft.effort && draft.effort !== (meta.current_effort ?? '')) {
        changes.push({ runtime, action: 'switch-effort', key: 'effort', value: draft.effort });
      }
    }
    const thresholdModel = thresholdModelFor(meta, draft.model);
    const baseline = modelThresholdValue(meta, thresholdModel);
    if (thresholdModel && Number.isInteger(draft.threshold) && baseline != null && draft.threshold !== baseline) {
      changes.push({ runtime, action: 'set-threshold', key: 'value', value: draft.threshold, model: thresholdModel });
    }
  }
  return changes;
}

// Values and limits come from the backend's shared model/window policy.
export function modelThresholdValue(meta, model) {
  const value = meta?.model_thresholds?.[model];
  return Number.isFinite(value) ? value : model === meta?.current_model && Number.isFinite(meta?.new_session_threshold) ? meta.new_session_threshold : null;
}

const effortText = (value, t) => { const key = 'effort.' + value, label = t(key); return label && label !== key ? label : value; };
/** One line per drafted change, as the confirmation and the result name it. */
export function modelChangeLabel(change, t = key => key, metadata = {}) {
  if (change.action === 'set-threshold') {
    const meta = metadata[change.runtime];
    const editor = meta?.session_model;
    const presetName = editor?.threshold_model === change.model ? editor?.threshold_model_display_name : undefined;
    const model = presetName ?? meta?.models?.find(item => item.id === change.model)?.display_name ?? change.model;
    return t('wb.settings.changeThreshold', { runtime: runtimeName(change.runtime), model, value: change.value });
  }
  const model = () => typeof change.value === 'object' ? t(metadata[change.runtime].session_model.label)
    : metadata[change.runtime]?.models?.find(item => item.id === change.value)?.display_name ?? change.value;
  return t(change.key === 'model' ? 'wb.settings.changeModel' : 'wb.settings.changeEffort',
    { runtime: runtimeName(change.runtime), value: change.key === 'effort' ? effortText(change.value, t) : model() });
}
/** The single confirmation for drafted defaults and their affected running sessions. */
export function modelSaveConfirmation(changes, t = key => key, metadata = {}, pages = {}) {
  const notes = changes.some(change => change.action === 'switch-effort') ? [t('wb.settings.effortNextStart')] : [];
  return [t('wb.settings.confirmModels'), ...notes, ...changes.flatMap(change => {
    const label = modelChangeLabel(change, t, metadata);
    if (change.action !== 'switch-model') return [label];
    const page = pages[change.runtime];
    return knownGroupTotal(page) === 0 ? [label] : [label, interruptFollowers(page, t, 'wb.settings.restartModelFollowers')];
  })].join('\n');
}
export async function restartFailures(data, getName, t) {
  const failed = (data?.groups ?? []).filter(group => group.restart && !['accepted', 'waiting'].includes(group.restart.status));
  const messages = await Promise.all(failed.map(async group =>
    t(group.restart.status === 'unknown' ? 'wb.settings.savedRestartUnknown' : 'wb.settings.savedRestartFailed',
      { group: await getName(group.sessionGroup), reason: group.restart.reason })));
  if (data?.groupsComplete === false) messages.push(t('wb.settings.restartListIncomplete'));
  return messages;
}
/** The words for the default-runtime switch or CLI upgrade the server reports in progress, or '' when there is none. */
export function runtimeOperationText(operation, t = key => key) {
  if (!operation) return '';
  return t(operation.action === 'upgrade-runtime' ? 'wb.settings.runtimeOperation.upgrading' : 'wb.settings.runtimeOperation.switching',
    { runtime: runtimeName(operation.runtime) || operation.runtime });
}

/** The engine switch confirmation: what happens, then which groups restart with it. */
export function runtimeSaveConfirmation(runtime, page, t = key => key) {
  return [t('confirm.switch_runtime', { value: runtimeName(runtime) }), interruptFollowers(page, t)].join('\n');
}

export function renderDefaults(root, { instance, groupCounts = {}, metadata = {}, sessionRoot, document = root.ownerDocument,
  t = key => key, read, recheck, checkRuntimeAuth, execute, confirm = async () => false, writable = () => true, onGroup = () => {}, version = () => {},
  operation = () => instance?.operation_in_progress ?? null, onInstance = () => {}, credentialRequest } = {}) {
  root.replaceChildren();
  let baselineRuntime = instance?.default_runtime ?? null, destroyed = false, dream = null, credentials = null;
  const loadedNames = new Map();
  function remember(row) {
    if (row.displayName != null) loadedNames.set(row.id, row.displayName);
  }
  async function confirmationPage(filter) {
    try {
      const page = await readSettingsGroups(read, filter, { limit: 5 });
      page.items.forEach(remember);
      return page;
    } catch { return null; }
  }
  async function resultName(id) {
    if (loadedNames.has(id)) return loadedNames.get(id);
    if (!destroyed) {
      try {
        const row = await read('/api/groups/' + encodeURIComponent(id) + (id === 'origin' ? '?include=' : ''));
        if (row.displayName != null) {
          loadedNames.set(id, row.displayName);
          return row.displayName;
        }
      } catch { /* The group key is still available. */ }
    }
    return id;
  }
  const technical = () => document.documentElement?.dataset.detail === 'technical';
  const controls = [];
  const lock = (node, fn) => { controls.push({ node, lock: fn }); node.disabled = fn(); };
  if (sessionRoot) {
    renderHotTtl(sessionRoot, { metadata, document, t, execute, confirm, writable: () => !destroyed && writable(), lock,
      refreshLocks: () => refreshLocks() });
  }
  function groupRow(row, meta, showStatus) {
    const button = element(document, 'button', undefined, 'wb-gl-row'); button.type = 'button';
    button.append(element(document, 'span', groupName(row, t)));
    if (meta) {
      const label = element(document, 'small', meta);
      if (showStatus) annotateStatus(document, label, row, { t });
      button.append(label);
    }
    button.addEventListener('click', () => onGroup(row.id));
    return button;
  }
  const failed = () => element(document, 'p', t('wb.unknown') + (technical() ? ' · override_list_failed' : ''), 'wb-note');
  function groupList(total, filter, meta) {
    const details = element(document, 'details', undefined, 'wb-glist');
    const summary = element(document, 'summary'); summary.append(icon(document, 'chev', 'xs'), element(document, 'span', countLabel(t, 'wb.settings.showGroups', total)));
    const list = element(document, 'div', undefined, 'wb-gl-box wb-gl-rows');
    const failure = element(document, 'p', t('wb.readFailed'), 'wb-note wb-plist-empty');
    failure.hidden = true;
    const isOpen = () => !destroyed && details.open;
    const pages = mountPagedList({
      document, t, list, placeholder: t('wb.settings.searchGroups'),
      server: {
        async readPage({ limit, cursor, q, total }) {
          if (!isOpen()) throw Error('list_closed');
          const page = await readSettingsGroups(read, filter, { limit, cursor, q, total });
          if (page.listKnown !== true) throw Error('list_unknown');
          return page;
        },
        render(items) {
          if (!isOpen()) return;
          failure.hidden = true;
          list.replaceChildren(...items.map(row => {
            remember(row);
            return groupRow(row, meta(row), meta === stateText);
          }));
        },
        onError() { if (isOpen()) failure.hidden = false; },
      },
    });
    pages.search.querySelector('input').maxLength = 64;
    details.addEventListener('toggle', () => {
      if (!isOpen()) return;
      failure.hidden = true;
      return pages.refresh({ first: true });
    });
    const content = element(document, 'div', undefined, 'wb-gl-content');
    content.append(pages.search, list, pages.empty, failure, pages.pager);
    details.append(summary, content);
    return details;
  }
  const stateText = row => t('wb.state.' + (row.state?.kind ?? 'unknown'));

  // ─── Default engine ───
  const engine = settingsCard(document, { icon: 'bot', title: t('wb.settings.currentRuntime'), sub: technical() ? 'zylos runtime' : '' });
  engine.card.id = 'settings-current-runtime';
  let view = baselineRuntime ?? SUPPORTED_RUNTIMES[0], savingRuntime = false, savingModels = false, recheckBusy = false;
  const line = element(document, 'div', undefined, 'wb-set-inline wb-action-row');
  const select = element(document, 'select', undefined, 'wb-input wb-select');
  select.id = 'settings-engine';
  select.setAttribute('aria-label', t('wb.settings.currentRuntime'));
  const options = SUPPORTED_RUNTIMES.map(runtime => {
    const option = element(document, 'option');
    option.value = runtime;
    select.append(option);
    return option;
  });
  const selectWrap = wrapSelect(document, select, 'wb-select-wrap wb-engine-select');
  const defaultBadge = element(document, 'span', t('wb.settings.defaultEngineBadge'), 'wb-default-badge');
  const setDefault = element(document, 'button', undefined, 'wb-btn wb-btn-primary');
  setDefault.append(actionSpinner(document), element(document, 'span', t('wb.settings.setDefault')));
  setDefault.type = 'button';
  setDefault.id = 'settings-set-default';
  const engineResult = element(document, 'span', '', 'wb-note wb-action-result');
  engineResult.id = 'settings-engine-result';
  engineResult.setAttribute('role', 'status');
  const engineFeedback = createActionFeedback(engineResult, redrawEngine);
  let engineResultRuntime, interruptedSwitch;
  line.append(selectWrap, defaultBadge, setDefault, engineResult);
  // A switch or upgrade in progress, from this page or any other; its end restores the buttons.
  const operationNote = element(document, 'p', '', 'wb-note');
  operationNote.id = 'settings-runtime-operation';
  operationNote.setAttribute('role', 'status');
  let checked = new Map();
  const health = runtime => runtimeHealth(instance, runtime, checked.get(runtime));
  const unrecorded = runtime => !hasRuntimeHealthRecord(instance?.runtimeHealth?.[runtime]);
  const unavailable = () => health(view) === 'unavailable';
  // The version can be unknown even if the CLI is usable.
  const mayNeedInstall = () => runtimeNotFound({ instance }, view);
  lock(select, () => savingRuntime || savingModels);
  lock(setDefault, () => savingRuntime || savingModels || Boolean(operation()) || view === baselineRuntime || !writable() || unavailable());
  setDefault.addEventListener('click', async () => {
    if (setDefault.disabled || view === baselineRuntime) return;
    const runtime = view, versionUnknown = mayNeedInstall();
    savingRuntime = true;
    refreshLocks();
    let feedback;
    try {
      const current = await confirmationPage(runtimeFollowerFilter);
      if (destroyed || !writable() || unavailable()) return;
      const needsConfirmation = knownGroupTotal(current) !== 0;
      if (needsConfirmation &&
          !(await confirm(runtimeSaveConfirmation(runtime, current, t), { title: t('wb.settings.confirm.runtime'), danger: true }))) return;
      if (destroyed || !writable() || unavailable()) return;
      engineResultRuntime = runtime;
      interruptedSwitch = null;
      feedback = engineFeedback.start(setDefault);
      const result = await execute('switch-runtime', { runtime, ...(needsConfirmation && { confirmed: true }) }, { confirmed: true });
      if (result === false) {
        feedback.show(t('wb.settings.saveFailed'), false);
        return;
      }
      baselineRuntime = result?.data?.baseline ?? runtime;
      dream?.apply(null, baselineRuntime);
      const saved = t(result?.messageKey ?? 'result.runtime_saved', {
        ...result?.messageParams, value: runtimeName(baselineRuntime),
      });
      const failures = await restartFailures(result?.data, resultName, t);
      const waiting = result?.data?.waiting;
      feedback.show([saved, ...(waiting ? [t('wb.settings.savedRestartWaiting', { count: waiting })] : []), ...failures].join('\n'), failures.length === 0);
    } catch (error) {
      if (error.code === 'operation_in_progress') feedback?.show(error.message, null);
      else if (error.code === 'result_unknown' && feedback) await checkSwitch(runtime, feedback);
      else {
        if (versionUnknown && unrecorded(runtime)) {
          if (error.code === 'AUTH_FAILED') checked.set(runtime, 'unavailable');
          if (error.code === 'AUTH_NOT_CONFIRMED') checked.set(runtime, 'unknown');
        }
        feedback?.show(error.message, false);
      }
    } finally { savingRuntime = false; refreshLocks(); }
  });
  // Read the instance after a lost reply. If a switch is still running, its settled
  // instance state will arrive through the same stream (or reconnect read).
  async function checkSwitch(runtime, feedback) {
    interruptedSwitch = { runtime, feedback };
    const previous = instance;
    feedback.show(t('wb.settings.runtimeOperation.checking'), null);
    try {
      const current = await read('/api/instance');
      if (destroyed || instance !== previous) return;
      onInstance(current);
      if (instance === previous) applyInstance(current);
    } catch {
      if (interruptedSwitch && !operation()) feedback.show(t('result.runtime_unknown'), null);
    }
  }

  function showObservedSwitch(current) {
    if (!interruptedSwitch || current.operation_in_progress) return;
    const { runtime, feedback } = interruptedSwitch;
    interruptedSwitch = null;
    const version = current.versions?.[runtime]?.installed;
    const baseline = runtimeName(current.default_runtime) || t('wb.unknown');
    feedback.show([
      t('wb.settings.runtimeOperation.checkedDefault', { runtime: baseline }),
      t('wb.settings.runtimeOperation.checkedVersion', { runtime: runtimeName(runtime), version: version ? 'v' + version : t('wb.unknown') }),
    ].join('\n'), null);
  }
  const split = element(document, 'div', undefined, 'wb-set-split');
  // A count of zero tells nothing, so its line is left out.
  function groupColumn(key, total, filter, meta) {
    const col = element(document, 'div');
    col.hidden = total === 0;
    col.append(element(document, 'div', countLabel(t, key, total ?? t('wb.unknown')), 'wb-gsum'));
    if (total == null) col.append(failed());
    else if (total > 0) col.append(groupList(total, filter, meta));
    return col;
  }
  split.append(
    groupColumn('wb.settings.followers', groupCounts.followers, runtimeFollowerFilter, stateText),
    groupColumn('wb.settings.overrides', groupCounts.overrides, runtimeOverrideFilter, row => runtimeName(row.runtime)),
  );
  const loginNote = element(document, 'p', t('wb.settings.runtimeNote'), 'wb-note');
  const installNote = element(document, 'p', undefined, 'wb-note wb-note-act');
  const installText = element(document, 'span');
  const recheckResult = element(document, 'p', '', 'wb-note wb-action-result');
  recheckResult.setAttribute('role', 'status');
  const recheckButton = element(document, 'button', t('wb.settings.checkSignIn'), 'wb-btn wb-btn-sm');
  recheckButton.type = 'button';
  installNote.append(installText, recheckButton);
  lock(recheckButton, () => !writable() || recheckBusy || Boolean(operation()));
  recheckButton.addEventListener('click', async () => {
    if (recheckButton.disabled || recheckBusy) return;
    recheckBusy = true;
    refreshLocks();
    const checks = checkUnrecordedRuntimes();
    try {
      await recheck();
      if (destroyed) return;
      const current = await read('/api/instance');
      if (destroyed) return;
      instance = { ...instance, versions: current.versions };
      recheckResult.textContent = '';
      redrawEngine();
    } catch (error) {
      recheckResult.textContent = t('status.failed', { error: error.message });
    } finally {
      await checks;
      recheckBusy = false;
      refreshLocks();
    }
  });
  const engineVersion = element(document, 'div', undefined, 'wb-engine-version');
  engineVersion.id = 'settings-engine-version';
  const selectedRuntime = () => view;
  const drawVersion = () => version(engineVersion, selectedRuntime());
  const modelSettings = element(document, 'div', undefined, 'wb-engine-models');
  engine.card.append(line, operationNote, loginNote, installNote, recheckResult, engineVersion, split, modelSettings);
  root.append(engine.card);
  // ─── The chosen engine's credentials ───
  credentials = credentialRequest ? mountCredentials(root, { document, t, request: credentialRequest, confirm,
    writable: () => !destroyed && writable(), runtime: view }) : null;
  async function checkUnrecordedRuntimes() {
    if (!checkRuntimeAuth || !writable()) return;
    const runtimes = SUPPORTED_RUNTIMES.filter(unrecorded);
    checked = new Map(runtimes.map(runtime => [runtime, 'checking']));
    redrawEngine();
    await Promise.all(runtimes.map(async runtime => {
      let status;
      try { ({ status } = await checkRuntimeAuth(runtime)); } catch { /* Unknown. */ }
      if (destroyed || checked.get(runtime) !== 'checking') return;
      checked.set(runtime, status === 'success' ? 'available' : status === 'failure' ? 'unavailable' : 'unknown');
      redrawEngine();
    }));
  }

  function redrawEngine() {
    for (const option of options) {
      const runtime = option.value;
      option.textContent = [runtimeName(runtime), t('wb.settings.health.' + health(runtime)),
        ...(runtime === baselineRuntime ? [t('wb.settings.defaultEngineBadge')] : [])].join(' · ');
    }
    select.value = view;
    const isDefault = view === baselineRuntime;
    const signedOut = unavailable();
    defaultBadge.hidden = !isDefault;
    engineResult.hidden = engineResultRuntime !== view;
    setDefault.hidden = isDefault && (engineResult.hidden || !engineResult.textContent);
    loginNote.hidden = isDefault || !signedOut;
    installText.hidden = isDefault || signedOut || !mayNeedInstall();
    installNote.hidden = installText.hidden && !SUPPORTED_RUNTIMES.some(unrecorded);
    if (!installText.hidden) {
      installText.textContent = t('wb.settings.installDefaultNote', { runtime: runtimeName(view) });
    }
    split.hidden = isDefault || signedOut;
    drawVersion();
    refreshLocks();
  }

  // ─── Default model, effort and rotation threshold per engine ───
  const drafts = {}, rows = {};
  const result = element(document, 'span', '', 'wb-note wb-action-result');
  result.id = 'settings-model-result'; result.setAttribute('role', 'status');
  const modelFeedback = createActionFeedback(result, redrawModels);
  let modelResultRuntime;
  const undo = element(document, 'button', t('wb.settings.undo'), 'wb-btn'); undo.type = 'button';
  const save = element(document, 'button', undefined, 'wb-btn wb-btn-primary'); save.type = 'button'; save.id = 'settings-save-models';
  save.append(actionSpinner(document), element(document, 'span', t('btn.save')));
  const actions = element(document, 'div', undefined, 'wb-engine-model-actions wb-action-row');
  actions.append(undo, save, result);
  const boxes = {};
  const editableRuntimes = runtimesWith('modelOverride');
  function appendModelFollowers(box, runtime) {
    const users = groupCounts.models?.[runtime];
    box.append(element(document, 'small', users == null ? t('wb.unknown') : users
      ? countLabel(t, 'wb.settings.modelFollowers', users) : t('wb.settings.noFollowers'), 'wb-pref-note'));
    if (users > 0) box.append(groupList(users, modelFollowerFilter(runtime), stateText));
  }
  for (const runtime of editableRuntimes) {
    let meta = metadata[runtime];
    const box = element(document, 'div', undefined, 'wb-pref-c');
    boxes[runtime] = box;
    modelSettings.append(box);
    if (!meta) { box.append(element(document, 'span', t('wb.unknown'), 'wb-note')); continue; }
    drafts[runtime] = savedModelDraft(meta);
    const fields = element(document, 'div', undefined, 'wb-model-fields');
    const model = element(document, 'select', undefined, 'wb-input wb-select'); model.id = 'settings-model-' + runtime; model.setAttribute('aria-label', t('actions.model'));
    const custom = element(document, 'input'); custom.id = 'settings-model-custom-' + runtime; custom.placeholder = t('actions.model_placeholder'); custom.className = 'wb-input';
    const effortField = element(document, 'label', undefined, 'wb-model-field wb-model-effort');
    const effort = element(document, 'select', undefined, 'wb-input wb-select'); effort.id = 'settings-effort-' + runtime; effort.setAttribute('aria-label', t('actions.effort'));
    const threshold = element(document, 'input', undefined, 'wb-input wb-input-num'); threshold.id = 'settings-threshold-' + runtime;
    threshold.type = 'number'; threshold.min = '10'; threshold.step = '1'; threshold.setAttribute('aria-label', t('wb.settings.thresholdUnit'));
    const thresholdEdits = new Map();
    let thresholdSequence = 0;
    const dirty = element(document, 'span', t('wb.settings.unsavedOne'), 'wb-dirty');
    const renderModel = () => {
      const editor = meta.session_model;
      const saved = savedModelDraft(meta);
      const options = modelOptionState(editor?.current
        ? { ...meta, models: [...meta.models, { id: editor.id, display_name: t(editor.label) }], current_model: editor.id }
        : meta);
      if (editor && !editor.current) options.options.push({ value: editor.id, labelKey: editor.label });
      model.replaceChildren();
      for (const item of options.options) {
        const option = element(document, 'option', item.labelKey ? t(item.labelKey) : item.label);
        option.value = item.value; option.disabled = Boolean(item.disabled); model.append(option);
      }
      model.value = options.custom ? '__custom__' : saved.model;
      custom.value = options.customValue; custom.hidden = !options.custom;
    };
    renderModel();
    const modelValue = () => model.value === '__custom__' ? custom.value.trim() : model.value;
    const customSelected = () => Boolean(meta.session_model && modelValue() === meta.session_model.id);
    const thresholdModel = () => thresholdModelFor(meta, modelValue());
    const thresholdBaseline = () => modelThresholdValue(meta, thresholdModel());
    const renderEffort = () => {
      if (customSelected()) { effortField.hidden = true; return; }
      const selectedEffort = meta.combined_model_effort ? drafts[runtime].effort : drafts[runtime].effort || meta.current_effort;
      const state = effortOptionState(meta, modelValue(), selectedEffort, value => effortText(value, t));
      effort.replaceChildren();
      for (const item of state.options) { const option = element(document, 'option', item.labelKey ? t(item.labelKey, item.labelParams) : effortText(item.value, t)); option.value = item.value; option.disabled = item.disabled; option.selected = item.selected; effort.append(option); }
      effortField.hidden = state.hidden;
      const selected = state.options.find(item => item.selected);
      effort.value = selected?.value ?? '';
      drafts[runtime].effort = selected && !selected.disabled ? selected.value : '';
    };
    const renderThreshold = () => {
      const selected = thresholdModel();
      thresholdField.hidden = customSelected() && !selected;
      const presetName = selected && customSelected() ? meta.session_model.threshold_model_display_name : null;
      thresholdNote.hidden = !presetName;
      thresholdNote.textContent = presetName ? t('wb.settings.sharedThresholdPreset', { model: presetName }) : '';
      if (presetName) threshold.setAttribute('aria-describedby', thresholdNote.id);
      else threshold.removeAttribute('aria-describedby');
      const value = thresholdEdits.has(selected) ? thresholdEdits.get(selected) : thresholdBaseline();
      threshold.value = value == null ? '' : String(value);
      threshold.max = String(meta.model_threshold_max?.[selected] ?? 95);
      drafts[runtime].threshold = value;
      refreshLocks();
    };
    const loadThreshold = async () => {
      const selected = thresholdModel(), sequence = ++thresholdSequence;
      renderThreshold();
      if (!selected || meta.combined_model_effort || thresholdBaseline() != null || !read) return;
      try {
        const next = await read('/api/instance/runtime-options?' + new URLSearchParams({ runtime, model: selected }));
        if (destroyed || sequence !== thresholdSequence || selected !== thresholdModel()) return;
        if (next?.runtime === runtime && next.model_thresholds) {
          meta = { ...meta, ...next };
          if (rows[runtime]) rows[runtime].meta = meta;
          metadata[runtime] = meta;
          renderThreshold(); redrawModels();
        }
      } catch { /* The empty disabled threshold remains explicitly unknown. */ }
    };
    const changed = () => {
      const selected = modelValue();
      drafts[runtime].model = selected;
      if (meta.combined_model_effort) {
        const saved = selected === meta.current_model ? meta.current_effort : '';
        drafts[runtime].effort = effortAfterModelChange(modelEfforts(meta, selected) ?? [], drafts[runtime].effort, saved);
      }
      renderEffort(); showCustom(); void loadThreshold(); redrawModels();
    };
    model.addEventListener('change', () => { custom.hidden = model.value !== '__custom__'; if (!custom.hidden) custom.focus(); changed(); });
    custom.addEventListener('input', changed);
    effort.addEventListener('change', () => { drafts[runtime].effort = effort.value; redrawModels(); });
    threshold.addEventListener('input', () => {
      const value = threshold.value === '' ? NaN : Number(threshold.value);
      thresholdEdits.set(thresholdModel(), value); drafts[runtime].threshold = value; redrawModels();
    });
    renderEffort(); drafts[runtime].effort = meta.current_effort ?? drafts[runtime].effort;
    const field = (label, ...children) => { const box = element(document, 'label', undefined, 'wb-model-field'); box.append(element(document, 'span', label, 'wb-fld-l'), ...children); return box; };
    const thresholdBox = element(document, 'span', undefined, 'wb-set-inline');
    thresholdBox.append(threshold, element(document, 'span', t('wb.settings.thresholdSuffix')));
    effortField.append(element(document, 'span', t('actions.effort'), 'wb-fld-l'), wrapSelect(document, effort));
    const thresholdNote = element(document, 'span', undefined, 'wb-pref-note');
    thresholdNote.id = 'settings-threshold-note-' + runtime;
    const thresholdField = field(t('actions.threshold'), thresholdBox, thresholdNote);
    fields.append(field(t('actions.model'), wrapSelect(document, model), custom), effortField, thresholdField, dirty);
    const roles = element(document, 'fieldset', undefined, 'wb-default-model-roles');
    let choices;
    const renderCustom = () => {
      roles.hidden = !customSelected();
      roles.replaceChildren();
      if (roles.hidden) return;
      const draft = drafts[runtime];
      if (Array.isArray(choices?.roles)) {
        draft.selections ??= choices.roles.map(() => '');
        choices.roles.forEach(({ label, models }, index) => {
          roles.append(renderModelRole({ document, t, label, models, variantId: draft.selections[index],
            disabled: false,
            select(label, items, value) {
              const node = element(document, 'select', undefined, 'wb-input wb-select');
              node.setAttribute('aria-label', label);
              node.append(...items.map(item => {
                const option = element(document, 'option', item.label);
                option.value = item.value;
                return option;
              }));
              node.value = value;
              return node;
            },
            field(label, control) {
              const wrapper = element(document, 'label', undefined, 'wb-cfg-field');
              wrapper.append(element(document, 'span', label, 'wb-cfg-label'), wrapSelect(document, control));
              return wrapper;
            },
            onChange(id) { draft.selections[index] = id; redrawModels(); },
          }));
        });
        return;
      }
      const status = element(document, 'div', undefined, 'wb-action-row');
      const key = choices?.error ? 'customFailed' : choices?.roles === null ? 'customUnavailable' : 'customLoading';
      const note = element(document, 'span', t('wb.config.' + key), 'wb-note');
      note.setAttribute('role', 'status');
      status.append(note);
      const saved = meta.session_model.current;
      if (saved?.labels.some(Boolean)) {
        status.append(element(document, 'span', saved.labels.map(label => label ?? t('wb.config.roleDefault')).join(' · '), 'wb-note'));
      }
      if (choices?.error) {
        const retry = element(document, 'button', t('wb.catalog.retry'), 'wb-btn wb-btn-sm');
        retry.type = 'button';
        retry.addEventListener('click', loadCustom);
        status.append(retry);
      }
      roles.append(status);
    };
    async function loadCustom() {
      choices = {};
      renderCustom(); refreshLocks();
      try {
        const next = await read('/api/instance/runtime-options?' + new URLSearchParams({ runtime, session_model_choices: '1' }));
        choices = next.session_model ?? { error: true };
      } catch { choices = { error: true }; }
      if (destroyed) return;
      renderCustom(); redrawModels();
    }
    function showCustom() {
      if (runtime === view && customSelected() && !choices && read) void loadCustom();
      else renderCustom();
    }
    box.append(fields, roles);
    lock(roles, () => savingModels || savingRuntime || !writable());
    appendModelFollowers(box, runtime);
    const catalogStatus = element(document, 'span', '', 'wb-note');
    catalogStatus.setAttribute('role', 'status');
    const retryCatalog = element(document, 'button', t('wb.catalog.retry'), 'wb-btn wb-btn-sm');
    retryCatalog.type = 'button';
    const catalogRow = element(document, 'div', undefined, 'wb-action-row');
    catalogRow.append(catalogStatus, retryCatalog);
    let loadingCatalog = false;
    const renderCatalogStatus = () => {
      catalogRow.hidden = !loadingCatalog && !meta.catalog_error;
      catalogStatus.textContent = loadingCatalog ? t('wb.catalog.loading') : catalogMessage(meta.catalog_error, t);
      retryCatalog.hidden = loadingCatalog;
    };
    const modelWarning = element(document, 'p', '', 'wb-note wb-txt-warn');
    modelWarning.setAttribute('role', 'status');
    const checkError = element(document, 'span', '', 'wb-note');
    checkError.setAttribute('role', 'status');
    const retryCheck = element(document, 'button', t('wb.catalog.retry'), 'wb-btn wb-btn-sm');
    retryCheck.type = 'button';
    const checkErrorRow = element(document, 'div', undefined, 'wb-action-row');
    checkErrorRow.append(checkError, retryCheck);
    let modelCheck;
    const savedCheckKey = () => JSON.stringify([meta.current_model, meta.current_effort ?? NO_MODEL_EFFORT]);
    const renderModelCheck = () => {
      const check = modelCheck?.key === savedCheckKey() ? modelCheck : null;
      modelWarning.hidden = check?.available !== false;
      checkErrorRow.hidden = !check?.catalog_error || loadingCatalog || Boolean(meta.catalog_error);
      checkError.textContent = checkErrorRow.hidden ? '' : catalogMessage(check.catalog_error, t);
      const listed = meta.models?.find(item => item.id === meta.current_model);
      const editor = meta.session_model;
      const config = editor?.current ? t(editor.label)
        : [listed?.display_name ?? meta.current_model, visibleEffort(meta.current_effort)].filter(Boolean).join(' · ');
      modelWarning.textContent = modelWarning.hidden ? '' : t('wb.settings.defaultNotOffered', { config });
    };
    async function checkSavedModel({ retry = false } = {}) {
      if (destroyed) return;
      if (!read || !meta.current_model) {
        modelCheck = null;
        renderModelCheck();
        return;
      }
      const key = savedCheckKey();
      if (!retry && modelCheck?.key === key) {
        renderModelCheck();
        return;
      }
      const pending = { key };
      modelCheck = pending;
      renderModelCheck();
      let check;
      try {
        const params = new URLSearchParams({ runtime, check_model: meta.current_model,
          check_effort: meta.current_effort ?? NO_MODEL_EFFORT });
        check = (await read('/api/instance/runtime-options?' + params))?.model_check;
      } catch { check = null; }
      if (destroyed || modelCheck !== pending || key !== savedCheckKey()) return;
      modelCheck = { key, ...(check ?? { available: null, catalog_error: { code: 'command_failed' } }) };
      renderModelCheck();
    }
    retryCheck.addEventListener('click', () => { void checkSavedModel({ retry: true }); });
    const loadCatalog = async () => {
      if (!read || loadingCatalog) return;
      loadingCatalog = true;
      renderCatalogStatus(); renderModelCheck(); refreshLocks();
      try {
        const next = await read('/api/instance/runtime-options?' + new URLSearchParams({ runtime }));
        if (destroyed) return;
        if (next?.runtime !== runtime || !next.combined_model_effort) throw new Error('Unexpected runtime options');
        meta = next;
      } catch {
        if (destroyed) return;
        meta = { ...meta, catalogPending: false, catalog_error: { code: 'command_failed' } };
      } finally { loadingCatalog = false; }
      metadata[runtime] = rows[runtime].meta = meta;
      drafts[runtime] = savedModelDraft(meta);
      renderModel(); renderEffort(); drafts[runtime].effort = meta.current_effort ?? '';
      renderThreshold(); renderCatalogStatus(); showCustom(); redrawModels();
      dream?.refreshModels(runtime);
      void checkSavedModel();
    };
    retryCatalog.addEventListener('click', () => {
      void loadCatalog();
      void checkSavedModel({ retry: true });
    });
    renderCatalogStatus();
    if (meta.combined_model_effort) box.append(catalogRow);
    box.append(modelWarning, checkErrorRow);
    renderModelCheck();
    function resetDraft() {
      drafts[runtime] = savedModelDraft(meta);
      renderModel(); renderEffort();
      drafts[runtime].effort = meta.current_effort ?? '';
      effort.value = drafts[runtime].effort;
      thresholdEdits.clear(); renderThreshold(); showCustom();
    }
    rows[runtime] = { dirty, meta, resetDraft, renderThreshold, loadCatalog, checkSavedModel, showCustom,
      pairInvalid: () => customSelected()
        ? !Array.isArray(choices?.roles) || choices.roles.some(({ models }, index) => {
          const id = drafts[runtime].selections?.[index];
          return id && !models.some(model => model.variants.some(variant => variant.id === id));
        })
        : meta.combined_model_effort && (loadingCatalog || meta.catalogPending || meta.catalog_error ||
        (modelValue() !== meta.current_model && !modelEfforts(meta, modelValue())) ||
        (modelEfforts(meta, modelValue())?.length > 0 && !drafts[runtime].effort)),
      thresholdInvalid: () => {
        if (!thresholdModel()) return false;
        const baseline = thresholdBaseline();
        if (baseline == null) return Boolean(meta.model_thresholds);
        const value = drafts[runtime].threshold;
        return value !== baseline && (!Number.isInteger(value) || value < 10 || value > Number(threshold.max));
      } };
    const catalogUnavailable = () => loadingCatalog || meta.catalogPending || Boolean(meta.catalog_error);
    lock(model, () => savingModels || !writable() || catalogUnavailable()); lock(custom, () => savingModels || !writable());
    lock(effort, () => savingModels || !writable() || catalogUnavailable() || effortOptionState(meta, modelValue(), drafts[runtime].effort || meta.current_effort).disabled);
    lock(threshold, () => savingModels || !writable() || !thresholdModel() || thresholdBaseline() == null);
    void loadThreshold();
  }
  for (const runtime of runtimesWith('modelOverride', 'unsupported')) {
    const box = element(document, 'div', undefined, 'wb-pref-c');
    box.append(element(document, 'p', t('wb.config.modelUnavailable', { runtime: runtimeName(runtime) }), 'wb-note'));
    appendModelFollowers(box, runtime);
    boxes[runtime] = box;
    modelSettings.append(box);
  }
  const nextStartNote = element(document, 'p', t('wb.settings.nextStartNote'), 'wb-note');
  modelSettings.append(nextStartNote, actions);
  const changes = () => modelDraftChanges(metadata, drafts).filter(change => change.runtime === view);
  select.addEventListener('change', () => {
    if (select.disabled) return;
    view = select.value;
    credentials?.setRuntime(view);
    redrawEngine();
    rows[view]?.showCustom();
    redrawModels();
  });
  function redrawModels() {
    if (rows[view]?.meta.catalogPending) void rows[view].loadCatalog();
    const pending = modelDraftChanges(metadata, drafts);
    const editing = editableRuntimes.includes(view);
    for (const [runtime, box] of Object.entries(boxes)) box.hidden = runtime !== view;
    for (const [runtime, row] of Object.entries(rows)) row.dirty.hidden = !pending.some(change => change.runtime === runtime);
    const hasDraft = pending.some(change => change.runtime === view);
    nextStartNote.hidden = !editing;
    result.hidden = modelResultRuntime !== view;
    actions.hidden = !hasDraft && (result.hidden || !result.textContent);
    undo.hidden = !hasDraft;
    refreshLocks();
  }
  lock(undo, () => savingModels || !writable());
  lock(save, () => savingModels || savingRuntime || !writable() || !changes().length ||
    Boolean(rows[view]?.thresholdInvalid() || rows[view]?.pairInvalid()));
  undo.addEventListener('click', () => {
    const runtime = view, row = rows[runtime];
    if (undo.disabled || !row) return;
    row.resetDraft();
    redrawModels();
  });
  save.addEventListener('click', async () => {
    const pending = changes();
    if (save.disabled || !pending.length) return;
    savingModels = true;
    refreshLocks();
    const applied = [], failures = [], notices = [];
    let waiting = 0;
    let feedback;
    const report = () => {
      const left = pending.filter(change => !applied.includes(change));
      if (!applied.length) return t('wb.settings.saveFailed');
      const list = changes => changes.map(change => modelChangeLabel(change, t, metadata)).join(t('wb.settings.listSep'));
      const saved = left.length ? t('wb.settings.partlySaved', { done: list(applied), left: list(left) }) : t('wb.settings.defaultsSaved');
      return [
        saved,
        ...(applied.some(change => change.action === 'switch-effort') ? [t('wb.settings.effortNextStart')] : []),
        ...(applied.some(change => change.action === 'set-threshold') ? [t('wb.settings.thresholdNextRotation')] : []),
      ].join(' ');
    };
    const messages = () => [
      report(),
      ...(waiting ? [t('wb.settings.savedRestartWaiting', { count: waiting })] : []),
      ...notices,
      ...failures,
    ];
    try {
      const modelChanges = pending.filter(change => change.action === 'switch-model');
      const current = Object.fromEntries(await Promise.all(modelChanges.map(async change =>
        [change.runtime, await confirmationPage(modelFollowerFilter(change.runtime))])));
      if (destroyed || !writable()) return;
      const affected = modelChanges.filter(change => knownGroupTotal(current[change.runtime]) !== 0);
      const danger = affected.length > 0;
      const needsConfirmation = danger || modelChanges.length !== pending.length;
      if (needsConfirmation && !(await confirm(modelSaveConfirmation(pending, t, metadata, current), { title: t('wb.settings.confirm.models'), danger }))) return;
      if (destroyed || !writable()) return;
      modelResultRuntime = pending[0].runtime;
      feedback = modelFeedback.start(save);
      for (const change of pending) {
        const body = { runtime: change.runtime, [change.key]: change.value,
          ...(Object.hasOwn(change, 'effort') && { effort: change.effort }),
          ...(affected.includes(change) && { confirmed: true }),
          ...(change.action === 'set-threshold' && { model: change.model }) };
        if (destroyed) break;
        const accepted = await execute(change.action, body, { confirmed: true });
        if (accepted === false) break;
        applied.push(change);
        waiting += accepted?.data?.waiting ?? 0;
        if (change.action === 'switch-model') failures.push(...await restartFailures(accepted?.data, resultName, t));
        if (change.action === 'set-threshold') {
          const assessment = accepted?.assessment;
          if (assessment?.status === 'above_trigger') notices.push(t('wb.settings.thresholdAboveCompaction', assessment));
          if (assessment?.status === 'unknown') notices.push(t('wb.settings.thresholdCompactionUnknown'));
        }
        if (rows[change.runtime]) {
          const row = rows[change.runtime];
          if (change.action === 'switch-model' && row.meta.session_model) {
            const editor = row.meta.session_model;
            const custom = typeof change.value === 'object';
            editor.current = custom ? accepted.session_model : null;
            row.meta.current_model = custom ? accepted.model : change.value;
            row.meta.current_effort = change.effort ?? null;
          } else {
            Object.assign(row.meta, change.action === 'set-threshold'
              ? { model_thresholds: { ...row.meta.model_thresholds, [change.model]: change.value } }
              : { ['current_' + change.key]: change.value,
                ...(Object.hasOwn(change, 'effort') && { current_effort: change.effort }) });
          }
        }
      }
      feedback.show(messages().join('\n'), applied.length === pending.length && failures.length === 0);
    } catch (error) {
      feedback?.show([...((applied.length || failures.length) ? messages() : []), error.message].join('\n'), false);
    } finally {
      if (applied.length) {
        metadata = Object.fromEntries(Object.entries(rows).map(([runtime, row]) => [runtime, row.meta]));
        // A saved model becomes the threshold's baseline even if another setting failed.
        rows[pending[0].runtime]?.renderThreshold();
        for (const runtime of new Set(applied.map(change => change.runtime))) void rows[runtime]?.checkSavedModel();
      }
      savingModels = false;
      redrawModels();
    }
  });
  function refreshLocks() {
    const current = operation();
    operationNote.hidden = !current;
    operationNote.textContent = runtimeOperationText(current, t);
    for (const { node, lock: fn } of controls) node.disabled = fn();
    dream?.refresh();
    // The credential card follows write access only: Core serializes credential changes with runtime operations itself.
    credentials?.refreshLocks();
  }
  // The server's newest instance data. With nothing in progress, its default runtime is the current one.
  function applyInstance(next) {
    if (!next || destroyed) return;
    instance = next;
    for (const runtime of checked.keys()) {
      if (!unrecorded(runtime)) checked.delete(runtime);
    }
    if (!operation() && typeof next.default_runtime === 'string') baselineRuntime = next.default_runtime;
    dream?.apply(next, baselineRuntime);
    redrawEngine();
    showObservedSwitch(next);
  }
  // ─── Daily dreaming model and effort of the current engine ───
  dream = renderDream(root, { instance, runtimeOptions: runtime => metadata[runtime], document, t, execute, confirm, technical,
    loadCatalog: runtime => rows[runtime]?.loadCatalog(),
    writable: () => !destroyed && writable() });
  redrawEngine(); rows[view]?.showCustom(); redrawModels();
  for (const row of Object.values(rows)) void row.checkSavedModel();
  return {
    destroy() { destroyed = true; engineFeedback.reset(); modelFeedback.reset(); credentials?.destroy(); },
    refreshLocks, selectedRuntime, refreshVersion: drawVersion, applyInstance,
  };
}

/** One global value, loaded and saved through the selected instance's normal action path. */
export function renderHotTtl(root, { metadata = {}, document = root.ownerDocument, t = key => key,
  execute, confirm = async () => false, writable = () => true, lock, refreshLocks = () => {} } = {}) {
  root.replaceChildren();
  const meta = Object.values(metadata).find(m => m?.session_hot_ttl)?.session_hot_ttl;
  const seconds = meta?.seconds;
  let baseline = Number.isFinite(seconds) ? seconds / 60 : null, busy = false;
  const min = meta?.min_minutes ?? 5, max = meta?.max_minutes ?? 1440;
  const editable = () => ['single', 'multi'].includes(meta?.mode) && meta?.read_only === false && !meta?.environment_set;
  const label = element(document, 'label', t('wb.settings.hotTtl.label'), 'wb-fld-l');
  label.setAttribute('for', 'settings-hot-ttl-minutes');
  const input = element(document, 'input', undefined, 'wb-input wb-input-num');
  input.id = 'settings-hot-ttl-minutes'; input.type = 'number'; input.min = String(min); input.max = String(max); input.step = '1';
  input.value = baseline == null ? '' : Number.isInteger(baseline) ? String(baseline) : baseline.toFixed(1);
  let displayedBaseline = input.value;
  input.readOnly = !editable();
  input.setAttribute('aria-describedby', 'settings-hot-ttl-help');
  const save = element(document, 'button', t('btn.save'), 'wb-btn wb-btn-primary');
  save.id = 'settings-save-hot-ttl'; save.type = 'button';
  const row = element(document, 'div', undefined, 'wb-set-inline'); row.append(input, element(document, 'span', t('wb.settings.hotTtl.minutes')), save);
  const help = element(document, 'p', t('wb.settings.hotTtl.help'), 'wb-note'); help.id = 'settings-hot-ttl-help';
  const range = element(document, 'p', '', 'wb-note'); range.id = 'settings-hot-ttl-range';
  const source = element(document, 'p', '', 'wb-note'); source.id = 'settings-hot-ttl-source';
  const result = element(document, 'p', '', 'wb-note'); result.id = 'settings-hot-ttl-result'; result.setAttribute('role', 'status');
  if (!meta || baseline == null) source.textContent = t('wb.unknown');
  else {
    const notes = [];
    if (meta.environment_set) notes.push(t(meta.environment_valid ? 'wb.settings.hotTtl.environment' : 'wb.settings.hotTtl.environmentInvalid'));
    if (meta.mode === 'single') notes.push(t('wb.settings.hotTtl.single'));
    else if (meta.mode !== 'multi') notes.push(t('wb.unknown'));
    if (seconds % 60 !== 0) notes.push(t('wb.settings.hotTtl.exactSeconds', { minutes: Math.floor(seconds / 60), remainder: seconds % 60, seconds }));
    source.textContent = notes.join('\n');
  }
  const minutes = () => input.value.trim() === '' ? NaN : Number(input.value);
  const invalid = () => !Number.isInteger(minutes()) || minutes() < min || minutes() > max;
  const lockInput = () => busy || !writable() || !editable() || baseline == null;
  const lockSave = () => lockInput() || invalid() || input.value === displayedBaseline || minutes() === baseline;
  const redraw = () => {
    input.disabled = lockInput(); save.disabled = lockSave();
    range.textContent = t(editable() && writable() && baseline != null ? 'wb.settings.hotTtl.range' : 'wb.settings.hotTtl.readOnly', { min, max });
  };
  lock?.(input, lockInput); lock?.(save, lockSave);
  input.addEventListener('input', redraw);
  save.addEventListener('click', async () => {
    if (lockSave()) return;
    const value = minutes();
    if (!(await confirm(t('wb.settings.hotTtl.confirm', { minutes: value }), { title: t('wb.settings.confirm.hotTtl'), danger: false }))) return;
    if (lockSave()) return;
    busy = true; redraw();
    try {
      const accepted = await execute('set-session-hot-ttl', { minutes: value }, { confirmed: true });
      if (accepted === false) result.textContent = t('wb.settings.saveFailed');
      else { baseline = value; displayedBaseline = String(value); source.textContent = ''; result.textContent = t('wb.settings.hotTtl.saved'); }
    } catch (error) { result.textContent = error.message; }
    finally { busy = false; redraw(); refreshLocks(); }
  });
  root.append(label, row, help, range, source, result); redraw();
}

function actionSpinner(document) {
  const spinner = icon(document, 'loader', 'xs');
  spinner.classList.add('wb-action-spinner');
  return spinner;
}

function wrapSelect(document, select, className = 'wb-select-wrap') {
  const wrap = element(document, 'span', undefined, className); wrap.append(select, icon(document, 'chev', 'xs'));
  return wrap;
}
