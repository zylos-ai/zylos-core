import { SUPPORTED_RUNTIMES } from '../../runtime-descriptors.js';
import { createGroupDetail } from './detail.js';
import { configText } from './detail-overview.js';
import { reconcileChildren } from './detail-update.js';
import { defaultPair, launchConfigText } from './draft-launch-config.js';
import { createGroupConfig, fetchJson, renderGroupConfig } from './group-config.js';
import { draftConfigValue, launchConfigFromChanges, sameLaunchConfig } from './launch-config.js';
import { element, icon, runtimeName } from './plain-text.js';
import { visibleEffort } from '../runtime-ui.js';
import { runtimeNotFound } from './settings-defaults.js';

/**
 * A started conversation's summary says where its configuration comes from: the global defaults, or this
 * conversation's own choice. A model that follows its engine's default is named as such: while running, the model it
 * runs; otherwise the engine's current default from `meta` (runtime options per engine; left out until read).
 */
function startedText(row, value, level, t, meta = {}) {
  const engine = value?.runtime;
  if (!engine?.data?.desired || engine.ok === false) return configText(row, level, t);
  const running = ['running', 'starting'].includes(row.presence) && row.launchConfig;
  const shown = running ? row.launchConfig : row.target?.runtime ? row.target : null;
  const followsDefault = shown && (running ? shown.mode !== 'override' : shown.model === 'default');
  let config = configText(row, level, t);
  if (followsDefault && level !== 'technical' && !row.customModel) {
    const pair = running ? { model: row.model, effort: row.effort } : defaultPair(meta[shown.runtime], t);
    const model = pair.model;
    const effort = visibleEffort(pair.effort);
    config = [runtimeName(shown.runtime), model ? t('chat.launch.defaultModel', { model }) : t('chat.launch.defaultModelUnknown'),
      effort ? t('wb.term.effort') + ' ' + effort : null].filter(Boolean).join(' · ');
  }
  const own = engine.data.desired.mode === 'override' || value.model?.data?.desired?.mode === 'override'
    || Boolean(value.modelOverrides?.length);
  return t(own ? 'chat.launch.override' : 'chat.launch.followGlobal', { config });
}

/**
 * The AI configuration button beside the composer. For a started conversation it opens the group's saved
 * configuration. For a new conversation (`draft`) it edits the selection sent with the first message: nothing is
 * saved, `onLaunchConfig` receives the selection, and a selection frozen with a send awaiting its outcome is shown
 * but cannot be changed.
 */
export function createConversationConfig({ document, t, request, identity, writable, detail, onConfigSaved,
  onLaunchConfig = () => {} }) {
  const anchor = element(document, 'div', undefined, 'conversation-config-anchor');
  const button = element(document, 'button', undefined, 'wb-btn conversation-config-button');
  const summary = element(document, 'span', '', 'conversation-config-summary');
  const scrim = element(document, 'div', undefined, 'conversation-config-scrim');
  const panel = element(document, 'div', undefined, 'conversation-config-panel');
  const grab = element(document, 'div', undefined, 'conversation-config-grab');
  const title = element(document, 'h3', '', 'conversation-config-title');
  const editor = element(document, 'div');
  button.type = 'button';
  button.setAttribute('aria-haspopup', 'dialog');
  button.setAttribute('aria-controls', 'conversation-config-panel');
  button.setAttribute('aria-expanded', 'false');
  button.append(summary, icon(document, 'chev', 'xs'));
  panel.id = 'conversation-config-panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-labelledby', 'conversation-config-title');
  title.id = 'conversation-config-title';
  grab.setAttribute('aria-hidden', 'true');
  panel.tabIndex = -1;
  panel.append(grab, title, editor);
  anchor.append(button, scrim, panel);
  anchor.hidden = panel.hidden = scrim.hidden = true;
  const phone = document.defaultView?.matchMedia?.('(max-width: 760px)');
  let key = null, owner, current, instance, confirming = false, opening = 0;
  let recheckError = null;
  // The new conversation being configured ({ id, launchConfig, frozen }), its editor and the runtime options read
  // for its summary. draftGeneration drops replies meant for an earlier draft or opening.
  let draft = null, draftConfig = null, draftRevision = 0, draftGeneration = 0, summaryMeta = {};
  // The instance credential list that names a new conversation's chosen credential in its summary, read once per draft.
  let summaryCredentials;
  const controller = createGroupDetail({
    root: panel, document, t, fetch: request, identity, writable, onConfigSaved,
    configView(value) { current = value; draw(); },
  });

  function draw() {
    if (!current) return;
    const { row, config, save } = current;
    const revision = current.draft ? draftRevision : current.revision;
    const label = t('wb.detail.config');
    const meta = { ...summaryMeta, ...loaded(config.state.meta) };
    const text = current.draft
      ? launchConfigText(draft.launchConfig, { defaultRuntime: instance?.default_runtime, meta, credentials: draftCredentials() }, t)
      : startedText(row, config.state.value, detail(), t, meta);
    // With nothing known about the engine or model the chip still names what it opens, not a bare dash.
    summary.textContent = text === '—' ? t('chat.page.configChipUnknown') : text;
    button.title = text;
    button.setAttribute('aria-label', label + ' · ' + text);
    if (current.draft) {
      anchor.hidden = !writable();
      button.disabled = draft.frozen;
    } else button.disabled = false;
    void loadSummary(summaryRuntime());
    if (current.draft && draft.launchConfig?.credential) void loadSummaryCredentials();
    title.textContent = t(current.draft ? 'chat.launch.title' : 'chat.page.aiConfiguration');
    if (panel.hidden) return;
    if (phone?.matches) panel.setAttribute('aria-modal', 'true');
    else panel.removeAttribute('aria-modal');
    const controls = 'select, input, button';
    const focused = [...editor.querySelectorAll(controls)].indexOf(document.activeElement);
    const desired = element(document, 'div');
    const defaultRuntime = instance?.default_runtime;
    const notFound = SUPPORTED_RUNTIMES.filter(id => runtimeNotFound({ instance }, id));
    renderGroupConfig(desired, config, {
      document, t, writable: writable(), defaultRuntime, notFound, rotationThreshold: row.rotationThreshold, cancelFirst: true,
      async onRecheck() {
        const selected = opening;
        try {
          await fetchJson(request, '/api/instance/actions/recheck-runtime-cli', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
          });
          if (selected !== opening) return;
          const updated = await fetchJson(request, '/api/instance');
          if (selected !== opening) return;
          instance = updated;
          if (config.state.error === recheckError) config.state.error = null;
          recheckError = null;
        } catch (error) {
          if (selected !== opening || error.name === 'AbortError') return;
          recheckError = config.state.error = t('status.failed', { error: error.message });
        }
        // The detail controller publishes a revision so a still-blocked form gets a fresh button.
        config.redraw();
      },
      async onSave(changes) {
        if (confirming || !writable()) return;
        if (current.draft) { save(changes); return; }
        confirming = true;
        const selected = opening;
        try {
          // Read the current run before passing the edits to group detail's save handler.
          await controller.reloadConfig(false);
          if (selected === opening) await save(changes);
        } finally {
          if (selected === opening) { confirming = false; draw(); }
        }
      },
      onCancel: () => close(),
      ...(current.draft ? { saveLabel: 'chat.launch.apply', pinModel: false } : {}),
    });
    desired.firstElementChild.dataset.updateKey = [revision, writable(), defaultRuntime, row.rotationThreshold, notFound,
      document.documentElement.lang].join(':');
    reconcileChildren(editor, desired);
    if (focused >= 0 && !panel.contains(document.activeElement)) {
      const replacement = editor.querySelectorAll(controls)[focused];
      (replacement?.disabled ? panel : replacement ?? panel).focus({ preventScroll: true });
    }
  }

  function close({ focus = true, force = false } = {}) {
    if (panel.hidden) return;
    if (!force && (confirming || current?.config.state.busy)) return;
    opening++;
    confirming = false;
    panel.hidden = scrim.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    if (current) {
      current.config.state.draft = {};
      current.config.closeEditor();
    }
    editor.replaceChildren();
    if (focus) button.focus({ preventScroll: true });
  }
  button.addEventListener('pointerdown', event => {
    // On touch browsers the composer can collapse before the ensuing click.
    if (event.button === 0) event.preventDefault();
  });
  async function openPanel() {
    if (!current || !panel.hidden || current.draft && (draft.frozen || !writable())) return;
    panel.hidden = scrim.hidden = false;
    const selected = ++opening;
    button.setAttribute('aria-expanded', 'true');
    if (current.draft) {
      // The editor shows the selection as if it were saved; it stays unreadable until the default engine is known.
      draftConfig.state.value = instance ? draftConfigValue(draft.launchConfig, { defaultRuntime: instance.default_runtime, credentials: draftCredentials() }) : null;
      draftConfig.state.draft = {};
      draftRevision++;
      draftConfig.state.error = draftConfig.state.result = null;
    }
    draw();
    panel.focus({ preventScroll: true });
    const [result] = await Promise.allSettled([
      fetchJson(request, '/api/instance'), current.draft ? null : controller.reloadConfig(true),
    ]);
    if (selected !== opening) return;
    if (result.status === 'fulfilled') instance = result.value;
    else if (current.draft && !instance) {
      draftConfig.state.error = t('wb.readFailed');
      draw();
      return;
    }
    if (current.draft) {
      draftConfig.state.value = draftConfigValue(draft.launchConfig, { defaultRuntime: instance.default_runtime, credentials: draftCredentials() });
      draftRevision++;
    }
    draw();
  }
  button.addEventListener('click', () => {
    if (!panel.hidden) { close(); return; }
    void openPanel();
  });
  function outside(event) {
    if (panel.hidden || event.target.closest?.('.wb-modal-bg')) return;
    if (event.target === scrim || !anchor.contains(event.target)) close({ focus: event.target === scrim });
  }
  function keydown(event) {
    if (panel.hidden || event.defaultPrevented || event.target.closest?.('.wb-modal-bg')) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
    if (event.key !== 'Tab' || !phone?.matches) return;
    const controls = [...panel.querySelectorAll('select:enabled, input:enabled, button:enabled')];
    const first = controls[0], last = controls.at(-1);
    if (!controls.includes(document.activeElement) || document.activeElement === (event.shiftKey ? first : last)) {
      event.preventDefault();
      (event.shiftKey ? last : first)?.focus({ preventScroll: true });
    }
  }
  const loaded = meta => Object.fromEntries(Object.entries(meta ?? {}).filter(([, value]) => value));
  /**
   * The engine whose default model and effort the summary names: a new conversation's chosen or global engine, or the
   * engine of a stopped conversation that follows its default model (it then names that engine's current default).
   */
  function summaryRuntime() {
    if (current?.draft) return draft.launchConfig?.runtime ?? instance?.default_runtime;
    const row = current?.row;
    return !['running', 'starting'].includes(row?.presence) && row?.target?.model === 'default' ? row.target.runtime : null;
  }
  // Read once per engine each time a draft or conversation is opened; a read that fails is tried again when the view
  // is drawn or updated.
  async function loadSummary(runtime) {
    if (!runtime || runtime in summaryMeta) return;
    summaryMeta[runtime] = null;
    const generation = draftGeneration, cache = summaryMeta;
    let value = null;
    try { value = await fetchJson(request, '/api/instance/runtime-options?' + new URLSearchParams({ runtime })); }
    catch { /* The summary leaves the model out until a later read succeeds. */ }
    if (generation !== draftGeneration || cache !== summaryMeta) return;
    if (!Array.isArray(value?.models)) { delete cache[runtime]; return; }
    summaryMeta[runtime] = value;
    draw();
  }
  function draftCredentials() {
    const listed = draftConfig?.state.credentials;
    return Array.isArray(listed) ? listed : summaryCredentials ?? null;
  }
  async function loadSummaryCredentials() {
    if (summaryCredentials !== undefined) return;
    summaryCredentials = null;
    const generation = draftGeneration;
    let list;
    try { list = (await fetchJson(request, '/api/instance/credentials'))?.credentials; }
    catch { /* The summary shows the id until a later draft reads the list. */ }
    if (generation !== draftGeneration || !Array.isArray(list)) return;
    summaryCredentials = list;
    draw();
  }
  function openDraft() {
    const generation = ++draftGeneration;
    const active = () => generation === draftGeneration && draft != null;
    const guarded = async (path, options = {}) => {
      if (!active()) throw Object.assign(new Error('view_changed'), { name: 'AbortError' });
      const value = await fetchJson(request, path, options);
      if (!active()) throw Object.assign(new Error('view_changed'), { name: 'AbortError' });
      return value;
    };
    draftRevision = 0;
    summaryMeta = {};
    summaryCredentials = undefined;
    draftConfig = createGroupConfig({ key: null, request: guarded, t, active, onChange: () => { draftRevision++; draw(); } });
    // A chosen custom model is the editor's own selection, not a saved model name the catalog can check.
    const checkModel = draftConfig.checkModel;
    draftConfig.checkModel = (runtime, model, ...rest) => model && model === draftConfig.state.meta[runtime]?.session_model?.id
      ? void (draftConfig.state.modelCheck = null) : checkModel(runtime, model, ...rest);
    current = { draft: true, row: { rotationThreshold: null }, config: draftConfig, save(changes) {
      if (!active() || draft.frozen) return;
      draft.launchConfig = launchConfigFromChanges(draft.launchConfig, changes);
      // Keep the list the editor read: closing the editor forgets it, and the summary names the choice from it.
      if (Array.isArray(draftConfig.state.credentials)) summaryCredentials = draftConfig.state.credentials;
      onLaunchConfig(draft.launchConfig);
      close();
      draw();
    } };
    draw();
    void (async () => {
      try { instance = await guarded('/api/instance'); }
      catch { return; }
      draw();
    })();
  }
  document.addEventListener('click', outside);
  document.addEventListener('keydown', keydown, true);
  phone?.addEventListener('change', draw);
  return {
    anchor,
    /** A started conversation's group key, or for a new conversation null and { id, launchConfig, frozen }. */
    update(nextKey, nextDraft = null) {
      const nextOwner = identity();
      if (nextKey === key && (nextDraft?.id ?? null) === (draft?.id ?? null) && nextOwner === owner) {
        if (!draft || !nextDraft) return void loadSummary(summaryRuntime());
        const changed = !sameLaunchConfig(draft.launchConfig, nextDraft.launchConfig) || draft.frozen !== Boolean(nextDraft.frozen);
        draft.launchConfig = nextDraft.launchConfig ?? null;
        draft.frozen = Boolean(nextDraft.frozen);
        if (changed) {
          if (draft.frozen) close({ focus: false, force: true });
          draw();
        } else void loadSummary(summaryRuntime());
        return;
      }
      close({ focus: false, force: true });
      controller.close();
      current = null;
      instance = undefined;
      recheckError = null;
      key = nextKey;
      draft = !key && nextDraft ? { id: nextDraft.id, launchConfig: nextDraft.launchConfig ?? null, frozen: Boolean(nextDraft.frozen) } : null;
      draftGeneration++;
      draftConfig = null;
      summaryMeta = {};
      summaryCredentials = undefined;
      owner = nextOwner;
      anchor.hidden = !key && !(draft && writable());
      // The summary of a started conversation names the source of its settings, so the settings are read with it.
      if (key) void controller.open(key, {}, { includeConfig: true });
      else if (draft) openDraft();
    },
    /** Opens the editor, as after a send refused because the chosen configuration is no longer valid. */
    open: () => void openPanel(),
    reload(sessionGroup) {
      if (!key || key !== sessionGroup) return;
      void controller.reloadConfig(!panel.hidden || current?.config.state.value != null);
    },
    close: () => close({ focus: false, force: true }),
    redraw: draw,
    destroy() {
      close({ focus: false, force: true });
      controller.destroy();
      document.removeEventListener('click', outside);
      document.removeEventListener('keydown', keydown, true);
      phone?.removeEventListener('change', draw);
    },
  };
}
