import { projectApiTimestamps } from '../../src/lib/wire-time.js';
// Fixed API answers for the workbench browser case: one instance with a few session groups, scheduled tasks,
// a memory tree with a long file, and settings. Shapes follow the dashboard's own routes; values are invented.
// Every answer is computed from `now`, so the page's relative times stay stable within one run.

import { projectGroup, projectListRow } from '../../src/lib/workbench/groups-api.js';
import { eventTypesFor, runRestartEffect } from '../../public/js/wb/timeline-rows.js';
import { keyPage } from './key-pages.js';
import { memoryEntriesPage } from './memory-entries-api.js';
import { memoryBacklogPage, parseBacklogQuery } from '../../src/lib/workbench/memory-backlog.js';

/** Answers GET /api/memory/backlog from every group of a case, through the server's own order, search and paging. */
export function backlogAnswer({ groups = [], budgets = null }, url) {
  return memoryBacklogPage({ groups, budgets }, parseBacklogQuery(url.searchParams));
}

const iso = ms => new Date(ms).toISOString();
const queue = (pending = 0, running = 0) => ({ pending: { count: pending, oldestAt: null, head: null }, running: { count: running }, fence: null });

const GROUP = 'telegram:dm-1001';
const LONG_FILE = 'state.md';
const GROUP_FILE = `session-groups/${GROUP}/state.md`;

function rows(now) {
  const sec = ms => Math.floor(ms / 1000);
  return [
    { sessionGroup: 'origin', origin: true, presence: 'running', name: null, state: { kind: 'idle' }, duration: 380, tools: [], queue: queue(), contextPct: 23,
      launchConfig: { runtime: 'claude', mode: 'default' }, target: { runtime: 'claude', model: 'default' }, desired: { runtime: 'claude', mode: 'default' },
      createdAt: sec(now - 3600e3), live: { runId: 'run-origin', sessionId: 's0' }, preview: { text: 'Daily report sent' }, c4: null },
    { sessionGroup: GROUP, presence: 'running', name: { displayName: 'Telegram direct chat with a long display name' }, state: { kind: 'working' }, flags: { queued: { count: 1 }, blocked: { reason: 'rate_limited' } }, duration: 252,
      tools: [{ name: 'Bash', detail: 'npm test', startedAt: now - 64e3 }], queue: queue(1, 1), contextPct: 64,
      launchConfig: { runtime: 'claude', mode: 'default' }, target: { runtime: 'claude', model: 'default' }, desired: { runtime: 'claude', mode: 'default' },
      createdAt: sec(now - 30 * 60e3), live: { runId: 'run-tg', sessionId: 's1' }, preview: { text: 'Run the tests again please' }, c4: { componentName: 'telegram', lastActivityAt: now - 60e3 } },
    { sessionGroup: 'lark:oc_product', presence: 'not_running', name: { displayName: 'Product weekly' }, state: { kind: 'offline' }, duration: null, tools: [], queue: queue(),
      contextPct: null, launchConfig: null, target: { runtime: 'claude', model: 'default' }, desired: { runtime: 'claude', mode: 'default' },
      createdAt: null, live: null, preview: { text: 'Agenda is ready' }, c4: { componentName: 'lark', lastActivityAt: now - 7200e3 } },
  ];
}

// Scenario rows may carry raw observations for detail cases. List answers always
// pass through the real contract projection, so raw fixture fields cannot leak.
function detailRow(row) {
  const id = row.id ?? row.sessionGroup;
  const offline = row.state?.kind === 'offline' || row.presence === 'not_running';
  const noResponse = row.noResponse ? projectGroup(row, { readAt: 0 }).flags.noResponse : null;
  return { ...row, id, side: offline ? 'offline' : 'running', flags: { ...row.flags, ...(noResponse ? { noResponse } : {}) },
    displayName: row.displayName ?? row.name?.displayName ?? (id === 'origin' ? 'Origin' : id),
    channel: row.channel ?? row.c4?.componentName ?? (id === 'origin' ? null : id.split(':')[0]),
    runtime: row.runtime ?? row.target?.runtime ?? null, model: row.model ?? row.target?.model ?? null,
    runtimeOverridden: row.runtimeOverridden ?? false, modelOverridden: row.modelOverridden ?? (row.launchConfig?.mode === 'override'),
    lastActivityAt: row.lastActivityAt ?? (row.c4?.lastActivityAt == null ? null : iso(row.c4.lastActivityAt)),
    ...(offline ? {} : { mainAgent: row.mainAgent ?? (row.state?.kind === 'working' ? 'busy' : 'idle') }) };
}
function groupList(url, values, readAt, listKnown, defaultLimit = 50) {
  const { searchParams } = url, side = searchParams.get('side'), flag = searchParams.get('flag');
  const q = searchParams.get('q')?.toLowerCase(), runtime = searchParams.get('runtime');
  const predicates = ['runtimeOverridden', 'modelOverridden'].filter(key => searchParams.has(key));
  const matches = values.map(detailRow).filter(row => (!side || row.side === side) && (!flag || row.flags?.[flag]) &&
    (!runtime || row.runtime === runtime) && (!q || (row.id + '\n' + row.displayName).toLowerCase().includes(q)) &&
    predicates.every(key => searchParams.get(key) === String(row[key])));
  const limit = Number(searchParams.get('limit') ?? defaultLimit), start = Number(searchParams.get('cursor') ?? 0);
  return { readAt, listKnown, items: matches.slice(start, start + limit).map(projectListRow),
    nextCursor: start + limit < matches.length ? String(start + limit) : null,
    ...(searchParams.get('include') === 'total' ? { total: matches.length } : {}) };
}

function detailIncludes(url, raw, config) {
  const include = url.searchParams.get('include')?.split(',') ?? (url.pathname.endsWith('/origin') ? ['raw', 'config'] : []);
  return { ...(include.includes('raw') ? { raw } : {}), ...(include.includes('config') ? { config } : {}) };
}

export function workbenchSnapshot(now) {
  const list = rows(now);
  return { readAt: now, mode: 'multi', view: 'multi', rows: list, listKnown: true, baselineRuntime: 'claude',
    instance: { runtimeHealth: { claude: { health: 'ok' }, codex: { health: 'ok' } }, accounts: { claude: { used_percentage: 42 }, codex: null },
      pool: { ready: 2, starting: 0, reclaiming: 0, waiting: 0, capacity: 4, used: 2 }, services: { online: 6, total: 6 },
      system: { sampledAt: now - 12000, cpuPct: 23.4, cpuCount: 8, memUsedBytes: 2147483648, memTotalBytes: 17179869184, diskUsedPct: 61.6, diskFreeBytes: 43218108416 } } };
}

export function workbenchInstanceAnswer(value, now) {
  const raw = value.instance, system = raw.system ?? {}, resources = raw.resources ?? {
    scope: 'host', cpu_pct: system.cpuPct ?? null, cpu_count: system.cpuCount ?? null, cpu_source: 'host',
    mem_pct: system.memTotalBytes ? system.memUsedBytes / system.memTotalBytes * 100 : null,
    mem_used_bytes: system.memUsedBytes ?? null, mem_total_bytes: system.memTotalBytes ?? null, mem_source: 'host',
    disk_pct: system.diskUsedPct ?? null, disk_free_bytes: system.diskFreeBytes ?? null, disk_total_bytes: null,
    sampledAt: system.sampledAt ?? null,
  };
  return { agent: { name: 'browser-case' }, color: null, tz: 'UTC', default_runtime: value.baselineRuntime ?? 'claude',
    session_mode: { sessionMode: value.mode === 'unreadable' ? null : value.mode, transition: null, globalGate: null, blocked: null,
      supervisor: 'reachable', lastCompleted: null, lastEvents: [] },
    versions: { zylos: { installed: '0.9.4', latest: null, update: null }, claude: { installed: '2.1.80', latest: null, update: null }, codex: { installed: null, latest: null, update: null } },
    defaults: { claude: { model: 'opus', effort: 'high', threshold: 70, model_thresholds: null, session_hot_ttl: null }, codex: { model: 'gpt-5.5', effort: 'high', threshold: 70, model_thresholds: null, session_hot_ttl: null } },
    runtimeHealth: raw.runtimeHealth, accounts: raw.accounts, supervisorPaused: raw.supervisorPaused ?? false,
    autoRestarts: raw.autoRestarts ?? 0, resources, services: { ...raw.services, channels: raw.services?.channels ?? [] } };
}

function schedule(now) {
  const s = Math.floor(now / 1000);
  const recent = Array.from({ length: 10 }, (_, i) => ({ id: i, status: i === 7 ? 'timeout' : 'success', executedAt: s - (10 - i) * 3600, duration: 120e3, error: null }));
  const task = (id, name, fields) => ({ id, name, prompt: `${name} prompt`, type: 'recurring', status: 'pending', cron: '0 8 * * *', intervalSeconds: null,
    nextRunAt: null, lastRunAt: s - 3600, updatedAt: s - 86400, priority: 3, requireIdle: false, missThreshold: 300, showLastError: false, lastError: null,
    recent, nextRuns: { runs: [], in24h: [] }, target: { kind: 'origin' }, reply: null, reenable: false, ...fields });
  // Runs spread across the next day, several close together and one at its very end, so a run marker sits at the
  // right edge of the phone timeline, where it would widen the page if the timeline did not clip it.
  const every = (start, step, count) => Array.from({ length: count }, (_, i) => s + start + i * step);
  const tasks = [
    task('t-hourly', 'hourly-report', { type: 'interval', cron: null, intervalSeconds: 3600, nextRuns: { runs: every(1500, 3600, 3), in24h: every(1500, 3600, 24) } }),
    task('t-morning', 'morning-briefing', { nextRuns: { runs: every(9000, 86400, 3), in24h: [s + 9000] },
      target: { kind: 'group', sessionGroup: GROUP, componentName: 'telegram', displayName: 'Telegram direct chat' } }),
    task('t-night', 'evening-reflection', { cron: '45 23 * * *', nextRuns: { runs: every(80000, 86400, 2), in24h: [s + 80000, s + 80300, s + 86340] } }),
    task('t-paused', 'weekend-digest', { status: 'paused', cron: '0 10 * * 6,0' }),
  ];
  const days = Array.from({ length: 7 }, (_, i) => ({ date: iso(now - (6 - i) * 86400e3).slice(0, 10), success: 8, timeout: i === 3 ? 1 : 0, failed: 0 }));
  return { available: true, tz: 'UTC', readAt: now, kpi: { enabled: 3, paused: 1, running: 0, next24h: 28, partialPreview: false, runs7d: 57, bad7d: 1, successRate7d: 56 / 57 },
    daily7d: { tz: 'UTC', utcFallback: false, days }, items: tasks, nextCursor: null,
    counts: { all: 4, enabled: 3, paused: 1, failed: 0, completed: 0 },
    timelineTasks: tasks.filter(item => item.nextRuns.in24h.length).map(({ id, name, priority, nextRuns }) => ({ id, name, priority, nextRuns: { in24h: nextRuns.in24h } })) };
}

function memoryFiles(now) {
  const file = (path, size) => ({ type: 'file', name: path.split('/').at(-1), path, size_bytes: size, mtime: iso(now - 7200e3), renderable: true });
  // Enough shared files that the list is taller than a phone screen, so opening a file from below the fold is checked.
  const reference = Array.from({ length: 14 }, (_, i) => file(`reference/note-${String(i + 1).padStart(2, '0')}.md`, 2000 + i));
  return [file('identity.md', 9000), file(LONG_FILE, 12100), file('references.md', 7800), ...reference,
    file(GROUP_FILE, 2150), file(`session-groups/${GROUP}/handoff.md`, 820), file('session-groups/lark:oc_product/state.md', 1430)];
}
const MEMORY_GROUPS = { names: { [GROUP]: 'Telegram direct chat', 'lark:oc_product': 'Product weekly' }, badges: { [GROUP]: { count: 12 } } };

// Longer than a phone screen, so the share of the first screen the open file takes is measured on real text.
const longText = '# Current state\n\n## Doing now\n- Second prototype round, settings and memory pages\n- Re-review after the next round\n'
  + Array.from({ length: 10 }, (_, i) => `\n## Week ${i + 1}\n- Monday: merge duplicate memory entries and add missing source links.\n- Wednesday: check the scheduled task history; both timeouts are explained.\n- Friday: file the review notes and wait for the owner to confirm.\n`).join('');

// The busy group's current run: a few events a person can follow, then 600 router `release` diagnostics (one a
// second), then the turn ends. Reads answer like the dashboard's: by run or group, by type, in sequence order.
function runEvents(now) {
  let seq = 0;
  const event = (type, msAgo, category) => ({ id: `e${++seq}`, event_seq: seq, timestamp: iso(now - msAgo), event_type: type, category,
    run_id: 'run-tg', session_group: GROUP, runtime: 'claude', metadata: {} });
  return [event('session_start', 20 * 60e3, 'session'), event('user_prompt_submit', 19 * 60e3, 'turn'), event('pre_tool_use', 18 * 60e3, 'tool'),
    event('post_tool_use', 17 * 60e3, 'tool'), ...Array.from({ length: 600 }, (_, i) => event('release', 16 * 60e3 - i * 1000, 'diagnostic')),
    event('stop', 5 * 60e3, 'turn')];
}
// The stopped group's two earlier runs, newest first, each ended by the supervisor's automatic restart: run A after a
// reminder the main agent never answered, run D after a tool ran too long. Each restart is followed a second later by
// the crash report the exit it caused leaves in the same run, and a moment after it by the failure of the tool call it
// cut off (as recorded: 0.19 s after a tool-timeout restart). Run D's same tool also failed on its own, long before.
export const STOPPED_GROUP = 'lark:oc_product';
function restartedRuns(now) {
  let seq = 1000;
  const run = (runId, endReason, endAgo, steps) => {
    const end = now - endAgo, events = steps.map(([type, before, category, metadata = {}]) => ({ id: `e${++seq}`, event_seq: seq,
      timestamp: iso(end - before), event_type: type, category, run_id: runId, session_group: STOPPED_GROUP, runtime: 'claude', metadata }));
    return { runId, endReason, startAt: events[0].timestamp, endAt: events.at(-1).timestamp, events };
  };
  const work = (from, count) => Array.from({ length: count }, (_, i) => [i % 2 ? 'post_tool_use' : 'pre_tool_use', from - i * 20e3, 'tool']);
  return [
    run('run-a', 'auto_restart_no_response', 2 * 3600e3, [['session_start', 3600e3, 'session'], ['user_prompt_submit', 3500e3, 'turn'],
      ...work(3400e3, 12), ['stop', 1500e3, 'turn'], ['user_prompt_submit', 1400e3, 'turn'], ['no_response_nudge', 600e3, 'diagnostic'],
      ['no_response_restart', 1100, 'diagnostic'], ['post_tool_failure', 600, 'tool', { tool_name: 'Bash' }], ['crash_detected', 0, 'session']]),
    run('run-d', 'auto_restart_tool_timeout', 5 * 3600e3, [['session_start', 1800e3, 'session'], ['user_prompt_submit', 1700e3, 'turn'],
      ['pre_tool_use', 1600e3, 'tool'], ['post_tool_failure', 1590e3, 'tool', { tool_name: 'WebFetch' }], ['tool_timeout_nudge', 900e3, 'diagnostic'],
      ['tool_timeout_restart', 1000, 'diagnostic'], ['post_tool_failure', 810, 'tool', { tool_name: 'WebFetch' }], ['crash_detected', 0, 'session']]),
  ];
}
function timeline(url, now) {
  const params = url.searchParams, group = decodeURIComponent(url.pathname.split('/')[3]);
  const types = eventTypesFor(params.get('filter') ?? 'all', params.get('level') ?? 'plain');
  const runId = params.get('runId'), limit = Number(params.get('limit') ?? 50);
  const all = group === STOPPED_GROUP ? restartedRuns(now).flatMap(run => run.events) : group === GROUP ? runEvents(now) : [];
  const effect = runRestartEffect(all);
  const after = params.get('direction') === 'after';
  const cursor = Number(params.get('cursor') ?? (after ? 0 : Infinity));
  const rows = all.filter(event => (!runId || event.run_id === runId) && (!types || types.includes(event.event_type)) &&
    effect(event) !== 'exit' && (after ? event.event_seq > cursor : event.event_seq < cursor));
  const items = (after ? rows.slice(0, limit) : rows.slice(-limit)).map(event => effect(event) === 'interrupted' ? { ...event, interrupted: true } : event);
  return { items, nextCursor: !after && rows.length > limit ? String(items[0].event_seq) : null,
    afterCursor: String(items.at(-1)?.event_seq ?? params.get('cursor') ?? 0) };
}
function runs(url, now) {
  const group = decodeURIComponent(url.pathname.split('/')[3] ?? ''), types = eventTypesFor('all', url.searchParams.get('level') ?? 'plain');
  // As the server counts: the crash report an automatic restart causes is not shown, so it is not counted.
  const count = events => { const effect = runRestartEffect(events); return events.filter(event => (!types || types.includes(event.event_type)) && effect(event) !== 'exit').length; };
  if (group === STOPPED_GROUP) {
    const list = restartedRuns(now).map(({ events, ...run }) => ({ ...run, n: count(events) }));
    return { items: list, nextCursor: null, totalEvents: list.reduce((sum, run) => sum + run.n, 0), totalRuns: list.length, unattributed: 0 };
  }
  if (group !== GROUP) return { items: [], nextCursor: null, totalEvents: 0, totalRuns: 0, unattributed: 0 };
  const all = runEvents(now);
  const n = count(all);
  return { items: [{ runId: 'run-tg', startAt: all[0].timestamp, endAt: all.at(-1).timestamp, n, endReason: 'running' }], nextCursor: null, totalEvents: n, totalRuns: 1, unattributed: 0 };
}

const meta = { runtime: 'claude', current_model: 'opus', current_effort: 'high', new_session_threshold: 70,
  models: [{ id: 'opus', display_name: 'Opus' }, { id: 'sonnet', display_name: 'Sonnet' }], efforts_by_model: { '*': ['low', 'medium', 'high'] } };

/** The JSON answer for a GET, or undefined when the case does not serve that path. */
function workbenchAnswerData(url, now) {
  const p = url.pathname;
  if (p === '/api/groups') {
    const values = rows(now);
    const archived = values.find(row => row.state.kind === 'offline');
    values.push({ ...archived, sessionGroup: 'lark:archived', name: { displayName: 'Archived room' } });
    const regularOffline = url.searchParams.get('side') === 'offline' && !url.searchParams.has('flag');
    return groupList(url, values, now, true, regularOffline ? 1 : 50);
  }
  if (p === '/api/groups/counts') return { readAt: now, listKnown: true, running: { total: 2, states: { working: 1, idle: 1, starting: 0, stopping: 0, unknown: 0 }, flags: { queued: 1, blocked: 1, waitingSlot: 0, startFailed: 0, unreadable: 0, noResponse: 0 } }, offline: { total: 2, waitingSlot: 0, startFailed: 0 }, pool: { used: 2, capacity: 4 } };
  if (/^\/api\/groups\/[^/]+$/.test(p) && !['search','activity','runtime-overrides','naming-prompt'].includes(p.split('/').at(-1))) {
    const group = decodeURIComponent(p.split('/').at(-1));
    const row = rows(now).find(row => row.sessionGroup === group);
    if (!row) return undefined;
    return { readAt: now, ...detailRow(row), ...detailIncludes(url, row.preview?.text ?? null, workbenchAnswer(new URL('http://fixture/api/groups/' + encodeURIComponent(group) + '/config'), now)), effective: row.target };
  }
  if (p === '/api/groups/activity') return { start: now - 59 * 60e3, cellSeconds: 60, groups: {} };
  if (p === '/api/schedules') return schedule(now);
  if (p.startsWith('/api/schedules/') && p.endsWith('/history')) return { items: [], nextCursor: null };
  if (p === '/api/memory/entries') return memoryEntriesPage(memoryFiles(now), url, MEMORY_GROUPS);
  if (p === '/api/memory/file') {
    const path = url.searchParams.get('path');
    return { path, name: path.split('/').at(-1), size_bytes: 12100, mtime: iso(now - 7200e3), sha256: '7c1e9a2d'.padEnd(64, '0'), markdown: true,
      text: path === LONG_FILE ? longText : `# ${path}\n\nShort file.\n` };
  }
  if (p === '/api/memory/git') return { commit: null };
  if (p === '/api/memory/backlog') return backlogAnswer({ groups: [{ sessionGroup: GROUP, displayName: 'Telegram direct chat', c4: { componentName: 'telegram' },
    count: 12, firstAt: null, aged: false }], budgets: { limits: {}, warnings: {} } }, url);
  if (p.endsWith('/backlog')) return { count: 12, firstAt: null };
  if (p.endsWith('/runs')) return runs(url, now);
  if (p.endsWith('/messages')) return { items: [], nextCursor: null, afterCursor: '0' };
  if (p.endsWith('/config')) {
    const pair = { runtime: 'claude', mode: 'default' };
    return { runtime: { ok: true, data: { desired: { mode: 'inherit' }, resolved: pair, running: { status: 'applied', launchConfig: pair } } },
      model: { ok: true, data: { runtime: 'claude', desired: pair, resolved: pair, running: { status: 'applied', launchConfig: pair } } } };
  }
  if (p === '/api/instance') return workbenchInstanceAnswer(workbenchSnapshot(now), now);
  if (p.endsWith('/events')) { const query = new URL(url); query.searchParams.set('session_group', decodeURIComponent(p.split('/')[3])); return timeline(query, now); }
  if (p === '/api/instance/runtime-options') return meta;
  if (p === '/api/instance/core-update') return { current: '1.0.0', latest: '1.0.0', hasUpdate: false, checkedAt: iso(now) };
  if (p === '/api/settings/pricing') return { active: 'claude', runtimes: { claude: { builtInModels: ['opus'], defaultModelPrices: { opus: { input: 5, output: 25, cacheRead: 0.5, cacheCreation: 10 } }, modelPrices: { opus: { input: 15, output: 75, cacheRead: 1.5, cacheCreation: 18.75 } },
    fastMode: { mode: 'multiplier', configuredMultiplier: null } },
  codex: { builtInModels: ['gpt-5.5'], defaultModelPrices: { 'gpt-5.5': { input: 1.25, output: 10, cacheRead: 0.125, cacheCreation: 0 } }, defaultPriorityModelPrices: {}, modelPrices: { 'gpt-5.5': { input: 1.25, output: 10, cacheRead: 0.125, cacheCreation: 0 } },
    builtInPriorityModels: [], priorityModelPrices: {}, fastMode: { mode: 'service_tier' } } } };
  if (p === '/api/usage/pricing') return { models: [], unmatched: [] };
  if (p === '/api/fleet') {
    const name = url.searchParams.get('name');
    const items = !name || name === 'browser-case' ? [{ name: 'browser-case', self: true, access: 'admin' }] : [];
    return { items, nextCursor: null, summary: { count: 1 }, updated_at: iso(now) };
  }
  if (p === '/api/fleet/agents') return { self: { name: 'browser-case' }, items: [], nextCursor: null, total: 0 };
  if (p === '/api/keys') return keyPage([], url);
  if (p === '/api/conversations') return { items: [], nextCursor: null };
  if (p === '/api/settings/timezone') return { tz: 'UTC' };
  if (p === '/api/settings/chat') return { chat_allow_remote: false };
  if (p === '/api/observer/status') return { state: 'not_installed' };
  if (p === '/api/usage/summary' || p.endsWith('/usage')) return { today: { tokens: 1200, cost: 1.5, cacheHitRate: 0.7 }, sevenDay: { tokens: 8000, cost: 9.2, cacheHitRate: 0.65 } };
  if (p === '/api/usage/series') return { tz: 'UTC', bucket: 'day', buckets: [iso(now)], totals: { tokens: 8000, cost: 9.2, messages: { in: 3, out: 2 }, costByRuntime: { claude: 9.2 }, otherCost: 1.25, cacheHitRate: 0.65 }, cost: [{ at: iso(now), runtime: 'claude', value: 9.2 }], tokensByRuntime: [], messages: [], rotations: [], tools: [], projects: { items: [] }, cache: [{ at: iso(now), value: 0.65 }] };
  if (p === '/api/instance/resources') return { current: {}, pm2: { online: 6, total: 6 }, series: [] };
  if (p === '/api/health') return { status: 'ok' };
  if (p === '/api/components') return components(now);
  if (p === '/api/skills') return skills();
  return undefined;
}

// Installed components in each row state the Components page draws: an update waiting, local edits, a stopped
// service, no service, a local install; plus leftovers that belong to no component. Ordered as the API orders them.
function components(now) {
  const github = name => ({ kind: 'github', repo: `zylos-ai/zylos-${name}` });
  const item = (name, summary, fields) => ({ name, summary, version: '1.2.0', latestVersion: '1.2.0', updateAvailable: false,
    source: github(name), service: { name: `zylos-${name}`, status: 'online' }, localChanges: 0, ...fields });
  return { nextCursor: null, items: [
    item('lark', 'Lark channel for messages and documents.', { version: '0.9.4', latestVersion: '0.10.0', updateAvailable: true }),
    item('browser', 'Headless browser automation.', { service: { name: null, status: 'none' } }),
    item('notes', 'A component installed from a local directory.', { source: { kind: 'local', path: '/home/ci/src/notes' }, latestVersion: null }),
    item('pages', 'Registered Markdown, HTML and file pages.', { localChanges: 3 }),
    item('telegram', 'Telegram channel for direct and group chats.', { service: { name: 'zylos-telegram', status: 'stopped' } }),
  ], unowned: { services: [{ name: 'old-webhook', status: 'stopped' }], directories: [{ name: 'legacy-bot', path: '/home/ci/zylos/components/legacy-bot' }] },
  updates: { checkedAt: iso(now - 3600e3), available: [{ name: 'lark', current: '0.9.4', latest: '0.10.0' }], failed: [] } };
}

function skills() {
  const item = (name, group, summary, fields) => ({ name, group, component: null, summary, description: summary, version: '1.0.0', path: `/home/ci/zylos/.claude/skills/${name}`, ...fields });
  const items = [
    item('comm-bridge', 'core', 'Gateway for all external communication.'),
    item('scheduler', 'core', 'Schedules one-time and recurring tasks.'),
    item('lark', 'component', 'Lark channel.', { component: 'lark' }),
    item('pages', 'component', 'Registered pages.', { component: 'pages' }),
    item('weekly-report', 'custom', 'Drafts the weekly report.'),
    item('scratch', 'invalid', '', { description: '', version: null }),
  ];
  const counts = Object.fromEntries(['core', 'component', 'custom', 'invalid'].map(group => [group, items.filter(row => row.group === group).length]));
  return { items, nextCursor: null, counts };
}

// Project a scenario snapshot onto the independent object resources requested by the UI.
function workbenchSnapshotAnswerData(url, value, now) {
  const p = url.pathname;
  if (p === '/api/groups') return groupList(url, value.rows, value.readAt, value.listKnown);
  if (p === '/api/groups/counts') {
    const active = value.rows.map(detailRow).filter(row => row.side === 'running'), states = Object.fromEntries(['working', 'idle', 'starting', 'stopping', 'unknown'].map(key => [key, 0])), flags = Object.fromEntries(['queued', 'blocked', 'waitingSlot', 'startFailed', 'unreadable', 'noResponse'].map(key => [key, 0]));
    for (const row of active) { states[row.state.kind] = (states[row.state.kind] ?? 0) + 1; for (const flag of Object.keys(row.flags ?? {})) flags[flag] = (flags[flag] ?? 0) + 1; }
    return { readAt: value.readAt, listKnown: value.listKnown, running: { total: active.length, states, flags }, offline: { total: value.rows.length - active.length, waitingSlot: value.instance.pool?.waiting ?? 0, startFailed: value.rows.filter(row => detailRow(row).side === 'offline' && row.flags?.startFailed).length }, pool: value.instance.pool ? { used: value.instance.pool.used ?? null, capacity: value.instance.pool.capacity ?? null } : null };
  }
  if (p === '/api/instance') return workbenchInstanceAnswer(value, now);
  if (/^\/api\/groups\/[^/]+$/.test(p) && !['search', 'activity', 'runtime-overrides', 'naming-prompt'].includes(p.split('/').at(-1))) {
    const row = value.rows.find(row => row.sessionGroup === decodeURIComponent(p.split('/').at(-1)));
    return row ? { ...workbenchAnswer(url, now), readAt: value.readAt, ...detailRow(row), ...detailIncludes(url, row.preview?.text ?? null), effective: row.target } : undefined;
  }
  return workbenchAnswer(url, now);
}


export function workbenchAnswer(url, now) {
  return projectApiTimestamps(url.pathname, workbenchAnswerData(url, now));
}
export function workbenchSnapshotAnswer(url, value, now) {
  return projectApiTimestamps(url.pathname, workbenchSnapshotAnswerData(url, value, now));
}
