import { instantSeconds } from './api-time.js';
import { mismatchText, visibleEffort } from '../runtime-ui.js';
import { countLabel } from '../count-label.js';
import { listen } from './detail-update.js';
import { element, icon, lastReceived, runtimeName } from './plain-text.js';
import { annotateStatus, customModelText, modelCell, shortDuration } from './board.js';
import { toolLabel, waitText } from './view-mode.js';
import { displayTime, eventLabel, timeValue } from './event-labels.js';
import { eventRows, newestFirst, plainActivityRows, recentRows } from './timeline-rows.js';
import { formatDuration, stepText } from './conversation-activity.js';
import { formatZoned, zonedDay } from './instance-zone.js';
import { groupHealth } from './group-data.js';

export function activeSubagents(events, runId) {
  const agents = new Map();
  for (const event of [...events].filter(row => !runId || row.run_id === runId)
    .sort((a, b) => (a.event_seq ?? timeValue(a.timestamp)) - (b.event_seq ?? timeValue(b.timestamp)))) {
    const id = event.agent_id ?? event.metadata?.agent_id;
    if (id == null) continue;
    if (event.event_type === 'subagent_start') agents.set(id, { id, name: event.metadata?.name ?? id });
    if (event.event_type === 'subagent_stop') agents.delete(id);
  }
  return [...agents.values()];
}

const technical = level => level === 'technical';
// The session's own credential health when it keeps new work from running (the header's labels).
const HEALTH_LABELS = { rate_limited: 'chat.page.rateLimited', recovering: 'chat.page.recovering', auth_failed: 'chat.page.authFailed',
  unavailable: 'chat.page.unavailable', down: 'chat.page.down' };

export function detailEvidence(row, snapshot = {}) {
  const wait = row.wait;
  const runtime = wait?.runtime ?? row.runtime ?? row.target?.runtime ?? row.live?.runtime;
  const status = groupHealth(row, snapshot.instance, runtime);
  const health = runtime && typeof status === 'string' ? { health: status } : null;
  const headline = health && ['rate_wait', 'auth_wait'].includes(wait?.kind)
    ? `${runtime} · ${health.health}`
    : wait?.reasonCode ?? wait?.reason ?? wait?.fenceReason ?? row.state?.reasonCode ?? row.state?.reason ?? row.reason ?? 'no_rule';
  const samples = [];
  const fromHealth = headline === `${runtime} · ${health?.health}`;
  if (runtime && health) samples.push({ source: `${runtime} health`, value: health.health, hit: fromHealth });
  if (row.queue) samples.push({ source: 'queue', value: row.queue.known === false ? row.queue.reason : row.queue.pending?.count, at: snapshot.readAt });
  if (row.live?.status) samples.push({ source: 'session status', labelKey: 'wb.detail.sessionStatus', value: row.live.status.reason ?? row.live.status.state, at: row.live.status.sampledAt });
  const sources = [];
  for (const [source, value] of Object.entries(snapshot.sources ?? {})) {
    if (source === 'accounts') {
      for (const [runtime, read] of Object.entries(value ?? {})) sources.push({
        source: `accounts.${runtime}`, labelKey: 'wb.detail.sourceAccounts', runtime,
        ok: read?.ok === true, value: read?.reason ?? (read?.ok ? 'ok' : 'unknown'), at: read?.readAt,
      });
    } else sources.push({ source, ...(source === 'status' ? { labelKey: 'wb.detail.sourceStatus' } : {}),
      ok: value?.ok === true, value: value?.reason ?? (value?.ok ? 'ok' : 'unknown'), at: value?.readAt });
  }
  if (sources.length && sources.every(source => source.ok)) samples.push({ source: 'sources', labelKey: 'wb.detail.sourcesHealthy', value: 'ok' });
  else samples.push(...sources.filter(source => !source.ok));
  // The sample the headline came from is highlighted in the table.
  if (!fromHealth) for (const sample of samples) sample.hit = sample.value != null && String(sample.value) === headline;
  return { headline, samples };
}

export function detailNumbers(row, { backlog, now = Date.now() } = {}, t = key => key) {
  const minutes = Math.max(0, Math.floor((now - instantSeconds(row.createdAt) * 1000) / 60000));
  return [
    { key: 'wb.detail.queue', value: row.queue == null ? '—' : row.queue.known === false ? t('wb.unknown') : `${row.queue.pending?.count ?? 0} · ${row.queue.running?.count ?? 0}`, note: 'wb.detail.queueNote' },
    { key: 'wb.detail.context', value: row.contextPct == null ? t('wb.unknown') : `${Math.round(row.contextPct)}%`, pct: row.contextPct, note: row.contextPct == null ? null : 'wb.detail.contextNote' },
    { key: 'wb.detail.thisRun', value: row.createdAt == null ? t('wb.unknown') : countLabel(t, 'wb.detail.runDuration', minutes, { minutes }) },
    { key: 'wb.term.unsummarized', value: backlog?.count == null ? t('wb.unknown') : backlog.count, memory: true },
  ];
}

/** How long ago a sample was read: "12 秒前", "4m12s前"; empty when the time is unknown. */
export function sampleAge(at, now = Date.now(), t = key => key) {
  const time = timeValue(at);
  if (!Number.isFinite(time)) return '';
  const seconds = Math.max(0, Math.round((now - time) / 1000));
  return seconds < 60 ? t('wb.detail.agoSeconds', { n: seconds }) : t('wb.detail.ago', { span: shortDuration(seconds) });
}

/**
 * Short clock time in the event column, with the date as well when the event is not from today (`now`); the full
 * or raw value stays in the tooltip.
 */
export function eventTime(value, level = 'plain', locale, now = null) {
  const time = timeValue(value);
  if (!Number.isFinite(time)) return { text: value == null ? '' : String(value), title: value == null ? '' : String(value) };
  const date = new Date(time), otherDay = now != null && zonedDay(date) !== zonedDay(now);
  const text = otherDay ? formatZoned(date, locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : formatZoned(date, locale, { hour: '2-digit', minute: '2-digit' });
  return { text, title: displayTime(value, level, locale) };
}
const toolEvents = new Set(['pre_tool_use', 'post_tool_use', 'post_tool_failure', 'permission_request']);
const inEvents = new Set(['user_prompt_submit']);
const outEvents = new Set(['stop', 'assistant_message', 'turn_complete']);
const badEvents = new Set(['crash_detected', 'activate_failed', 'activate_timeout', 'post_tool_failure']);
export function eventKind(event) {
  if (event.direction) return event.direction === 'in' ? 'in' : 'out';
  const type = event.event_type;
  if (toolEvents.has(type) || event.activity?.kind === 'tool') return 'tool';
  if (inEvents.has(type)) return 'in';
  if (outEvents.has(type)) return 'out';
  if (String(type ?? '').startsWith('subagent')) return 'bot';
  return 'power';
}
const toolSuffix = { post_tool_use: 'wb.event.toolDone', post_tool_failure: 'wb.event.toolFailed' };
/**
 * Tool events name the tool: "运行命令" in plain view; the tool name and its monospace argument when technical.
 * A failure an automatic restart caused (`interrupted`) says so instead of "failed".
 */
export function toolEventLabel(document, event, { level = 'plain', t = key => key, interrupted = false } = {}) {
  const type = event.event_type, name = event.metadata?.tool_name;
  if (!toolEvents.has(type) || !name) return null;
  const node = element(document, 'span', undefined, 'wb-ev-t');
  const key = interrupted ? 'wb.event.toolInterrupted' : toolSuffix[type];
  const suffix = key ? ' · ' + t(key) : '';
  if (level === 'technical') {
    node.append(element(document, 'span', name, 'wb-tool'));
    if (event.metadata.tool_detail) node.append(element(document, 'span', event.metadata.tool_detail, 'wb-ev-args wb-mono'));
    if (suffix) node.append(element(document, 'span', suffix, 'wb-sub'));
    node.title = type;
  } else {
    const tool = toolLabel(name, 'plain', t);
    node.textContent = type === 'permission_request' ? t('wb.event.permission_request') + ' · ' + tool : tool + suffix;
  }
  return node;
}
/**
 * One timeline line: time | round icon | label. Shared by recent activity and the full timeline.
 * `after` (a repeat count, for one) follows the label on the same line. A tool call an automatic restart cut off
 * (`interrupted`) is no error: it reads in the neutral style and says it was interrupted.
 */
export function eventRow(document, event, { level = 'plain', t = key => key, label, className = 'wb-ev', now = null, after = null, interrupted = false } = {}) {
  const kind = eventKind(event);
  const node = element(document, 'div', undefined, `${className} wb-ev-${kind}${badEvents.has(event.event_type) && !interrupted ? ' wb-ev-bad' : ''}`);
  const domain = event.event_type ? 'event' : 'message';
  node.dataset.updateKey = `${domain}:${event.id ?? event.event_seq ?? `${event.timestamp}:${event.event_type ?? event.direction}:${event.agent_id ?? ''}`}`;
  const time = eventTime(event.timestamp, level, document.documentElement?.lang, now);
  const stamp = element(document, 'time', time.text); stamp.title = time.title;
  const mark = element(document, 'span', undefined, 'wb-ev-k');
  mark.append(icon(document, kind === 'bot' ? 'bot' : kind, 'xs'));
  const tool = label == null ? toolEventLabel(document, event, { level, t, interrupted }) : null;
  const text = tool ?? element(document, 'span', label ?? (interrupted ? t('wb.event.toolInterruptedPlain') : eventLabel(event, 'plain', t)), 'wb-ev-t');
  // Technical view keeps the readable label and adds the recorded event code after it.
  if (!tool && label == null && level === 'technical' && event.event_type) text.append(element(document, 'span', eventLabel(event, level, t), 'wb-ev-code'));
  if (after) text.append(after);
  node.append(stamp, mark, text);
  return node;
}

/**
 * One row for a run of identical events: the newest one, and when it repeats, how many times and
 * from when to when ("600 次 · 09:58 – 10:08", one time when both fall in the same minute). An `open`
 * group may continue before what was read: "100+ 次 · 至 10:08". Full or raw times stay in the tooltip.
 */
export function repeatRow(document, group, { level = 'plain', t = key => key, className = 'wb-ev', now = null } = {}) {
  const step = group.newest;
  if (!technical(level) && step.kind === 'commentary') {
    return eventRow(document, step.event, { level, t, className: `${className} wb-ev-commentary`, now, label: step.text });
  }
  if (!technical(level) && step.kind === 'tool') {
    const label = stepText(step, t) + (step.count > 1 ? ` ×${step.count}` : '');
    const values = [step.status === 'done' ? null : t(`chat.activity.${step.status}`),
      step.duration == null ? null : formatDuration(step.duration, t)].filter(Boolean);
    return eventRow(document, step.event, { level, t, className: `${className}${step.status === 'failed' ? ' wb-ev-bad' : ''}`,
      now, label, interrupted: step.status === 'interrupted',
      after: values.length ? element(document, 'span', values.join(' · '), 'wb-ev-rep') : null });
  }
  const interrupted = group.newest.interrupted === true;
  if (group.count < 2 && !group.open) return eventRow(document, group.newest.event, { level, t, className, now, interrupted });
  const lang = document.documentElement?.lang;
  const from = eventTime(group.oldest.event.timestamp, level, lang, now), to = eventTime(group.newest.event.timestamp, level, lang, now);
  const text = group.open ? t('wb.timeline.repeatedUntil', { count: group.count, to: to.text })
    : from.text === to.text ? t('wb.timeline.repeatedAt', { count: group.count, at: to.text })
      : t('wb.timeline.repeated', { count: group.count, from: from.text, to: to.text });
  const repeat = element(document, 'span', text, 'wb-ev-rep');
  repeat.title = group.open ? to.title : from.title === to.title ? to.title : `${from.title} – ${to.title}`;
  const node = eventRow(document, group.newest.event, { level, t, className, now, after: repeat, interrupted });
  node.classList.add('wb-ev-merged');
  return node;
}

/** Every recorded event of a group: those that belong to a run and those that belong to none. */
export const groupEventCount = data => (data.totalEvents ?? 0) + (data.unattributed ?? 0);

const sameModel = (a, b) => a.runtime === b.runtime && a.mode === b.mode &&
  (a.mode === 'default' || (a.model === b.model && a.effort === b.effort));
// A run without a credential field ran on the engine's own login. The expected credential is null when the server
// could not tell it (unreadable settings, or a saved credential that is gone): then only engine and model count.
const runCredential = launchConfig => Object.hasOwn(launchConfig, 'credential') ? launchConfig.credential : 'builtin';
const credentialDiffers = (launch, desired) => desired.credential != null && runCredential(launch) !== desired.credential;
const same = (a, b) => sameModel(a, b) && !credentialDiffers(a, b);
function pendingModel(row) {
  return !row.target?.onlyMulti && Boolean(row.presence === 'running' && row.launchConfig && row.desired &&
    !same(row.launchConfig, row.desired));
}
/** Whether the saved configuration is what runs: applied, pending (next safe point), mismatch (started with it but
 * reports another model, which a restart does not fix), not_running or unknown. */
export function configStatus(row) {
  if (pendingModel(row)) return 'pending';
  if (row.presence === 'running' && row.runtimeInfo?.modelMismatch === true) return 'mismatch';
  if (row.presence === 'running' && Object.hasOwn(row.runtimeInfo ?? {}, 'modelMatches')) {
    return ({ true: 'applied', false: 'pending', null: 'unknown' })[String(row.runtimeInfo.modelMatches)] ?? 'unknown';
  }
  if (['running', 'starting'].includes(row.presence)) return row.launchConfig ? 'applied' : 'unknown';
  return 'not_running';
}
/** "Claude · opus · 思考强度 high" in plain view; the bare values when technical. */
export function configText(row, level = 'plain', t = key => key) {
  const running = ['running', 'starting'].includes(row.presence) && row.launchConfig;
  const value = running ? row.launchConfig : row.target?.runtime ? row.target : null;
  if (row.customModel) {
    return customModelText(value?.runtime, row.customModel, t);
  }
  if (level === 'technical' || !value) return modelCell(row, t);
  const model = typeof value.model === 'object' ? value.model?.model : value.model ?? value.mode;
  const effort = visibleEffort(value.effort ?? value.model?.effort);
  return [runtimeName(value.runtime), model, effort ? t('wb.term.effort') + ' ' + effort : null].filter(Boolean).join(' · ');
}

function idleDuration(seconds, t) {
  const elapsed = Math.max(0, Math.floor(seconds));
  if (elapsed < 60) return t(elapsed === 1 ? 'wb.detail.durationSecond' : 'wb.detail.durationSeconds', { count: elapsed });
  const minutes = Math.floor(elapsed / 60);
  const minuteText = count => t(count === 1 ? 'wb.detail.durationMinute' : 'wb.detail.durationMinutes', { count });
  if (minutes < 60) return minuteText(minutes);
  const hours = Math.floor(minutes / 60), remaining = minutes % 60;
  return [t(hours === 1 ? 'wb.detail.durationHour' : 'wb.detail.durationHours', { count: hours }),
    remaining ? minuteText(remaining) : null].filter(Boolean).join(' ');
}

/** Display the primary status computed by the group resource without reclassifying it. */
export function detailDisplayRow(row) { return row; }

function nowCard(document, row, data, { level, t, snapshot, onRaw, showLastReceived, agents }) {
  const kind = row.state?.kind ?? 'unknown';
  const card = element(document, 'div', undefined, 'wb-now-card');
  const title = element(document, 'div', undefined, 'wb-now-title');
  card.append(title);
  const tools = row.tools ?? [];
  if (!technical(level)) {
    const recent = newestFirst(eventRows((data.recent ?? []).filter(event => event.run_id === row.live?.runId), { plain: true }));
    const end = recent.findIndex(item => ['stop', 'turn_complete', 'dashboard_interrupt'].includes(item.event.event_type));
    if (end >= 0) recent.length = end;
    const running = plainActivityRows(recent, t).filter(step => step.kind === 'tool' && step.start && step.status === 'running');
    const labels = tools.length ? tools.map(tool => {
      const named = running.filter(item => item.event.metadata?.tool_name === tool.name);
      const step = running.find(item => tool.id != null && tool.id === (item.event.metadata?.tool_use_id ?? item.event.metadata?.call_id)) ??
        (named.length === 1 ? named[0] : null);
      return step ? stepText(step, t) : toolLabel(tool.name, 'plain', t);
    }) : running.map(step => stepText(step, t));
    const waiting = row.wait && (row.flags?.waitingSlot || row.flags?.blocked || row.flags?.startFailed || kind === 'unknown');
    const status = waiting ? waitText({ ...row.wait, pendingCount: row.queue?.pending?.count }, 'plain', t)
      : kind === 'working' ? [labels.length ? labels.join(t('wb.detail.toolSeparator')) : t('wb.state.working'),
        agents.length ? countLabel(t, 'wb.detail.backgroundAgents', agents.length) : null].filter(Boolean).join(' · ')
        : kind === 'offline' ? t('wb.detail.standby') : t('wb.state.' + kind);
    title.append(icon(document, kind === 'working' ? 'tool' : row.flags?.startFailed ? 'alert' : kind === 'unknown' ? 'help' : 'clock'), element(document, 'span', status));
    const progress = kind === 'working' && recent.find(item => item.event.activity?.kind === 'commentary');
    if (progress) card.append(element(document, 'p', progress.event.activity.text, 'wb-now-sub'));
    if (kind === 'idle' && row.duration != null) title.append(element(document, 'span', ' · ' + t('wb.detail.idleElapsed', { duration: idleDuration(row.duration, t) }), 'wb-dur'));
    if (kind === 'working') card.classList.add('wb-now-work');
    else if (waiting || kind === 'unknown') card.classList.add(row.flags?.startFailed ? 'wb-now-err' : kind === 'unknown' ? 'wb-now-unk' : 'wb-now-wait');
  } else if (tools.length) {
    card.classList.add('wb-now-work');
    for (const [index, tool] of tools.entries()) {
      const line = index === 0 ? title : element(document, 'div', undefined, 'wb-now-title');
      line.append(icon(document, 'tool'), element(document, 'span', toolLabel(tool.name, level, t), 'wb-detail-tool'));
      line.title = tool.name;
      if (index === 0 && row.duration != null) {
        const pill = element(document, 'span', undefined, 'wb-pill wb-busy wb-push');
        pill.append(element(document, 'i', undefined, 'wb-dot'), element(document, 'span', t('wb.detail.runningFor')), element(document, 'span', shortDuration(row.duration), 'wb-dur'));
        line.append(pill);
      }
      if (index > 0) card.append(line);
      if (level === 'technical' && tool.detail) card.append(element(document, 'div', tool.detail, 'wb-args'));
    }
  } else if (row.wait) {
    const failed = row.wait.kind === 'start_failed' || Boolean(row.flags?.startFailed);
    card.classList.add(failed ? 'wb-now-err' : kind === 'unknown' ? 'wb-now-unk' : 'wb-now-wait');
    title.append(icon(document, failed ? 'alert' : kind === 'unknown' ? 'help' : 'clock'), element(document, 'span', t('wb.state.' + kind)));
    card.append(element(document, 'p', waitText({ ...row.wait, pendingCount: row.queue?.pending?.count }, level, t), 'wb-now-sub'));
  } else {
    if (row.flags?.startFailed) card.classList.add('wb-now-err');
    const glyph = icon(document, kind === 'offline' ? 'power' : row.flags?.startFailed ? 'alert' : kind === 'unknown' ? 'help' : 'clock');
    title.append(glyph, element(document, 'span', kind === 'offline' ? t('wb.detail.standby') : t('wb.state.' + kind)));
    if (row.duration != null && !['offline', 'unknown'].includes(kind)) title.append(element(document, 'span', shortDuration(row.duration), 'wb-dur'));
  }
  // Unless a credential wait already says so, the session shows a credential that would stop its next message.
  const status = groupHealth(row, snapshot.instance, row.wait?.runtime ?? undefined);
  const health = !['auth_wait', 'rate_wait'].includes(row.wait?.kind) && Object.hasOwn(HEALTH_LABELS, status) ? status : null;
  if (health) {
    card.append(element(document, 'p', t('wb.detail.credentialHealth', { state: t(HEALTH_LABELS[health]) }), 'wb-now-sub'));
    if (!['wb-now-work', 'wb-now-err', 'wb-now-unk'].some(name => card.classList.contains(name))) card.classList.add('wb-now-wait');
  }
  annotateStatus(document, title, row, { t, now: data.now });
  if (showLastReceived && row.preview) card.append(element(document, 'p', lastReceived(row, t, { now: data.now }), 'wb-now-sub'));
  if (technical(level)) {
    // A preview labelled with its source offers the stored message, folded: headers, ids and line breaks included.
    // It is read when opened (`onRaw`); `data.raw` holds that read for this group's current preview.
    if (showLastReceived && row.preview?.source) {
      const stored = data.raw?.key === rawKey(row) ? data.raw : null;
      const raw = element(document, 'details', undefined, 'wb-now-raw');
      raw.dataset.updateKey = 'raw:' + rawKey(row);
      raw.dataset.updateOpen = 'true';
      raw.open = Boolean(stored?.open);
      const summary = element(document, 'summary');
      summary.append(icon(document, 'chev', 'xs'), element(document, 'span', t('wb.detail.rawMessage')));
      raw.append(summary);
      if (stored?.open) raw.append(stored.status === 'ok' && stored.text != null ? element(document, 'pre', stored.text, 'wb-mono')
        : element(document, 'p', [t(stored.status === 'loading' ? 'wb.detail.rawLoading' : 'wb.detail.rawUnavailable'), stored.status === 'error' ? stored.error : null].filter(Boolean).join(' · '), 'wb-now-raw-note'));
      listen(raw, 'toggle', event => onRaw(event.currentTarget.open));
      card.append(raw);
    }
    if (['starting', 'stopping', 'unknown'].includes(kind) ||
        ['blocked', 'waitingSlot', 'startFailed', 'unreadable'].some(flag => row.flags?.[flag])) {
      const evidence = detailEvidence(row, snapshot);
      const details = element(document, 'details', undefined, 'wb-detail-evidence');
      details.open = false;
      const summary = element(document, 'summary');
      // The reason code stays visible (this is the technical view) after a readable phrase when there is one.
      const readable = evidence.headline === 'no_rule' ? t('wb.detail.evidenceNoRule') : null;
      summary.append(icon(document, 'chev', 'xs'), element(document, 'span', t('wb.detail.evidence') + ' · ' + (readable ?? '')),
        element(document, 'span', evidence.headline, 'wb-ev-code'));
      details.append(summary);
      const table = element(document, 'table'), body = element(document, 'tbody');
      for (const item of evidence.samples) {
        const line = element(document, 'tr', undefined, item.hit ? 'wb-hit' : undefined);
        line.dataset.updateKey = item.source;
        const age = element(document, 'td', sampleAge(item.at, data.now ?? Date.now(), t));
        if (item.at != null) age.title = String(item.at);
        const label = item.labelKey ? t(item.labelKey) + (item.runtime ? ' · ' + runtimeName(item.runtime) : '') : item.source;
        line.append(element(document, 'td', label), element(document, 'td', item.source === 'sources' ? '' : item.value == null ? '—' : String(item.value)), age);
        body.append(line);
      }
      table.append(body); details.append(table); card.append(details);
    }
  }
  return card;
}

/** Which read of a stored message belongs to this row: the group and its current preview's time. */
export function rawKey(row) {
  return `${row.sessionGroup ?? 'origin'}\n${row.preview?.timestamp ?? ''}`;
}

export function renderOverview(root, row, data = {}, { document = root.ownerDocument, t = key => key,
  level = 'plain', snapshot = {}, showLastReceived = true, onTimeline = () => {}, onMemory = () => {}, onConfig = () => {}, onObserve = null, onRaw = () => {},
  currentTime = Date.now() } = {}) {
  root.replaceChildren();
  const section = (key, className, glyph) => {
    const node = element(document, 'section', undefined, 'wb-detail-section ' + className);
    node.dataset.updateKey = key;
    const head = element(document, 'h3'); head.append(icon(document, glyph, 'xs'), element(document, 'span', t(key)));
    node.append(head); root.append(node); return node;
  };
  const now = section('wb.detail.now', 'wb-detail-now', 'activity');
  const agents = activeSubagents(data.currentEvents ?? [], row.live?.runId);
  const card = nowCard(document, detailDisplayRow(row, currentTime), { ...data, now: currentTime }, { level, t, snapshot, onRaw, showLastReceived, agents });
  now.append(card);
  if (technical(level) && agents.length) {
    const subs = element(document, 'div', undefined, 'wb-subs');
    for (const agent of agents) {
      const tag = element(document, 'span', undefined, 'wb-tag');
      tag.dataset.updateKey = agent.id;
      tag.append(icon(document, 'bot', 'xs'), element(document, 'span', t('wb.detail.subagent') + ' · ' + agent.name));
      subs.append(tag);
    }
    now.append(subs);
  }
  // Sleeping groups enter the observer page's no-session/history branch. The button closes the card it belongs to.
  if (technical(level) && onObserve) {
    const foot = element(document, 'div', undefined, 'wb-now-foot');
    const live = element(document, 'button', undefined, 'wb-btn wb-btn-sm'); live.type = 'button';
    live.dataset.observerGroup = row.sessionGroup ?? 'origin';
    live.title = t('wb.detail.observe'); live.setAttribute('aria-label', t('wb.detail.observe'));
    live.append(icon(document, 'term', 'xs'), element(document, 'span', t('wb.detail.observe')));
    listen(live, 'click', () => onObserve('live')); foot.append(live); card.append(foot);
  }
  // Newest first, dated when not from today. The count covers the same events: those in runs and those in none.
  const recent = section('wb.detail.recent', 'wb-detail-recent', 'clock');
  for (const group of recentRows(data.recent ?? [], { level, t })) recent.append(repeatRow(document, group, { level, t, now: currentTime }));
  const events = groupEventCount(data), runs = data.totalRuns ?? 0;
  const timeline = element(document, 'button', t('wb.detail.fullTimeline', { events: t(events === 1 ? 'wb.detail.timelineEvent' : 'wb.detail.timelineEvents', { count: events }),
    runs: t(runs === 1 ? 'wb.detail.timelineRun' : 'wb.detail.timelineRuns', { count: runs }) }), 'wb-link-btn wb-chev');
  timeline.type = 'button'; listen(timeline, 'click', onTimeline); recent.append(timeline);
  const memory = section('wb.detail.memory', 'wb-detail-memory', 'book');
  const line = element(document, 'div', undefined, 'wb-mem-line');
  const count = data.backlog?.count;
  line.append(element(document, 'span', count == null ? t('wb.detail.memoryUnknown') : count ? countLabel(t, 'wb.detail.memoryPending', count) : t('wb.detail.memorySaved')));
  const link = element(document, 'button', t('wb.detail.memoryLink', { count: count == null ? t('wb.unknown') : count }), 'wb-link-btn wb-chev');
  link.type = 'button'; listen(link, 'click', onMemory); line.append(link);
  memory.append(line);
  const config = section('wb.detail.config', 'wb-detail-config', 'sliders');
  const cfg = element(document, 'div', undefined, 'wb-cfg-line');
  const status = configStatus(row);
  cfg.append(element(document, 'b', configText(row, level, t)));
  if (status === 'pending') {
    const desired = row.desired;
    // Name the credential when it is part of what changes, so a pending line with the same model still says why.
    const credential = row.launchConfig && desired && credentialDiffers(row.launchConfig, desired)
      ? desired.credential === 'builtin' ? t('wb.cred.builtin') : desired.credentialName || desired.credential : null;
    cfg.append(element(document, 'span', t('wb.pending') + ' · ' + [runtimeName(desired?.runtime), desired?.model, visibleEffort(desired?.effort), credential].filter(Boolean).join(' · '), 'wb-config-pending wb-txt-warn'),
      element(document, 'span', t('wb.config.running') + ' · ' + modelCell(row, t), 'wb-sub'));
  } else if (status === 'mismatch') {
    cfg.append(element(document, 'span', mismatchText(row.runtimeInfo, t), 'wb-config-mismatch wb-txt-warn'));
  } else cfg.append(element(document, 'span', t('wb.config.state.' + status), status === 'unknown' ? 'wb-txt-warn' : 'wb-cfg-state'));
  if (level !== 'technical' && row.desired?.mode) cfg.append(element(document, 'span', '· ' + t(row.desired.mode === 'override' ? 'wb.config.source.override' : 'wb.config.source.default'), 'wb-sub'));
  // The credential the group chose for itself, whatever the engine and model follow; the technical view adds its id.
  // A pending line that already names it, because the credential is what changes, is not repeated.
  const chosen = row.desired?.credentialSource === 'group' ? row.desired.credential : null;
  if (typeof chosen === 'string' && !(status === 'pending' && row.launchConfig && credentialDiffers(row.launchConfig, row.desired))) {
    const named = chosen === 'builtin' ? t('wb.cred.builtin') : row.desired.credentialName || chosen;
    cfg.append(element(document, 'span', '· ' + t('wb.cred.setting') + ' ' + named + (level === 'technical' && named !== chosen ? ' (' + chosen + ')' : ''), 'wb-sub'));
  }
  const edit = element(document, 'button', t('wb.detail.modify'), 'wb-btn wb-btn-secondary wb-btn-sm'); edit.type = 'button'; listen(edit, 'click', onConfig); cfg.append(edit);
  config.append(cfg);
  if (row.rotationWarning) {
    config.append(element(document, 'p', t('wb.settings.thresholdAboveCompaction', row.rotationWarning), 'wb-note wb-txt-warn'));
  }
  if (level === 'technical') {
    const numbers = element(document, 'div', undefined, 'wb-detail-numbers');
    for (const number of detailNumbers(row, data, t)) {
      const cell = element(document, 'div', t(number.key), number.pct >= 75 ? 'wb-hi' : undefined);
      cell.dataset.updateKey = number.key;
      cell.append(element(document, 'b', number.value));
      if (number.pct != null) {
        const bar = element(document, 'span', undefined, 'wb-meter' + (number.pct >= 75 ? ' wb-warn' : ''));
        const fill = element(document, 'i'); fill.style.width = Math.max(0, Math.min(100, number.pct)) + '%'; bar.append(fill); cell.append(bar);
      }
      if (number.note) cell.append(element(document, 'small', t(number.note)));
      if (number.memory) {
        const go = element(document, 'button', t('wb.detail.groupMemory'), 'wb-link-btn wb-chev'); go.type = 'button'; listen(go, 'click', onMemory); cell.append(go);
      }
      numbers.append(cell);
    }
    root.append(numbers);
  }
  return { config, now, recent, memory };
}
