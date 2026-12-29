import { formatZoned, zonedDay } from './instance-zone.js';
import { instantMs } from './api-time.js';
import { countLabel } from '../count-label.js';
import { chatKind, element, fallbackName, icon, lastReceived, platformOf, runtimeName } from './plain-text.js';
import { toolLabel } from './view-mode.js';
import { activityStrip } from './activity-strip.js';
import { createFetchGuard } from './fetch-guard.js';
import { visibleEffort } from '../runtime-ui.js';
const sameModel = (a, b) => a.runtime === b.runtime && a.mode === b.mode &&
  (a.mode === 'default' || (a.model === b.model && a.effort === b.effort));
// A run without a credential field ran on the engine's own login. The expected credential is null when the server
// could not tell it (unreadable settings, or a saved credential that is gone): then only engine and model count.
const runCredential = launchConfig => Object.hasOwn(launchConfig, 'credential') ? launchConfig.credential : 'builtin';
const credentialDiffers = (launch, desired) => desired.credential != null && runCredential(launch) !== desired.credential;
const same = (a, b) => sameModel(a, b) && !credentialDiffers(a, b);
/** What a pending restart changes: the model part as before, then "Credential → name" when the credential differs. */
export function pendingText(row, t) {
  const desired = row.desired;
  const parts = [];
  if (!sameModel(row.launchConfig, desired)) {
    parts.push(desired.mode === 'override' ? [desired.model, visibleEffort(desired.effort)].filter(Boolean).join(' · ') : t('wb.term.inherit'));
  }
  if (credentialDiffers(row.launchConfig, desired)) {
    const name = desired.credential === 'builtin' ? t('wb.cred.builtin') : desired.credentialName || desired.credential;
    parts.push(t(desired.credentialSource === 'group' ? 'wb.pending.credential' : 'wb.pending.credentialDefault', { name }));
  }
  return parts.filter(Boolean).join(' · ');
}
export function customModelText(runtime, custom, t) {
  return [runtimeName(runtime), t(custom.label), ...custom.labels].filter(Boolean).join(' · ');
}
export function modelCell(row, t = key => key) {
  if (row.customModel && !row.modelObserved) {
    return customModelText(row.runtime ?? row.launchConfig?.runtime ?? row.target?.runtime, row.customModel, t);
  }
  if (row.runtime) return [runtimeName(row.runtime), row.model].filter(Boolean).join(' · ');
  if (['running', 'starting'].includes(row.presence) && !row.launchConfig && row.target?.reason === 'launch_config_unreadable') {
    return [runtimeName(row.target.runtime), t('wb.unknown')].filter(Boolean).join(' · ');
  }
  const value = ['running', 'starting'].includes(row.presence) && row.launchConfig ? row.launchConfig : row.target?.runtime ? row.target : null;
  return value ? [runtimeName(value.runtime), row.model ?? (typeof value.model === 'object' ? value.model?.model : value.model ?? value.mode),
    visibleEffort(value.effort ?? value.model?.effort)].filter(Boolean).join(' · ') : '—';
}
export function pendingModel(row) {
  return !row.target?.onlyMulti && Boolean(row.presence === 'running' && row.launchConfig && row.desired &&
    !same(row.launchConfig, row.desired));
}
/** Compact elapsed time: 42s, 4m12s, 41m, 2h05m. */
export function shortDuration(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm' + (m < 10 ? String(s % 60).padStart(2, '0') + 's' : '');
  return Math.floor(m / 60) + 'h' + String(m % 60).padStart(2, '0') + 'm';
}
/** Shared sampled-status annotation for the board, detail and settings. */
export function statusAnnotation(row, { t = key => key, now = Date.now() } = {}) {
  const state = row.state ?? {};
  const at = instantMs(state.sampledAt);
  if (!Number.isFinite(at)) return { age: '', title: '' };
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  const unit = seconds < 3600 ? 'minutes' : seconds < 86400 ? 'hours' : 'days';
  const span = t('wb.schedule.span.' + unit, { n: Math.floor(seconds / (unit === 'minutes' ? 60 : unit === 'hours' ? 3600 : 86400)) });
  const age = seconds < 60 ? t('wb.detail.agoSeconds', { n: seconds }) : t('wb.detail.ago', { span });
  return { age: row.state?.stale ? age : '',
    title: state.kind === 'unknown' && state.lastState
      ? t('wb.state.lastStatus', { state: t('wb.state.' + (state.lastState === 'busy' ? 'working' : state.lastState)), age }) : '' };
}
export function annotateStatus(document, target, row, options = {}) {
  const annotation = statusAnnotation(row, options);
  if (annotation.age) target.append(element(document, 'span', annotation.age, 'wb-status-age'));
  if (annotation.title) target.title = annotation.title;
  return annotation;
}
// badge: the All groups table form (visual standard 5.1): the state word alone in its coloured badge, the elapsed
// time in secondary text beside it, flags on the line below. Elsewhere the dot and the time stay inside the pill.
export function statePill(document, row, { t = key => key, level = 'plain', now = Date.now(), badge = false } = {}) {
  const kind = row.state?.kind ?? 'unknown';
  const tone = { working: 'busy', offline: 'not_running', stopping: 'waiting', starting: 'waiting' }[kind] ?? kind;
  const pill = element(document, 'span', undefined, `wb-state wb-pill wb-${tone}`);
  if (!badge) pill.append(element(document, 'i', undefined, 'wb-dot'));
  pill.append(element(document, 'span', t(`wb.state.${kind}`)));
  const duration = !row.state?.stale && row.duration != null && !['offline', 'unknown'].includes(kind)
    ? element(document, 'span', shortDuration(row.duration), 'wb-dur') : null;
  if (duration && !badge) pill.append(duration);
  if (level === 'technical') pill.title = [row.state?.reason ?? row.state?.reasonCode, row.state?.sampledAt == null ? null : formatZoned(row.state.sampledAt)].filter(v => v != null).join(' · ');
  const stack = element(document, 'span', undefined, 'wb-state-stack wb-' + tone);
  const flags = element(document, 'span', undefined, 'wb-state-flags');
  if (badge) {
    const line = element(document, 'span', undefined, 'wb-state-line');
    line.append(pill);
    if (duration) line.append(duration);
    stack.append(line);
  } else stack.append(pill);
  for (const [flag, value] of Object.entries(row.flags ?? {})) {
    if (!value) continue;
    const label = t('wb.flags.' + flag, { count: value.count ?? '', position: value.position ?? '' });
    const mark = element(document, 'small', label, 'wb-tag');
    mark.title = [value.reason, ...(value.reasons ?? []), value.recoveryAt == null ? null : formatZoned(value.recoveryAt), flag === 'noResponse' && value.since != null ? formatZoned(value.since) : null].filter(Boolean).join(' · ');
    flags.append(mark);
  }
  // The age note goes after the elapsed time; the hover title is the technical reason or, when set, the last-status note.
  const target = badge ? pill.parentNode : pill;
  annotateStatus(document, target, row, { t, now });
  stack.title = target.title || pill.title;
  if (flags.children.length) stack.append(flags);
  return stack;
}
export const channelIcons = { origin: 'origin', telegram: 'send', lark: 'msg', feishu: 'msg', wechat: 'msg', 'web-console': 'monitor', openmax: 'hex' };
export const channelIcon = row => row.sessionGroup == null || row.sessionGroup === 'origin' ? 'origin'
  : channelIcons[platformOf(row)] ?? 'hex';
// Usage at or above this share is a warning (amber, with a High label): the visual standard's second use of amber.
export const USAGE_WARN_PCT = 80;
// The All groups table draws context as a short bar and its percentage (visual standard 1.1, usage bars).
export function contextBar(document, pct) {
  const root = element(document, 'span', undefined, 'wb-context');
  if (pct == null) { root.textContent = '—'; return root; }
  const value = Math.max(0, Math.min(100, pct));
  root.classList.add('wb-context-bar');
  const track = element(document, 'span', undefined, 'wb-context-track');
  const fill = element(document, 'i');
  fill.style.width = value + '%';
  track.append(fill);
  root.append(track, element(document, 'span', Math.round(pct) + '%', 'wb-context-n'));
  if (pct >= USAGE_WARN_PCT) root.classList.add('wb-hi');
  return root;
}
// Group avatars: the first letter of the shown name on one of six fills chosen by that name (visual standard 1.1);
// Origin keeps its own mark on the primary fill, and an asleep group's avatar is the light fill.
export function avatarTone(name) {
  let hash = 0;
  for (const char of String(name ?? '')) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  return hash % 6 + 1;
}
function groupAvatar(document, row, shown) {
  const origin = row.sessionGroup == null || row.sessionGroup === 'origin';
  const box = element(document, 'span', undefined, 'wb-ch wb-gav');
  box.setAttribute('aria-hidden', 'true');
  if (origin) { box.classList.add('wb-gav-origin'); box.append(icon(document, 'origin')); return box; }
  box.classList.add(row.state?.kind === 'offline' ? 'wb-gav-asleep' : 'wb-gav-' + avatarTone(shown));
  box.textContent = (Array.from(String(shown ?? '').trim())[0] ?? '?').toUpperCase();
  return box;
}
function nameCell(document, row, { level, single, t }) {
  const cell = element(document, 'span', undefined, 'wb-name');
  const origin = row.sessionGroup == null || row.sessionGroup === 'origin';
  const shown = single ? t('wb.single') : row.name?.displayName ??
    (level === 'technical' ? row.sessionGroup : fallbackName(row, t)) ?? t('wb.single');
  const box = groupAvatar(document, row, row.name?.displayName ?? fallbackName(row, t) ?? shown);
  const text = element(document, 'span', undefined, 'wb-name-text');
  const name = element(document, 'span', shown, 'wb-nm');
  if (origin && !single && level === 'technical') name.append(element(document, 'small', t('wb.board.noPool'), 'wb-tag'));
  const sub = level === 'technical'
    ? (origin ? (single ? null : t('wb.board.originTech')) : row.name?.displayName ? row.sessionGroup : null)
    : origin ? t('wb.board.originPlain') : platformLabel(row, t);
  text.append(name);
  if (sub) text.append(element(document, 'small', sub, level === 'technical' && !origin ? 'wb-key wb-mono' : 'wb-key'));
  cell.append(box, text);
  return cell;
}
export function platformLabel(row, t, { describe = true } = {}) {
  const platform = platformOf(row), kind = chatKind(row);
  if (platform === 'web-console' && describe) return t('wb.board.webConsole');
  return fallbackName({ ...row, sessionGroup: platform, name: null }, t) + (kind ? ' · ' + t('wb.chat.' + kind) : '');
}
function nowCell(document, row, { level, t }) {
  const action = row.currentAction;
  const current = element(document, 'span', undefined, 'wb-current');
  if (action?.tool) {
    current.append(icon(document, 'tool', 'xs'));
    const label = element(document, 'span', toolLabel(action.tool, level, t), level === 'technical' ? 'wb-tool wb-tool-label' : 'wb-tool-label');
    current.append(label);
    if (level !== 'technical' && action.message) current.append(element(document, 'span', ' · ' + t('wb.board.lastIn', { text: action.message }), 'wb-sub'));
    current.title = action.tool;
    return current;
  }
  const hasPreview = Boolean(action?.message || action?.receivedAt);
  const text = hasPreview ? lastReceived({ ...row,
    preview: { text: action.message, timestamp: row.lastActivityAt, channel: row.channel } }, t)
    : row.state?.kind === 'offline' && level !== 'technical' ? t('wb.board.standby') : '';
  if (text) current.append(element(document, 'span', text));
  current.title = text;
  const timestamp = instantMs(row.lastActivityAt);
  if (!hasPreview && Number.isFinite(timestamp)) {
    const clock = { hour: '2-digit', minute: '2-digit' };
    const fields = zonedDay(timestamp) === zonedDay(Date.now()) ? clock : { month: 'numeric', day: 'numeric', ...clock };
    const label = formatZoned(timestamp, document.documentElement?.lang, fields);
    const time = element(document, 'time', label);
    time.dateTime = new Date(timestamp).toISOString();
    current.append(time);
    current.title = [text, label].filter(Boolean).join(' · ');
  }
  return current;
}

export function renderRow(row, { document, level = 'plain', activity, single = false, selected = false, t = key => key, onSelect = () => {} }) {
  const root = element(document, 'button', undefined, 'wb-row'); root.type = 'button';
  if (row.sessionGroup == null || row.sessionGroup === 'origin') root.classList.add('wb-row-origin');
  if (selected) { root.classList.add('wb-sel'); root.setAttribute('aria-current', 'true'); }
  root.dataset.group = row.sessionGroup ?? '';
  root.append(nameCell(document, row, { level, single, t }), statePill(document, row, { t, level, badge: true }),
    nowCell(document, row, { level, t }), activityStrip(document, activity, { inboundUnknown: activity?.inboundUnknown, t, summary: true }));
  if (level === 'technical') {
    const queue = element(document, 'span', undefined, 'wb-queue');
    if (!row.queue) queue.textContent = row.flags?.queued?.count ?? '—';
    else if (row.queue.known === false) queue.textContent = t('wb.unknown');
    else queue.append(element(document, 'b', row.queue.pending?.count ?? 0), element(document, 'span', ` · ${row.queue.running?.count ?? 0}`));
    queue.title = t('wb.board.queueHint');
    const model = element(document, 'span', modelCell(row, t), 'wb-model');
    if (!single && pendingModel(row)) {
      const value = pendingText(row, t);
      model.append(element(document, 'small', t('wb.pending') + (value ? '：' + value : ''), 'wb-pend'));
    }
    const context = contextBar(document, row.contextPct);
    context.title = row.contextPct == null ? t('wb.unknown') : t('wb.board.contextOfModel', { value: Math.round(row.contextPct) });
    // At 80% or more the bar turns amber and says High in words (visual standard, colour roles).
    if (context.classList.contains('wb-hi')) { context.append(element(document, 'span', t('wb.board.usageHigh'), 'wb-context-high')); context.title += ' · ' + t('wb.board.usageHigh'); }
    root.append(queue, context, model);
  }
  root.addEventListener('click', () => onSelect(row));
  return root;
}
/** Keep the displayed order and count arrivals that would pass a displayed row. */
export function keepGroupOrder(previous, latest, missing, pending) {
  const positions = new Map(latest.map((row, index) => [row.sessionGroup, index]));
  const displayed = new Set(previous.map(row => row.sessionGroup));
  for (const row of latest) if (!displayed.has(row.sessionGroup)) pending.add(row.sessionGroup);
  let preceding = -1;
  return previous.map(row => {
    const position = positions.get(row.sessionGroup);
    if (position === undefined) {
      const replacement = missing.has(row.sessionGroup) ? missing.get(row.sessionGroup) : row;
      if (replacement && (replacement.state?.kind === 'offline') === (row.state?.kind === 'offline')) preceding = latest.length;
      return replacement;
    }
    const fresh = latest[position];
    if (position < preceding && (instantMs(fresh.lastActivityAt) || 0) > (instantMs(row.lastActivityAt) || 0)) pending.add(row.sessionGroup);
    preceding = Math.max(preceding, position);
    return fresh;
  }).filter(Boolean);
}

export function renderBoard(root, snapshot, { rows = snapshot?.rows ?? [], query = '', document = root.ownerDocument,
  t = key => key, activity, onSearch = () => {}, onMore = onSearch, loadingMore = false, selected = undefined, ...options } = {}) {
  root.replaceChildren();
  if (!rows.length) root.append(element(document, 'p', t(query ? 'wb.noMatch' : 'wb.noGroups'), 'wb-empty'));
  for (const row of rows) root.append(renderRow(row, { document, t, single: snapshot?.view === 'single',
    selected: selected !== undefined && row.sessionGroup === selected,
    activity: activity ? { start: activity.start, cellSeconds: activity.cellSeconds,
      inboundUnknown: Boolean(activity.inboundError), ...activity.groups?.[row.sessionGroup] } : null, ...options }));
  if (snapshot?.nextCursor != null || (snapshot?.hasOlder === true && !query)) {
    const older = element(document, 'button', t(snapshot?.nextCursor != null ? 'wb.groups.more' : 'wb.older'), 'wb-older'); older.type = 'button'; older.disabled = loadingMore;
    older.addEventListener('click', onMore); root.append(older);
  }
}
/** The All groups count chip: every listed group, running and asleep. */
export function renderDistribution(root, snapshot, { document = root.ownerDocument, t = key => key } = {}) {
  root.replaceChildren();
  if (!snapshot) return;
  const total = snapshot.groupCounts ? (snapshot.groupCounts.running?.total ?? 0) + (snapshot.groupCounts.offline?.total ?? 0) : (snapshot.rows ?? []).length;
  const chip = element(document, 'span', String(total), 'wb-dist-total');
  chip.title = countLabel(t, 'wb.board.groups', total);
  chip.setAttribute('aria-label', chip.title);
  root.append(chip);
}
export function boardController({ fetchSnapshot, onSnapshot, onError, visible = () => true, now = Date.now,
  setTimer = setInterval, clearTimer = clearInterval }) {
  const guard = createFetchGuard(); let timer, lastSuccess = null, inFlight = null;
  async function refresh() {
    if (!visible() || inFlight) return;
    const gen = guard.next();
    const request = inFlight = {};
    try { const value = await fetchSnapshot(); if (guard.current(gen)) { lastSuccess = now(); onSnapshot(value); } }
    catch (error) { if (guard.current(gen)) onError(error, lastSuccess); }
    finally { if (inFlight === request) inFlight = null; }
  }
  return { refresh, invalidate() { guard.invalidate(); lastSuccess = null; inFlight = null; },
    start() { refresh(); timer = setTimer(refresh, 5000); }, stop() { clearTimer(timer); guard.invalidate(); } };
}
