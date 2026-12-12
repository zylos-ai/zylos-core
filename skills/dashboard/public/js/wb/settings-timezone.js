import { element, icon } from './plain-text.js';
import { canonicalTimezoneName, timezoneOptions } from './timezone-names.js';
import { settingsCard } from './settings.js';

export function validTimezone(value) {
  if (typeof value !== 'string' || !value.trim() || canonicalTimezoneName(value.trim()) !== value.trim()) return false;
  try { new Intl.DateTimeFormat(undefined, { timeZone: value.trim() }); return true; } catch { return false; }
}

/** Instance-scoped settings: saving never restarts a service; restarting asks separately. */
export function mountTimezoneSettings(root, { document = root.ownerDocument, t = key => key,
  read, write, restart, confirm = async () => false, writable = () => true, available = () => true, identity = () => '', target = () => null,
  onSaved = () => {} } = {}) {
  const card = settingsCard(document, { icon: 'clock', title: t('wb.settings.timezone.title'), id: 'settings-timezone' });
  const label = element(document, 'label', t('wb.settings.timezone.label'), 'wb-fld-l');
  label.setAttribute('for', 'settings-timezone-value');
  const search = element(document, 'input', undefined, 'wb-input wb-timezone-search');
  search.type = 'search'; search.autocomplete = 'off'; search.hidden = true;
  const input = element(document, 'select', undefined, 'wb-input wb-select'); input.id = 'settings-timezone-value';
  const fallbackOptions = timezoneOptions().map(tz => ({ tz, countries: [] }));
  let options = fallbackOptions, selection = '';
  const tableOptions = () => Array.isArray(model?.timezone_options);
  function setValue(value) {
    options = tableOptions() ? model.timezone_options : fallbackOptions;
    selection = value;
    search.value = '';
    renderOptions();
  }
  function renderOptions() {
    const groups = new Map();
    const normalize = text => text.trim().toLowerCase().replaceAll('_', ' ').replace(/\s+/g, ' ');
    const query = normalize(search.value);
    let hasSelection = false;
    for (const { tz, countries, search_terms = [] } of options) {
      const matches = normalize(tz).includes(query) || countries.some(code => code.toLowerCase() === query)
        || search_terms.some(term => normalize(term).includes(query));
      if (!matches) continue;
      const region = tz.includes('/') ? tz.split('/')[0] : 'UTC';
      if (!groups.has(region)) { const group = element(document, 'optgroup'); group.label = region; groups.set(region, group); }
      const name = countries.length ? `${tz} (${countries.join(', ')})` : tz;
      const option = element(document, 'option', name); option.value = tz; groups.get(region).append(option);
      if (tz === selection) hasSelection = true;
    }
    input.replaceChildren(...groups.values());
    if (!hasSelection) {
      const message = groups.size ? 'choose' : 'noMatches';
      const original = element(document, 'option', query ? t('wb.settings.timezone.' + message) : selection || '—');
      original.value = query ? '' : selection; original.disabled = true;
      input.prepend(original);
    }
    input.value = hasSelection || !query ? selection : '';
  }
  const canSave = () => Boolean(input.selectedOptions[0] && !input.selectedOptions[0].disabled)
    && (tableOptions() || validTimezone(input.value));
  input.setAttribute('aria-describedby', 'settings-timezone-help settings-timezone-unsupported');
  const save = element(document, 'button', t('btn.save'), 'wb-btn wb-btn-primary'); save.id = 'settings-timezone-save'; save.type = 'button';
  const selectWrap = element(document, 'span', undefined, 'wb-select-wrap'); selectWrap.append(input, icon(document, 'chev', 'xs'));
  const row = element(document, 'div', undefined, 'wb-set-inline wb-timezone-controls'); row.append(selectWrap, save);
  const help = element(document, 'p', t('wb.settings.timezone.help'), 'wb-note'); help.id = 'settings-timezone-help';
  const policy = element(document, 'p', '', 'wb-note'); policy.id = 'settings-timezone-policy';
  const unsupported = element(document, 'p', '', 'wb-note'); unsupported.id = 'settings-timezone-unsupported'; unsupported.setAttribute('role', 'status');
  const notice = element(document, 'p', '', 'wb-note'); notice.id = 'settings-timezone-result'; notice.setAttribute('role', 'status');
  const pending = element(document, 'div', undefined, 'wb-timezone-pending'); pending.id = 'settings-timezone-pending'; pending.hidden = true;
  const pendingTitle = element(document, 'p', t('wb.settings.timezone.restartNeeded'), 'wb-note');
  const list = element(document, 'ul'); list.id = 'settings-timezone-services';
  const discovery = element(document, 'p', '', 'wb-note');
  const restartButton = element(document, 'button', t('wb.settings.timezone.restart'), 'wb-btn'); restartButton.type = 'button'; restartButton.id = 'settings-timezone-restart';
  const retry = element(document, 'button', t('wb.settings.timezone.retry'), 'wb-btn'); retry.type = 'button'; retry.id = 'settings-timezone-retry';
  const restartNotice = element(document, 'p', '', 'wb-note wb-action-result');
  restartNotice.setAttribute('role', 'status');
  const pendingActions = element(document, 'div', undefined, 'wb-set-inline'); pendingActions.append(restartButton, retry, restartNotice);
  pending.append(pendingTitle, list, discovery);
  const notes = element(document, 'p', t('wb.settings.timezone.notes'), 'wb-note');
  card.card.append(search, label, row, help, policy, unsupported, notice, pending, pendingActions, notes); root.append(card.card);
  let generation = 0, owner = null, loaded = false, busy = false, saved = false, model = null, restartAttempted = false;
  let restartUnconfirmed = false;
  const current = (token, machine) => generation === token && owner === machine && identity() === machine;
  const editable = () => loaded && owner === identity() && model?.writable === true && writable() && available();
  const serviceName = name => ({ scheduler: t('wb.settings.timezone.scheduler'),
    'activity-monitor': t('wb.settings.timezone.activityMonitor'), 'c4-dispatcher': t('wb.settings.timezone.dispatcher') })[name] ?? name;
  const services = () => Array.isArray(model?.restart_services) ? model.restart_services : [];
  function render() {
    card.label.textContent = t('wb.settings.timezone.title'); label.textContent = t('wb.settings.timezone.label');
    help.textContent = t('wb.settings.timezone.help'); notes.textContent = t('wb.settings.timezone.notes');
    save.textContent = t('btn.save'); restartButton.textContent = t('wb.settings.timezone.restart'); retry.textContent = t('wb.settings.timezone.retry');
    search.placeholder = t('wb.settings.timezone.search');
    search.setAttribute('aria-label', search.placeholder);
    search.hidden = !tableOptions();
    search.disabled = busy || !editable();
    input.disabled = busy || !editable();
    save.disabled = busy || !editable() || !canSave();
    policy.textContent = !loaded ? '' : !writable() ? t('wb.settings.timezone.readOnlyRemote')
      : !model.writable ? t('wb.settings.timezone.readOnly')
      : model.tz == null ? t('wb.settings.timezone.unknown') : '';
    unsupported.hidden = !model?.configured_tz_outside_table;
    unsupported.textContent = unsupported.hidden ? '' : t('wb.settings.timezone.outsideTable');
    pending.hidden = !saved;
    pendingActions.hidden = !saved && !restartNotice.textContent;
    restartButton.hidden = !saved || (model?.restart_status === 'known' && !services().length);
    retry.hidden = !saved || model?.restart_status === 'known';
    pendingTitle.textContent = t(restartUnconfirmed ? 'wb.settings.timezone.onlineServices' : 'wb.settings.timezone.restartNeeded');
    pendingTitle.hidden = restartUnconfirmed && !services().length;
    list.replaceChildren(...services().map(service => element(document, 'li', serviceName(service.name))));
    const known = model?.restart_status === 'known';
    discovery.hidden = restartUnconfirmed;
    discovery.textContent = t(!known ? 'wb.settings.timezone.discoveryUnknown' : services().length ? 'wb.settings.timezone.restartExplain' : 'wb.settings.timezone.noRestart');
    retry.disabled = busy || !editable();
    restartButton.disabled = busy || !editable() || !known || !services().length || input.value.trim() !== model?.tz;
  }
  function errorText(error, fallback) {
    const keys = { invalid_timezone: 'invalid', timezone_changed: 'changed',
      forbidden: 'readOnlyRemote', timezone_unavailable_on_host: 'hostUnsupported',
      service_discovery_unavailable: 'discoveryUnknown', confirmation_required: 'confirmationRequired' };
    return t('wb.settings.timezone.' + (keys[error?.code || error?.message] ?? fallback));
  }
  function invalidate() {
    restartButton.removeAttribute('aria-busy');
    generation++; owner = null; loaded = false; busy = false; saved = false; model = null; restartAttempted = false;
    restartUnconfirmed = false;
    setValue(''); notice.textContent = ''; showRestart(''); render();
  }
  async function refresh() {
    invalidate(); const token = generation, machine = owner = identity();
    busy = true; render();
    try {
      const value = await read();
      if (!current(token, machine)) return;
      if (!value || typeof value.writable !== 'boolean') throw Error('invalid_timezone_settings');
      model = value; loaded = true; setValue(value.tz ?? '');
    } catch (error) { if (current(token, machine)) notice.textContent = errorText(error, 'readFailed'); }
    finally { if (current(token, machine)) { busy = false; render(); } }
  }
  const confirmation = text => { const remote = target(); return remote ? `${text}\n${t('confirm.remote_target', { agent: remote })}` : text; };
  search.addEventListener('input', () => { renderOptions(); render(); });
  input.addEventListener('change', () => { selection = input.value; render(); });
  save.addEventListener('click', async () => {
    if (busy || !editable() || !canSave()) return;
    const tz = input.value.trim(), token = generation, machine = owner;
    busy = true; render();
    try {
      if (!(await confirm(confirmation(t('wb.settings.timezone.saveConfirm', { tz })), { title: t('wb.settings.confirm.timezone'), danger: false }))) return;
      if (!current(token, machine) || !editable()) return;
      const value = await write({ tz });
      if (!current(token, machine)) return;
      restartUnconfirmed = false;
      showRestart('');
      model = value; restartAttempted = false; setValue(value.tz ?? tz); saved = true; notice.textContent = t('wb.settings.timezone.saved');
      onSaved(value.tz);
    } catch (error) { if (current(token, machine)) notice.textContent = errorText(error, 'saveFailed'); }
    finally { if (current(token, machine)) { busy = false; render(); } }
  });
  function applyRestartProgress(value) {
    restartAttempted = true;
    model = { ...model, restart_services: value.restart_services ?? model.restart_services, restart_status: value.restart_status ?? model.restart_status };
  }
  function showRestart(text, failure = false) {
    restartNotice.textContent = text;
    restartNotice.classList.toggle('wb-status-error', failure);
  }
  async function reconcileRestart(tz, token, machine, confirmedServices) {
    restartUnconfirmed = true;
    showRestart(t('wb.settings.timezone.restartChecking'));
    render();
    try {
      const value = await read();
      if (!current(token, machine)) return;
      if (!value || typeof value.writable !== 'boolean') throw Error('invalid_timezone_settings');
      model = value; setValue(value.tz ?? '');
      if (value.tz !== tz) {
        saved = false;
        showRestart(t('wb.settings.timezone.changed'));
      } else if (value.restart_status !== 'known') {
        showRestart(t('wb.settings.timezone.restartUnverified'));
      } else {
        // Discovery reports online candidates. An absent process does not prove a restart.
        const remaining = services().filter(service => confirmedServices.includes(service.name));
        model = { ...value, restart_services: remaining };
        showRestart(remaining.length
          ? t('wb.settings.timezone.restartCandidates', { services: remaining.map(service => serviceName(service.name)).join(', ') })
          : t('wb.settings.timezone.restartNoCandidates'));
      }
    } catch {
      if (current(token, machine)) showRestart(t('wb.settings.timezone.restartUnverified'));
    }
  }
  restartButton.addEventListener('click', async () => {
    if (restartButton.disabled || !saved || !editable()) return;
    const tz = model.tz, token = generation, machine = owner;
    const confirmedServices = services().map(service => service.name);
    busy = true; render();
    try {
      const body = t('wb.settings.timezone.restartConfirm', { tz, services: confirmedServices.map(serviceName).join('\n') });
      if (!(await confirm(confirmation(body), { title: t('wb.settings.confirm.timezoneRestart'), danger: false }))) return;
      if (!current(token, machine) || !editable() || input.value.trim() !== tz) return;
      showRestart(t('wb.settings.timezone.restarting'));
      restartButton.setAttribute('aria-busy', 'true');
      let value;
      try {
        value = await restart({ tz, confirm: true, services: confirmedServices });
      } catch (error) {
        if (!current(token, machine)) return;
        if (Array.isArray(error?.result?.failed) || (error?.status >= 400 && error.status < 500)) {
          value = { ...error.result, error: error.result?.error ?? { code: error.code } };
        } else {
          await reconcileRestart(tz, token, machine, confirmedServices);
          return;
        }
      }
      if (!current(token, machine)) return;
      if (!value || (typeof value.ok !== 'boolean' && !value.error && !value.failed?.length)) {
        await reconcileRestart(tz, token, machine, confirmedServices);
        return;
      }
      if (Array.isArray(value.restart_services)) {
        restartUnconfirmed = false;
        applyRestartProgress(value);
      }
      if (value.failed?.length) showRestart(t('wb.settings.timezone.restartFailed', { services: value.failed.map(service => serviceName(service.name)).join(', ') }), true);
      else if (value.error || value.ok === false) showRestart(errorText({ code: value.error?.code ?? value.error }, 'restartError'), true);
      else { saved = false; showRestart(t('wb.settings.timezone.restarted')); }
      render();
    } finally {
      if (current(token, machine)) {
        restartButton.removeAttribute('aria-busy');
        busy = false;
        render();
      }
    }
  });
  retry.addEventListener('click', async () => {
    if (busy || !saved || !editable()) return;
    const token = generation, machine = owner;
    const pendingServices = restartAttempted ? new Set(services().map(service => service.name)) : null;
    busy = true; render();
    try {
      const value = await read();
      if (!current(token, machine)) return;
      if (value.tz !== model.tz) { saved = false; notice.textContent = t('wb.settings.timezone.changed'); }
      else if (pendingServices) value.restart_services = (value.restart_services ?? []).filter(service => pendingServices.has(service.name));
      model = value; setValue(value.tz ?? '');
    } catch (error) { if (current(token, machine)) notice.textContent = errorText(error, 'readFailed'); }
    finally { if (current(token, machine)) { busy = false; render(); } }
  });
  render();
  return { refresh, invalidate, refreshLocks: render };
}
