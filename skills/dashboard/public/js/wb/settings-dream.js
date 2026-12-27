import { catalogMessage, effortAfterModelChange, effortOptionState, modelEfforts, modelOptionState } from '../runtime-ui.js';
import { element, icon, runtimeName } from './plain-text.js';
import { settingsCard } from './settings.js';

const effortText = (value, t) => { const key = 'effort.' + value, label = t(key); return label && label !== key ? label : value; };
const KINDS = ['model', 'effort'];

/**
 * Whether dreaming runs automatically, for the whole workspace (`instance.dream_enabled`, the same under every
 * runtime; a machine that does not report it shows no switch), then the daily dreaming model and effort of the instance's current runtime. `instance.defaults[runtime].dream`
 * carries what is saved (`model`/`effort`, null meaning the runtime default), the defaults and the efforts the
 * runtime accepts for the effective model; the model list and the efforts of other models come from that runtime's
 * current options (`runtimeOptions(runtime)`), whose catalog may arrive after the card is drawn: `loadCatalog(runtime)`
 * asks for it (a promise settling when that read ends) and `refreshModels()` shows it.
 */
export function renderDream(root, { instance, runtimeOptions = () => null, loadCatalog = () => {}, document = root.ownerDocument,
  t = key => key, execute, confirm = async () => false, writable = () => true, technical = () => false } = {}) {
  const { card } = settingsCard(document, { icon: 'moon', title: t('wb.settings.dream.title'),
    sub: technical() ? 'zylos config memory_dream_enabled / memory_dream_model / memory_dream_effort' : '' });
  card.id = 'settings-dream';
  const body = element(document, 'div', undefined, 'wb-pref-c');
  const result = element(document, 'span', '', 'wb-note wb-action-result');
  result.id = 'settings-dream-result'; result.setAttribute('role', 'status');
  // Automatic dreaming: one switch for the workspace, kept outside the runtime's fields so a runtime change leaves it.
  const toggleRow = element(document, 'div', undefined, 'wb-pref-c wb-dream-enabled');
  const toggleLabel = element(document, 'label', undefined, 'wb-switch-l');
  const toggle = element(document, 'input', undefined, 'wb-switch');
  toggle.id = 'settings-dream-enabled'; toggle.type = 'checkbox'; toggle.setAttribute('role', 'switch');
  toggleLabel.append(toggle, element(document, 'span', t('wb.settings.dream.enabled')));
  const toggleNote = element(document, 'p', '', 'wb-note'); toggleNote.id = 'settings-dream-enabled-note';
  toggle.setAttribute('aria-describedby', toggleNote.id);
  const toggleResult = element(document, 'span', '', 'wb-note wb-action-result');
  toggleResult.id = 'settings-dream-enabled-result'; toggleResult.setAttribute('role', 'status');
  toggleRow.append(toggleLabel, toggleNote, toggleResult);
  card.append(toggleRow, body);
  root.append(card);
  let runtime = instance?.default_runtime ?? null, saved = null, busy = false, view = null, enabled = null, switching = false;

  function drawEnabled() {
    enabled = typeof instance?.dream_enabled === 'boolean' ? instance.dream_enabled : null;
    toggleRow.hidden = enabled === null;
    toggle.checked = enabled === true;
    toggleNote.textContent = enabled === null ? '' : t(enabled ? 'wb.settings.dream.enabledOn' : 'wb.settings.dream.enabledOff');
  }
  // The switch shows the saved value until the server accepts a new one; a cancel or failure puts it back.
  async function setEnabled(next) {
    toggle.checked = enabled === true;
    if (busy || switching || enabled === null || next === enabled || !writable()) return;
    if (!(await confirm(t(next ? 'wb.settings.dream.confirmOn' : 'wb.settings.dream.confirmOff'),
      { title: t('wb.settings.confirm.dream'), danger: false }))) return;
    if (busy || switching || !writable()) return;
    switching = true; toggleResult.textContent = ''; refresh();
    let message = t('wb.settings.saveFailed'), accepted = null;
    try {
      const reply = await execute('set-dream-enabled', { enabled: next }, { confirmed: true });
      if (typeof reply?.dream_enabled === 'boolean') { accepted = reply.dream_enabled; message = t('wb.settings.dream.enabledSaved'); }
    } catch (error) { message = error.message; }
    finally {
      switching = false;
      if (accepted !== null) instance = { ...instance, dream_enabled: accepted };
      drawEnabled();
      toggleResult.textContent = message;
      refresh();
    }
  }
  toggle.addEventListener('change', () => { void setEnabled(toggle.checked); });

  const defaultText = kind => t('wb.settings.dream.default', { value: kind === 'model' ? saved.default_model : effortText(saved.default_effort, t) });
  function option(select, value, text, disabled = false) {
    const node = element(document, 'option', text); node.value = value; node.disabled = disabled; select.append(node);
  }
  function draw() {
    body.replaceChildren();
    saved = runtime ? instance?.defaults?.[runtime]?.dream ?? null : null;
    view = null;
    if (!saved) { body.append(element(document, 'p', t('wb.unknown'), 'wb-note')); return; }
    body.append(element(document, 'p', t('wb.settings.dream.note', { runtime: runtimeName(runtime) }), 'wb-note'));
    // Model: the existing picker's list and custom entry, with "default (model)" standing for no saved value.
    const model = element(document, 'select', undefined, 'wb-input wb-select'); model.id = 'settings-dream-model';
    model.setAttribute('aria-label', t('wb.settings.dream.model'));
    option(model, '', defaultText('model'));
    const meta = runtimeOptions(runtime) ?? { runtime, models: [] };
    const models = modelOptionState({ ...meta, current_model: saved.model });
    for (const item of models.options) if (item.value !== '') option(model, item.value, item.labelKey ? t(item.labelKey) : item.label);
    // Catalog status below the fields, with the model editor's Retry for a catalog that failed to load.
    const catalogNote = element(document, 'span', meta.catalogPending ? t('wb.catalog.loading')
      : meta.catalog_error ? catalogMessage(meta.catalog_error, t) : '', 'wb-note');
    catalogNote.id = 'settings-dream-catalog'; catalogNote.setAttribute('role', 'status');
    const retry = element(document, 'button', t('wb.catalog.retry'), 'wb-btn wb-btn-sm'); retry.type = 'button';
    retry.id = 'settings-dream-catalog-retry';
    retry.hidden = !(meta.combined_model_effort && meta.catalog_error && !meta.catalogPending);
    const catalog = element(document, 'div', undefined, 'wb-action-row'); catalog.append(catalogNote, retry);
    catalog.hidden = !catalogNote.textContent;
    const custom = element(document, 'input', undefined, 'wb-input'); custom.id = 'settings-dream-model-custom';
    custom.placeholder = t('actions.model_placeholder'); custom.setAttribute('aria-label', t('actions.custom'));
    model.value = saved.model == null ? '' : models.custom ? '__custom__' : saved.model;
    custom.value = saved.model != null && models.custom ? models.customValue : '';
    custom.hidden = model.value !== '__custom__';
    // Effort: the efforts the selected model accepts. The saved (or default) model's list and default come from Core,
    // with an unavailable saved value shown as such; another model's list comes from the runtime's options.
    const effort = element(document, 'select', undefined, 'wb-input wb-select'); effort.id = 'settings-dream-effort';
    effort.setAttribute('aria-label', t('wb.settings.dream.effort'));
    const field = (text, ...children) => {
      const box = element(document, 'label', undefined, 'wb-model-field');
      box.append(element(document, 'span', text, 'wb-fld-l'), ...children);
      return box;
    };
    const effortField = field(t('wb.settings.dream.effort'), wrap(effort));
    const effective = saved.model ?? saved.default_model;
    const selectedModel = () => model.value === '__custom__' ? custom.value.trim() : model.value || saved.default_model;
    // Another model's efforts are unknown (null) until the runtime's catalog has loaded, unlike a model without efforts.
    const effortsOf = id => id === effective ? saved.efforts
      : modelEfforts(meta, id) ?? (meta.catalogPending || meta.catalog_error ? null : []);
    // The effort the user picked in this draft (null for Default); undefined until they pick one.
    let chosen, unknown = false;
    function fillEffort(id, current) {
      const own = id === effective, known = effortsOf(id), list = known ?? [];
      unknown = !known;
      effort.replaceChildren();
      option(effort, '', own ? defaultText('effort') : t('wb.settings.dream.defaultPlain'));
      const efforts = effortOptionState({ runtime, efforts_by_model: { '*': list }, catalog_strict: true }, '*', current,
        value => effortText(value, t));
      for (const item of efforts.options) {
        if (item.value === '' && current == null) continue;
        option(effort, item.value, item.labelKey ? t(item.labelKey, item.labelParams) : effortText(item.value, t), item.disabled);
      }
      effort.value = current == null || !list.includes(current) ? '' : current;
      if (current != null && !list.includes(current)) effort.selectedIndex = 1;
      effortField.hidden = !list.length;
      return list;
    }
    fillEffort(effective, saved.effort);
    const fields = element(document, 'div', undefined, 'wb-model-fields');
    fields.append(field(t('wb.settings.dream.model'), wrap(model), custom), effortField);
    const save = element(document, 'button', t('btn.save'), 'wb-btn wb-btn-primary'); save.type = 'button'; save.id = 'settings-dream-save';
    const reset = element(document, 'button', t('wb.settings.dream.reset'), 'wb-btn'); reset.type = 'button'; reset.id = 'settings-dream-reset';
    const actions = element(document, 'div', undefined, 'wb-action-row'); actions.append(save, reset, result);
    body.append(fields, catalog, actions);
    // While the selected model's efforts are unknown, only an explicit Default is sent; Core keeps the saved effort
    // on a model save where the new model accepts it.
    const draft = () => ({
      model: model.value === '__custom__' ? custom.value.trim() || null : model.value || null,
      effort: unknown ? (chosen === null ? null : saved.effort)
        : effort.options[effort.selectedIndex]?.disabled ? saved.effort : effort.value || null,
    });
    const changes = () => { const next = draft(); return KINDS.filter(kind => next[kind] !== saved[kind]).map(kind => ({ kind, value: next[kind] })); };
    // A model change keeps the picked (or saved) effort only where the new model accepts it, falling back to the saved
    // effort and then the default; a picked Default stays Default.
    const followModel = () => {
      const id = selectedModel(), list = effortsOf(id), wanted = chosen === undefined ? saved.effort : chosen;
      fillEffort(id, !list || wanted == null || (id === effective && wanted === saved.effort) ? wanted
        : effortAfterModelChange(list, wanted, saved.effort ?? '') || null);
    };
    view = { model, custom, effort, save, reset, changes, draft, followModel,
      chosen: () => chosen, choose: value => { chosen = value; } };
    model.addEventListener('change', () => { custom.hidden = model.value !== '__custom__'; if (!custom.hidden) custom.focus(); followModel(); refresh(); });
    custom.addEventListener('input', () => { followModel(); refresh(); });
    effort.addEventListener('change', () => { chosen = effort.value || null; refresh(); });
    save.addEventListener('click', () => submit(changes()));
    reset.addEventListener('click', () => submit(KINDS.filter(kind => saved[kind] != null).map(kind => ({ kind, value: null }))));
    retry.addEventListener('click', () => {
      const shown = view;
      catalogNote.textContent = t('wb.catalog.loading'); retry.hidden = true;
      // A finished load redraws the card; one that never started leaves the failure to show again.
      Promise.resolve(loadCatalog(runtime)).finally(() => { if (view === shown) redrawKeepingEdit(); });
    });
    refresh();
    if (meta.catalogPending) void loadCatalog(runtime);
  }

  // Puts an edited model and a picked effort back after a redraw, as far as the new lists offer them. An effort the
  // card changed only because a model lacked it (or its list was still loading) is not replayed.
  function restore(next, chosen) {
    const offered = (select, value) => Array.from(select.children).some(node => node.value === value && !node.disabled);
    const { model, custom } = view;
    view.choose(chosen);
    if (next.model !== saved.model) {
      if (next.model == null) model.value = '';
      else if (offered(model, next.model)) model.value = next.model;
      else if (offered(model, '__custom__')) { model.value = '__custom__'; custom.value = next.model; }
      custom.hidden = model.value !== '__custom__';
    }
    view.followModel();
    refresh();
  }

  async function submit(pending) {
    if (busy || switching || !pending.length || !writable()) return;
    const target = runtime;
    const describe = ({ kind, value }) => t('wb.settings.dream.change.' + kind,
      { value: value == null ? defaultText(kind) : kind === 'effort' ? effortText(value, t) : value });
    if (!(await confirm([t('wb.settings.dream.confirm', { runtime: runtimeName(target) }), ...pending.map(describe)].join('\n'),
      { title: t('wb.settings.confirm.dream'), danger: false }))) return;
    if (busy || switching || target !== runtime || !writable()) return;
    busy = true; refresh();
    let message = t('wb.settings.saveFailed'), latest = null;
    try {
      for (const { kind, value } of pending) {
        const accepted = await execute(kind === 'model' ? 'set-dream-model' : 'set-dream-effort', { runtime: target, [kind]: value }, { confirmed: true });
        if (accepted === false) break;
        latest = accepted?.dream ?? latest;
        message = t('wb.settings.dream.saved');
      }
    } catch (error) { message = latest ? [t('wb.settings.dream.saved'), error.message].join('\n') : error.message; }
    finally {
      busy = false;
      if (latest && target === runtime) {
        instance = { ...instance, defaults: { ...instance?.defaults, [target]: { ...instance?.defaults?.[target], dream: latest } } };
        draw();
      }
      result.textContent = message;
      refresh();
    }
  }

  function refresh() {
    const locked = busy || switching || !writable();
    toggle.disabled = locked || enabled === null;
    if (!view) return;
    for (const node of [view.model, view.custom, view.effort]) node.disabled = locked;
    view.save.disabled = locked || !view.changes().length || (view.model.value === '__custom__' && !view.custom.value.trim());
    view.reset.disabled = locked || (saved.model == null && saved.effort == null);
  }

  function redrawKeepingEdit() {
    const next = view.draft(), chosen = view.chosen();
    draw();
    if (view) restore(next, chosen);
  }

  drawEnabled();
  draw();
  refresh();
  return {
    refresh,
    /** A runtime's options changed (its catalog arrived or failed): redraw this one's lists, keeping any edit. */
    refreshModels(changed) {
      if (!view || changed !== runtime) return;
      redrawKeepingEdit();
    },
    /** Newer instance data, or the runtime that is now current: the card follows the instance's current runtime. */
    apply(next, current = next?.default_runtime) {
      if (next) instance = next;
      if (!switching) { drawEnabled(); refresh(); }
      if (!current || busy) return;
      if (current !== runtime) { runtime = current; result.textContent = ''; draw(); return; }
      // Instance pushes repeat; a value saved elsewhere replaces the shown one unless it is being edited.
      const latest = instance?.defaults?.[runtime]?.dream ?? null;
      if (JSON.stringify(latest) !== JSON.stringify(saved) && !view?.changes().length) draw();
    },
  };
}

function wrap(select) {
  const box = element(select.ownerDocument, 'span', undefined, 'wb-select-wrap');
  box.append(select, icon(select.ownerDocument, 'chev', 'xs'));
  return box;
}
