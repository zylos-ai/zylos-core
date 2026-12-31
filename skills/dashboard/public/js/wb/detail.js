import { SUPPORTED_RUNTIMES } from '../../runtime-descriptors.js';
import { groupDetailPath } from './group-data.js';
import { visibleEffort } from '../runtime-ui.js';
import { instantSeconds } from './api-time.js';
import { listen, reconcileChildren } from './detail-update.js';
import { element, fallbackName, icon, runtimeName } from './plain-text.js';
import { olderRow } from './older-row.js';
import { channelIcon, platformLabel, statePill } from './board.js';
import { detailDisplayRow, groupEventCount, rawKey, renderOverview } from './detail-overview.js';
import { createTimelineLoader, isInvalidCursor, renderTimeline } from './detail-timeline.js';
import { recentWindow } from './timeline-rows.js';
import { createGroupConfig, fetchJson, renderGroupConfig, responseError } from './group-config.js';
import { renderNameEditor } from './name-edit.js';
import { formatZoned, zonedDay } from './instance-zone.js';
import { money } from './instance-strip.js';
import { runtimeNotFound } from './settings-defaults.js';

export function resolveDetailRow(selection, snapshot = {}) {
  const item = typeof selection === 'string' || selection == null ? { sessionGroup: selection } : selection;
  const key = item.sessionGroup;
  const found = snapshot.rows?.find(row => row.sessionGroup === key);
  if (found) return { row: found, historical: false };
  if (item.state && Object.hasOwn(item, 'live')) return { row: item, historical: true };
  const name = typeof item.name === 'string' ? { displayName: item.name } : item.name;
  return { row: olderRow(key, { name, listKnown: false }), historical: true };
}

function hasRunningTarget(row) {
  return ['running', 'starting'].includes(row.presence) && Boolean(row.live?.runId);
}

// A default stop waits in the supervisor until the run finishes its turn and is idle. Until the supervisor writes the
// stop fence (then the state pill shows stopping) nothing readable says a stop is waiting, so the page remembers the
// accepted stop for that run. It applies only while the group shows that same running run, and is forgotten after the
// CLI's default wait. A row without a run (such as the list row a detail first opens with) must not drop it, and a new
// run never matches it because run IDs are not reused.
export const STOP_WAIT_MS = 300_000;
const pendingStops = new Map();

export function rememberGroupStop(sessionGroup, runId, at = Date.now(), pending = pendingStops) {
  if (sessionGroup && runId) pending.set(sessionGroup, { runId, at });
}

export function groupStopPending(row, now = Date.now(), pending = pendingStops) {
  const key = row?.sessionGroup, entry = key ? pending.get(key) : null;
  if (!entry) return false;
  if (now - entry.at >= STOP_WAIT_MS) {
    pending.delete(key);
    return false;
  }
  return hasRunningTarget(row) && row.live.runId === entry.runId;
}

// The accepted-stop line belongs to the run the supervisor accepted, which can differ from the submitted run when the
// group switched between the reread and the post. It stays while that stop is waiting, including while the page still
// shows the submitted run it has not yet seen replaced, and goes when the wait ends or the group shows the run is over.
export function groupStopLineCurrent(row, line, now = Date.now(), pending = pendingStops) {
  const entry = line && row?.sessionGroup ? pending.get(row.sessionGroup) : null;
  if (!entry || entry.runId !== line.runId) return false;
  if (now - entry.at < STOP_WAIT_MS && hasRunningTarget(row) && row.live.runId === line.submittedRun) return true;
  return groupStopPending(row, now, pending);
}

export function groupActionButtons(row, writable = true, { stopPending = false } = {}) {
  const running = hasRunningTarget(row);
  const origin = row.sessionGroup == null || row.sessionGroup === 'origin';
  const buttons = ['interrupt', 'chop-chop', 'restart'].map(action => ({ action,
    disabled: !writable || (!running && !(origin && action === 'restart')),
    reason: !writable ? 'wb.readOnly' : !running && !(origin && action === 'restart')
      ? (action === 'restart' ? 'wb.actions.alreadyStopped' : 'wb.actions.targetRequired') : null,
  }));
  // Stop is a multi-session action for groups other than Origin; Origin and the single-mode row have no stop.
  if (!origin) {
    buttons.push({ action: 'stop', disabled: !writable || !running || stopPending,
      reason: !writable ? 'wb.readOnly' : !running ? 'wb.actions.stopNotRunning' : stopPending ? 'wb.actions.stopPending' : null });
  }
  return buttons;
}

export function groupStopText(value, t = key => key) {
  if (value?.ok === true && ['accepted', 'already_accepted'].includes(value.result)) return t('wb.actions.stopAccepted');
  if (value?.ok === true && value.result === 'not_running') return t('wb.actions.stopNotRunning');
  return groupActionText(value, t);
}

export function groupActionText(value, t = key => key) {
  if (value?.messageKey && !Array.isArray(value.steps)) return t(value.messageKey, value.messageParams);
  if (value?.submission === 'not_submitted') {
    const reason = value.reason ?? (value.error ? responseError(value) : '');
    return t('wb.actions.notSubmitted') + (reason ? ' · ' + reason : '');
  }
  if (value?.unknown || value?.submission === 'unknown') return t('wb.actions.unknown');
  if (value?.result === 'already_stopped') return t('wb.actions.alreadyStopped');
  if (value?.result === 'stale_target' || value?.code === 'stale_target' || value?.reason === 'stale_target') {
    return t('wb.actions.staleTarget', { runId: value.currentRunId ?? '' });
  }
  if (Array.isArray(value?.steps)) return value.steps.map((step, index) => `${index + 1}: ${groupActionText(step, t)}`).join(' · ');
  if (value?.ok === false || value?.error) return responseError(value, value.code ?? value.reason ?? value.rejectionCode ?? 'rejected');
  const result = value?.result ?? value?.submission;
  if (['accepted', 'submitted'].includes(result)) return t('wb.actions.' + result);
  return String(result ?? value?.code ?? value?.reason ?? t('wb.actions.submitted'));
}

const actionIcons = { interrupt: 'stop', 'chop-chop': 'nudge', restart: 'restart', stop: 'power' };

/**
 * In-page confirmation in the dashboard's own style; resolves true only on the explicit action.
 * With `checkbox: { label }` it shows one unticked option and resolves `{ checked }` on the action, false otherwise.
 */
export function confirmDialog(document, { title, body, ok, cancel, danger = true, checkbox }) {
  if (!document.body) {
    const confirmed = Boolean(globalThis.confirm?.(body));
    return Promise.resolve(checkbox && confirmed ? { checked: false } : confirmed);
  }
  return new Promise(resolve => {
    const backdrop = element(document, 'div', undefined, 'wb-modal-bg');
    const dialog = element(document, 'div', undefined, 'wb-modal wb-confirm-dialog');
    dialog.setAttribute('role', 'alertdialog'); dialog.setAttribute('aria-modal', 'true');
    const no = element(document, 'button', cancel, 'wb-btn'), yes = element(document, 'button', ok, danger ? 'wb-btn wb-btn-danger' : 'wb-btn wb-btn-primary');
    no.type = yes.type = 'button';
    const actions = element(document, 'div', undefined, 'wb-modal-acts'); actions.append(no, yes);
    let box = null;
    dialog.append(element(document, 'h3', title), element(document, 'p', body));
    if (checkbox) {
      const option = element(document, 'label', undefined, 'wb-confirm-option');
      box = element(document, 'input'); box.type = 'checkbox'; box.checked = false;
      option.append(box, element(document, 'span', checkbox.label));
      dialog.append(option);
    }
    dialog.append(actions);
    backdrop.append(dialog);
    const previous = document.activeElement;
    const finish = confirmed => {
      const value = confirmed && checkbox ? { checked: box.checked === true } : confirmed;
      document.removeEventListener('keydown', keydown, true);
      backdrop.remove(); previous?.focus?.(); resolve(value);
    };
    const keydown = event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(false); } };
    no.addEventListener('click', () => finish(false)); yes.addEventListener('click', () => finish(true));
    backdrop.addEventListener('click', event => { if (event.target === backdrop) finish(false); });
    document.addEventListener('keydown', keydown, true);
    document.body.append(backdrop); no.focus();
  });
}

export function formatStartedAt(value, locale) {
  if (value == null) return null;
  const date = new Date(instantSeconds(value) * 1000);
  return Number.isFinite(date.getTime()) ? formatZoned(date, locale) : null;
}

/** The plain header line: the engine and when this run started (the time alone today, with the date otherwise). */
export function plainMeta(row, t = key => key, { now = Date.now(), locale } = {}) {
  const runtime = row.runtimeInfo?.runtime ?? row.launchConfig?.runtime ?? row.target?.runtime;
  const date = row.createdAt == null ? null : new Date(instantSeconds(row.createdAt) * 1000);
  const started = date && Number.isFinite(date.getTime()) ? t('wb.detail.startedAt', { time: formatZoned(date, locale,
    zonedDay(date) === zonedDay(now) ? { hour: '2-digit', minute: '2-digit' } : { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) }) : null;
  return [runtime ? runtimeName(runtime) : null, started].filter(Boolean).join(' · ');
}

/** Canonical detail metadata; CLI evidence never comes from overview list rows. */
export function runtimeInfoText(info, t = key => key, { technical = false } = {}) {
  if (!info) return '';
  const parts = [info.model, visibleEffort(info.effort)];
  if (info.runningVersion) parts.push(t('wb.detail.runningCli', { version: info.runningVersion }));
  if (technical && info.installedVersion) parts.push(t('wb.detail.installedCli', { version: info.installedVersion }));
  if (technical && info.update) parts.push(t('wb.detail.cliUpdate', { version: info.update }));
  if (info.pendingRestart === true) parts.push(t('wb.detail.pendingRestart'));
  return parts.filter(Boolean).join(' · ');
}

export function createGroupDetail({ root, document = root.ownerDocument, fetch = globalThis.fetch,
  t = key => key, writable = () => true, detail = () => 'plain', identity = () => '', showLastReceived = true,
  onClose = () => {}, onMemory = () => {}, onRename = () => {}, onConversation, conversationAvailable = () => true, confirm, observable = () => false, onObserve = () => {},
  configView, onConfigSaved, onInstance = () => {},
  isVisible = () => document.visibilityState !== 'hidden', now = Date.now } = {}) {
  const state = { row: null, detailKnown: false, snapshot: null, historical: false, tab: 'overview', recent: [], backlog: null,
    totalEvents: 0, totalRuns: 0, unattributed: 0, currentEvents: [], error: null, lastSuccess: null, level: null,
    usage: null, configOpen: false, nameOpen: false, nameDraft: '', actionResult: '', actionResultStop: null, actionBusy: false };
  let generation = 0, controller = null, owner = null, config = null, stopped = false, refreshTask = null;
  let renderedLevel = null, configRevision = 0, configRead = 0, rowRead = 0;
  let recheckError = null;
  let subagentRun = null, subagentPage = null, subagentReady = false, subagentController = null;
  const getWritable = () => typeof writable === 'function' ? writable() : writable;
  const getLevel = () => typeof detail === 'function' ? detail() : detail;
  const readLevel = () => getLevel() === 'technical' ? 'technical' : 'plain';
  const active = gen => !stopped && controller != null && !controller.signal.aborted && generation === gen && owner === identity();
  function invalidateOwner() {
    if (controller && owner !== identity()) close();
  }
  async function request(path, options = {}) {
    const gen = generation;
    if (!active(gen)) { invalidateOwner(); throw Object.assign(new Error('view_changed'), { name: 'AbortError' }); }
    if (/^\/api\/groups\/[^/?]+(?:\?|$)/.test(path)) {
      const locale = document.documentElement?.lang?.startsWith('en') ? 'en' : 'zh';
      options = { ...options, headers: { ...options.headers, 'X-Zylos-Locale': locale } };
    }
    const value = await fetchJson(fetch, path, { ...options, signal: options.signal ?? controller.signal });
    if (!active(gen)) { invalidateOwner(); throw Object.assign(new Error('view_changed'), { name: 'AbortError' }); }
    return value;
  }
  async function recheckRuntime() {
    const gen = generation;
    try {
      await request('/api/instance/actions/recheck-runtime-cli', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      const instance = await request('/api/instance');
      state.snapshot = { ...state.snapshot, instance: { ...state.snapshot?.instance, versions: instance.versions } };
      if (config.state.error === recheckError) config.state.error = null;
      recheckError = null;
      onInstance(instance);
    } catch (error) {
      if (error.name === 'AbortError' || !active(gen)) return;
      recheckError = config.state.error = t('status.failed', { error: error.message });
    }
    configRevision++;
    draw();
  }
  const timeline = createTimelineLoader({ request, now, active: () => active(generation), detail: readLevel,
    onChange(value) {
      state.totalEvents = value.totalEvents;
      state.totalRuns = value.totalRuns;
      state.unattributed = value.unattributed ?? 0;
      draw();
    },
    onError: () => {},
  });
  function draw({ reset = false } = {}) {
    if (!controller || !active(generation) || !state.row) return;
    const row = state.row;
    const key = row.sessionGroup ?? 'origin';
    const stopPending = groupStopPending(row, now());
    if (configView) {
      configView({ row, config, revision: configRevision, save: applyConfig });
      return;
    }
    const header = element(document, 'header', undefined, 'wb-detail-header wb-group-head');
    const top = element(document, 'div', undefined, 'wb-d-top');
    const title = row.sessionGroup == null ? t('wb.single') : row.name?.displayName ?? fallbackName(row, t);
    const box = element(document, 'span', undefined, 'wb-ch'); box.append(icon(document, channelIcon(row)));
    const heading = element(document, 'div', undefined, 'wb-d-title-wrap');
    heading.append(element(document, 'h2', title, 'wb-d-title'));
    if (row.sessionGroup !== 'origin' && row.sessionGroup != null) {
      const rename = element(document, 'button', undefined, 'wb-icon-btn wb-icon-btn-sm'); rename.type = 'button'; rename.disabled = !getWritable();
      rename.setAttribute('aria-label', t('wb.name.edit')); rename.title = getWritable() ? t('wb.name.edit') : t('wb.readOnly');
      rename.append(icon(document, 'edit', 'xs'));
      listen(rename, 'click', () => { state.nameOpen = true; state.nameDraft = row.name?.displayName ?? ''; draw(); });
      heading.append(rename);
    }
    // State and actions share one wrapper: on phones it becomes the second row under the title.
    const sub = element(document, 'div', undefined, 'wb-d-sub');
    const displayRow = detailDisplayRow(row, now());
    sub.append(statePill(document, displayRow, { t, level: getLevel() }));
    top.append(box, heading, sub);
    const actions = element(document, 'div', undefined, 'wb-d-acts');
    // Opening the conversation is the main action, so it leads the action row.
    // Origin has its own conversation in both modes (its single-mode row has no group).
    if (typeof onConversation === 'function' && conversationAvailable() && (row.origin === true || row.sessionGroup)) {
      const conversation = element(document, 'button', undefined, 'wb-btn wb-btn-primary wb-d-conv');
      conversation.append(element(document, 'span', t('chat.page.viewConversation'), 'wb-conv-label'));
      conversation.type = 'button';
      conversation.dataset.action = 'viewConversation';
      listen(conversation, 'click', () => onConversation(row));
      actions.append(conversation);
    }
    for (const item of groupActionButtons(row, getWritable(), { stopPending })) {
      const button = element(document, 'button', undefined, 'wb-icon-btn wb-act'); button.type = 'button';
      button.disabled = !state.detailKnown || item.disabled || state.actionBusy;
      button.dataset.wbAction = item.action;
      button.setAttribute('aria-label', t('wb.actions.' + item.action));
      // Unavailable actions stay visible and say why in their tooltip; narrow screens also show the label.
      const unavailable = state.detailKnown ? item.reason : 'wb.actions.targetRequired';
      button.title = t('wb.actions.' + item.action) + (unavailable ? ' · ' + t(unavailable) : '');
      button.append(icon(document, actionIcons[item.action]), element(document, 'span', t('wb.actions.' + item.action), 'wb-act-label'));
      listen(button, 'click', () => act(item.action)); actions.append(button);
    }
    const closeButton = element(document, 'button', undefined, 'wb-icon-btn'); closeButton.type = 'button';
    closeButton.setAttribute('aria-label', t('wb.close')); closeButton.title = t('wb.closeEsc');
    closeButton.append(icon(document, 'x')); listen(closeButton, 'click', close);
    sub.append(actions); top.append(closeButton);
    header.append(top);
    const platform = row.sessionGroup == null ? t('wb.single') : row.sessionGroup === 'origin' ? t('wb.term.origin') : platformLabel(row, t, { describe: false });
    // Technical: the group key in monospace, then run, start and launch configuration.
    const meta = element(document, 'p', undefined, 'wb-detail-meta');
    if (getLevel() === 'technical') {
      meta.append(element(document, 'span', row.sessionGroup ?? 'origin', 'wb-mono'));
      const rest = [row.live?.runId, formatStartedAt(row.createdAt, document.documentElement?.lang), ...(row.runtimeInfo ? [runtimeName(row.runtimeInfo.runtime)] : row.launchConfig ? [runtimeName(row.launchConfig.runtime), row.launchConfig.model, visibleEffort(row.launchConfig.effort)]
        : row.target?.reason === 'launch_config_unreadable' ? [runtimeName(row.target.runtime), t('wb.detail.launchConfigUnreadable')] : [])].filter(value => value != null);
      if (rest.length) meta.append(element(document, 'span', ' · ' + rest.join(' · ')));
    } else meta.textContent = plainMeta(row, t, { now: now(), locale: document.documentElement?.lang }) || platform;
    const runtimeMeta = runtimeInfoText(row.runtimeInfo, t, { technical: getLevel() === 'technical' });
    if (runtimeMeta) meta.append(element(document, 'span', ' · ' + runtimeMeta));
    const tabs = element(document, 'nav', undefined, 'wb-detail-tabs');
    tabs.setAttribute('role', 'tablist');
    for (const tab of ['overview', 'timeline']) {
      const button = element(document, 'button', t('wb.detail.' + tab));
      if (tab === 'timeline') button.append(element(document, 'span', ` ${groupEventCount(state)}`, 'wb-n'));
      button.type = 'button'; button.setAttribute('role', 'tab'); button.setAttribute('aria-selected', String(state.tab === tab));
      listen(button, 'click', () => { void selectTab(tab); }); tabs.append(button);
    }
    const body = element(document, 'div', undefined, 'wb-detail-body');
    const observe = observable(row) ? view => onObserve(key, view) : null;
    if (state.tab === 'overview') {
      const sections = renderOverview(body, row, state, { document, t, level: getLevel(), snapshot: state.snapshot, currentTime: now(), showLastReceived,
        onTimeline: () => { void selectTab('timeline'); }, onMemory: () => onMemory(row.sessionGroup), onObserve: observe,
        onRaw: open => { void openRaw(row, open); },
        onConfig: async () => {
          if (state.configOpen) { state.configOpen = false; config.closeEditor(); draw(); return; }
          state.configOpen = true; draw();
          try {
            await config.load();
          } catch (error) { if (error.name !== 'AbortError') { config.state.error = error.message; draw(); } }
        },
      });
      if (state.configOpen) {
        const defaultRuntime = state.snapshot?.baselineRuntime;
        const notFound = SUPPORTED_RUNTIMES.filter(id => runtimeNotFound(state.snapshot, id));
        renderGroupConfig(sections.config, config, { document, t, writable: getWritable(), rotationThreshold: row.rotationThreshold,
          defaultRuntime, notFound, onRecheck: recheckRuntime, onSave: applyConfig, onCancel: () => { state.configOpen = false; draw(); } });
        // Form handlers own their field references. A controller publication
        // changes the form; ordinary board snapshots keep the mounted editor.
        const form = [...sections.config.children].find(node => node.classList.contains('wb-cfg-edit'));
        if (form) form.dataset.updateKey = `config:${configRevision}:${getWritable()}:${row.rotationThreshold}:${defaultRuntime}:${notFound}`;
      }
      // Same section head as Now, Recent activity, Memory and Configuration above it.
      const usage = element(document, 'section', undefined, 'wb-detail-section wb-detail-usage');
      const usageHead = element(document, 'h3');
      usageHead.append(icon(document, 'dollar', 'xs'), element(document, 'span', t('wb.groupUsage.title')));
      usage.append(usageHead);
      for (const [period, label] of [['today', 'wb.inst.today'], ['sevenDay', 'wb.usage.range.7d']]) {
        const values = state.usage?.[period];
        const line = element(document, 'p', undefined, 'wb-note');
        line.append(element(document, 'b', t(label) + ' · '), element(document, 'span', values == null ? t('wb.unknown') :
          t('wb.groupUsage.summary', { tokens: values.tokens == null ? '—' : Number(values.tokens).toLocaleString(),
            cost: money(values.cost),
            cache: values.cacheHitRate == null ? '—' : Math.round(values.cacheHitRate * 100) + '%' })));
        usage.append(line);
      }
      body.append(usage);
    } else {
      body.classList.add('wb-detail-timeline');
      renderTimeline(body, timeline, { document, t, level: getLevel(), onObserve: observe, working: row.working });
    }
    if (state.nameOpen) {
      const editor = element(document, 'div', undefined, 'wb-name-editor');
      editor.dataset.updateKey = 'name:' + getWritable();
      header.append(editor);
      const gen = generation;
      renderNameEditor(editor, { key, name: state.nameDraft, request, document, t, writable: getWritable(), active: () => active(gen),
        onInput: value => { state.nameDraft = value; }, onCancel: () => { state.nameOpen = false; draw(); },
        onSave: value => { state.row = { ...state.row, name: value }; state.nameOpen = false; onRename(value); draw(); },
      });
    }
    header.append(meta, tabs);
    if (state.error) header.append(element(document, 'p', t('wb.readFailed') + ' · ' + state.error, 'wb-detail-error'));
    // An accepted stop's result belongs to its waiting state and goes with it when the run is replaced or the wait ends.
    if (state.actionResultStop && !groupStopLineCurrent(row, state.actionResultStop, now())) {
      state.actionResult = ''; state.actionResultStop = null;
    }
    if (state.actionResult) header.append(element(document, 'p', state.actionResult, 'wb-action-result'));
    else if (stopPending) header.append(element(document, 'p', t('wb.actions.stopPending'), 'wb-action-result'));
    const level = getLevel();
    if (reset || renderedLevel !== level || !root.firstChild) root.replaceChildren(header, body);
    else {
      const desired = element(document, 'div'); desired.append(header, body);
      reconcileChildren(root, desired);
    }
    renderedLevel = level;
    root.hidden = false;
  }
  // The stored message of a labelled preview is read when its fold opens, once per preview; a failed read is retried
  // on the next opening.
  async function openRaw(row, open) {
    const key = rawKey(row);
    if (state.raw?.key !== key) state.raw = { key, open: false, status: 'idle', text: null };
    const raw = state.raw;
    if (raw.open === open) return;
    raw.open = open;
    if (!open) return;
    if (raw.status !== 'error' && raw.status !== 'idle') { draw(); return; }
    raw.status = 'loading'; draw();
    try {
      const value = await request(groupDetailPath(row.sessionGroup ?? 'origin', 'raw'));
      if (state.raw !== raw) return;
      raw.status = value?.rawError ? 'error' : 'ok'; raw.error = value?.rawError ? responseError({ error: value.rawError }) : null;
      raw.text = typeof value?.raw === 'string' ? value.raw : null;
    } catch (error) {
      if (error.name === 'AbortError' || state.raw !== raw) return;
      raw.status = 'error'; raw.error = error.message;
    }
    draw();
  }
  function confirmRestart({ title, body, ok, danger = true }) {
    return confirm ? confirm(t(body)) : confirmDialog(document, {
      title: t(title), body: t(body), ok: t(ok), cancel: t('wb.cancel'), danger,
    });
  }
  async function submitAction(action, row, accepted = {}) {
    // Stop takes no target: the supervisor stops the group's current run and returns its runId.
    const stop = action === 'stop', text = stop ? groupStopText : groupActionText;
    try {
      const value = await request(`/api/groups/${encodeURIComponent(row.sessionGroup ?? 'origin')}/actions/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(stop ? {} : { sessionGroup: row.sessionGroup, runId: row.live?.runId, sessionId: row.live?.sessionId ?? null }),
      });
      if (stop && value?.ok === true && ['accepted', 'already_accepted'].includes(value.result)) {
        accepted.runId = value.runId ?? row.live?.runId;
        rememberGroupStop(row.sessionGroup, accepted.runId, now());
      }
      return text(value, t);
    } catch (error) {
      if (error.name !== 'AbortError') return error.body ? text(error.body, t) : t('wb.actions.unknown');
    }
  }
  function saveConfig(changes) {
    if (!getWritable() || !state.row) return;
    const row = state.row, editor = config, gen = generation;
    if (!hasRunningTarget(row)) return editor.save(changes);
    return editor.save(changes, {
      confirm: async () => {
        const confirmed = await confirmRestart({
          title: 'wb.config.saveRestartTitle', body: 'wb.config.saveRestartConfirm', ok: 'wb.config.saveRestart',
        });
        if (!confirmed || !active(gen) || !getWritable()) return false;
        const currentRunId = state.row.live?.runId;
        if (currentRunId === row.live.runId) return true;
        editor.state.error = t('wb.actions.staleTarget', { runId: currentRunId ?? '' });
        editor.redraw();
        return false;
      },
    });
  }
  // Both surfaces keep their own drafts. Reread the saved settings in the other
  // surface, including after a partial save or a write with an uncertain reply.
  async function applyConfig(changes) {
    if (!onConfigSaved) return saveConfig(changes);
    const gen = generation, key = state.row?.sessionGroup ?? 'origin';
    const before = config.state.value;
    await saveConfig(changes);
    if (!active(gen) || before === config.state.value) return;
    if (!config.state.error) { config.state.draft = {}; config.redraw(); }
    onConfigSaved(key);
    await reloadConfig(false);
  }
  async function reloadConfig(includeConfig = configView ? false : state.configOpen) {
    if (!state.row) return;
    const gen = generation, read = ++rowRead, key = state.row.sessionGroup ?? 'origin';
    const settingsRead = includeConfig ? ++configRead : null;
    const settingsCurrent = () => includeConfig && settingsRead === configRead;
    try {
      const row = await request(groupDetailPath(key, includeConfig ? 'config' : undefined));
      if (!active(gen)) return;
      if (read === rowRead && row?.state?.kind && (row.id ?? row.sessionGroup ?? 'origin') === key) {
        if (state.row.live?.runId !== row.live?.runId) {
          resetSubagents();
          timeline.close();
        }
        state.row = row;
        state.detailKnown = true;
      }
      if (settingsCurrent()) await config.load(row);
    } catch (error) {
      if (error.name !== 'AbortError' && active(gen) && settingsCurrent()) {
        config.state.error = error.message;
      }
    }
    if (active(gen) && (read === rowRead || settingsCurrent())) draw();
  }
  async function act(action) {
    const buttons = state.row && groupActionButtons(state.row, getWritable(), { stopPending: groupStopPending(state.row, now()) });
    if (!state.row || !state.detailKnown || state.actionBusy || !buttons.some(item => item.action === action) ||
      buttons.find(item => item.action === action).disabled) return;
    const body = state.row.sessionGroup == null || state.row.sessionGroup === 'origin'
      ? 'confirm.restart' : 'wb.actions.restartConfirm';
    if (action === 'restart' && !await confirmRestart({ title: 'wb.actions.restartTitle', body, ok: 'wb.actions.restart' })) return;
    const clickedRun = state.row.live?.runId, gen = generation;
    if (action === 'stop' &&
      !await confirmRestart({ title: 'wb.actions.stopTitle', body: 'wb.actions.stopConfirm', ok: 'wb.actions.stop', danger: false })) return;
    if (!active(gen)) return;
    let row = state.row;
    state.actionBusy = true; state.actionResultStop = null; draw();
    try {
      if (action === 'stop') {
        // Stop carries no run target, so reread the group before sending: a run replaced while the dialog was open,
        // including one the page has not polled yet, must not be stopped instead.
        row = await currentRow(clickedRun);
        if (!active(gen)) return;
        if (!row) { state.actionResult = t('wb.actions.notSubmitted') + ' · ' + t('wb.readFailed'); return; }
        if (!hasRunningTarget(row) || row.live.runId !== clickedRun) {
          state.actionResult = hasRunningTarget(row) ? t('wb.actions.staleTarget', { runId: row.live.runId }) : t('wb.actions.stopNotRunning');
          return;
        }
      }
      const accepted = {};
      const result = await submitAction(action, row, accepted);
      if (active(gen) && result != null) {
        state.actionResult = result;
        state.actionResultStop = accepted.runId ? { runId: accepted.runId, submittedRun: row.live?.runId } : null;
      }
    } finally { if (active(gen)) { state.actionBusy = false; draw(); } }
  }
  // The group's canonical detail, adopted as the current row; null when it cannot be read. If the page has meanwhile
  // seen the run change from expectedRun (a refresh answered first), that newer observation wins over this read.
  async function currentRow(expectedRun) {
    const read = ++rowRead, key = state.row.sessionGroup ?? 'origin';
    try {
      const row = await request(groupDetailPath(key));
      if (!row?.state?.kind || (row.id ?? row.sessionGroup ?? 'origin') !== key) return null;
      if (state.row.live?.runId !== expectedRun) return state.row;
      if (read === rowRead) {
        if (state.row.live?.runId !== row.live?.runId) {
          resetSubagents();
          timeline.close();
        }
        state.row = row;
        state.detailKnown = true;
      }
      return row;
    } catch {
      return null;
    }
  }
  function rememberSubagents(events) {
    const agents = new Map(state.currentEvents.map(event => [event.agent_id ?? event.metadata?.agent_id, event]));
    for (const event of [...events].sort((a, b) => (a.event_seq ?? 0) - (b.event_seq ?? 0))) {
      if (event.run_id !== state.row.live?.runId) continue;
      const id = event.agent_id ?? event.metadata?.agent_id;
      if (id == null) continue;
      const previous = agents.get(id);
      if (previous?.event_seq != null && event.event_seq != null && (previous.event_seq > event.event_seq ||
        (previous.event_seq === event.event_seq && previous.id > event.id))) continue;
      if (['subagent_start', 'subagent_stop'].includes(event.event_type)) agents.set(id, event);
    }
    state.currentEvents = [...agents.values()];
  }
  function resetSubagents() {
    subagentController?.abort();
    subagentController = null;
    subagentRun = null;
    subagentPage = null;
    subagentReady = false;
    state.currentEvents = [];
  }
  async function loadSubagents() {
    const runId = state.row.live?.runId;
    if (!runId) return;
    if (subagentRun !== runId) {
      resetSubagents();
      subagentRun = runId;
      subagentController = new AbortController();
    }
    const signal = subagentController.signal;
    const initial = !subagentReady;
    // Only the first attempt may paginate. A failed initial read resumes one
    // page per board snapshot, so recovery cannot restart unbounded work.
    subagentReady = true;
    do {
      const query = new URLSearchParams({ runId, filter: 'subagents', limit: '100' });
      const after = subagentPage && !subagentPage.nextCursor;
      const cursor = after ? subagentPage.afterCursor : subagentPage?.nextCursor;
      if (cursor) query.set('cursor', cursor);
      if (after && cursor) query.set('direction', 'after');
      const path = `/api/groups/${encodeURIComponent(state.row.sessionGroup ?? 'origin')}/events?`;
      let value;
      try { value = await request(path + query, { signal }); }
      catch (error) {
        if (!cursor || !isInvalidCursor(error) || signal.aborted) throw error;
        query.delete('cursor');
        query.delete('direction');
        value = await request(path + query, { signal });
        if (signal.aborted || state.row?.live?.runId !== runId) return;
        subagentPage = null;
        state.currentEvents = [];
      }
      if (signal.aborted || state.row?.live?.runId !== runId) return;
      rememberSubagents(value.items ?? []);
      subagentPage = { nextCursor: value.nextCursor,
        afterCursor: after || !subagentPage ? value.afterCursor : subagentPage.afterCursor };
      if (!subagentPage.nextCursor) return;
    } while (initial);
  }
  async function selectTab(tab) {
    invalidateOwner();
    if (!controller || !active(generation)) return;
    const nextTab = tab === 'timeline' ? 'timeline' : 'overview';
    const reset = state.tab !== nextTab;
    state.tab = nextTab;
    draw({ reset });
    if (state.tab === 'timeline' && isVisible()) {
      if (!timeline.state.open) await timeline.open(state.row.sessionGroup, state.row.live?.runId);
      else await timeline.refresh();
    }
  }
  function refresh({ includeExtras = false } = {}) {
    invalidateOwner();
    if (!controller || !active(generation) || !isVisible()) return Promise.resolve();
    if (refreshTask) return refreshTask;
    const revision = rowRead;
    const gen = generation, key = state.row.sessionGroup ?? 'origin', runId = state.row.live?.runId;
    // Recent activity and the event counts cover plain events only, unless technical detail is on.
    const level = state.level = readLevel();
    // Read a window larger than the rows shown so merged repeats count every event in it.
    const query = new URLSearchParams({ level, limit: String(recentWindow) });
    const runsQuery = new URLSearchParams({ level, limit: '3' });
    const task = (async () => {
      const values = await Promise.allSettled([
        request(`/api/groups/${encodeURIComponent(key)}/events?` + query),
        request(`/api/groups/${encodeURIComponent(key)}/backlog`),
        request(`/api/groups/${encodeURIComponent(key)}/runs?` + runsQuery),
        loadSubagents(),
        request(groupDetailPath(key, includeExtras ? 'raw' : undefined)),
        request(`/api/groups/${encodeURIComponent(key)}/usage`),
      ]);
      if (!active(gen) || state.row.live?.runId !== runId || readLevel() !== level) return;
      if (values[4].status === 'fulfilled' && revision === rowRead) {
        const detail = values[4].value;
        if (detail?.state?.kind && (detail.id ?? detail.sessionGroup ?? 'origin') === key) {
          state.row = detail; state.detailKnown = true; state.historical = false;
          if (runId !== detail.live?.runId) {
            resetSubagents(); timeline.close();
            [values[3]] = await Promise.allSettled([loadSubagents()]);
            if (!active(gen) || state.row.live?.runId !== detail.live?.runId || readLevel() !== level) return;
          }
        }
        if (detail && Object.hasOwn(detail, 'raw')) {
          const key = rawKey(state.row), previous = state.raw;
          state.raw = { key, open: previous?.key === key && previous.open, status: detail.rawError ? 'error' : 'ok', error: detail.rawError ? responseError({ error: detail.rawError }) : null, text: typeof detail.raw === 'string' ? detail.raw : null };
        }
      }
      if (values[5].status === 'fulfilled') state.usage = values[5].value;
      if (values[0].status === 'fulfilled') {
        state.recent = values[0].value.items ?? [];
      }
      if (values[1].status === 'fulfilled') state.backlog = values[1].value;
      if (values[2].status === 'fulfilled') {
        state.totalEvents = values[2].value.totalEvents;
        state.totalRuns = values[2].value.totalRuns;
        state.unattributed = values[2].value.unattributed ?? 0;
        if (timeline.state.open) timeline.updateRuns(values[2].value);
      }
      const failure = values.find(value => value.status === 'rejected');
      state.error = failure?.reason?.message ?? null;
      if (!failure) state.lastSuccess = now();
      draw();
      if (state.tab === 'timeline') {
        if (!timeline.state.open) await timeline.open(state.row.sessionGroup, state.row.live?.runId);
        else await timeline.refresh();
      }
    })();
    refreshTask = task;
    void task.finally(() => { if (refreshTask === task) refreshTask = null; });
    return task;
  }
  function close() {
    controller?.abort(); controller = null; generation++;
    timeline.close();
    resetSubagents();
    refreshTask = null;
    renderedLevel = null;
    state.row = null; state.detailKnown = false; state.tab = 'overview'; state.recent = []; state.currentEvents = [];
    state.totalEvents = state.totalRuns = state.unattributed = 0; state.usage = null; state.backlog = null; state.error = null; state.level = null;
    state.configOpen = state.nameOpen = false;
    state.actionResult = ''; state.actionResultStop = null; state.actionBusy = false;
    if (!configView) { root.hidden = true; root.replaceChildren(); onClose(); }
  }
  // Esc first leaves the inline name editor, then closes the drawer. Returns whether it acted.
  function escape() {
    if (!controller) return false;
    if (state.nameOpen) { state.nameOpen = false; draw(); return true; }
    close();
    return true;
  }
  return {
    state, timeline, refresh, close, act, selectTab, escape, reloadConfig,
    async open(selection, snapshot = {}, { tab = 'overview', includeConfig = false } = {}) {
      close();
      state.tab = tab === 'timeline' ? 'timeline' : 'overview'; stopped = false; controller = new AbortController(); owner = identity();
      const selected = resolveDetailRow(selection, snapshot);
      state.row = selected.row; state.historical = selected.historical; state.snapshot = snapshot;
      const gen = generation, key = state.row.sessionGroup ?? 'origin';
      configRevision = 0;
      recheckError = null;
      config = createGroupConfig({ key, request, t, active: () => active(gen), onChange: () => { configRevision++; draw(); } });
      draw();
      if (configView) await reloadConfig(includeConfig);
      else await refresh({ includeExtras: true });
    },
    async updateSnapshot(snapshot) {
      invalidateOwner();
      if (!controller) return;
      state.snapshot = snapshot;
      const previousRun = state.row.live?.runId;
      if (!state.historical) state.row = { ...state.row, ...(snapshot.rows?.find(row => row.sessionGroup === state.row.sessionGroup) ?? {}) };
      if (previousRun !== state.row.live?.runId) {
        resetSubagents();
        timeline.close();
      }
      draw();
      await refresh();
    },
    setViewDetail() {
      draw();
      // Technical detail changes which events are read: reread recent activity, counts and the timeline.
      if (!controller || !state.row || readLevel() === state.level) return;
      void timeline.setLevel();
      const again = () => refresh();
      void (refreshTask ? refreshTask.then(again, again) : again());
    },
    destroy() { close(); stopped = true; },
  };
}
