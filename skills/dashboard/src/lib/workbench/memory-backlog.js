import fs from 'node:fs/promises';
import path from 'node:path';
import { parseSessionGroup } from '../../../../comm-bridge/scripts/c4-session-group.js';
import { listFailure, parseListQuery } from '../list-query.js';

const MINUTE_MS = 60 * 1000;
const QUARTER_MS = 15 * MINUTE_MS;
const HOUR_MS = 60 * MINUTE_MS;
const ONE_DAY_MS = 24 * HOUR_MS;
const known = value => Number.isSafeInteger(value) && value >= 0;
const budgetModule = () => import('../../../../zylos-memory/scripts/memory-budget.js');
const timeModule = () => import('../../../../zylos-memory/scripts/shared.js');

function timestampMillis(value) {
  if (typeof value !== 'string' || !value) return NaN;
  // C4 timestamps are UTC even when their SQLite text omits the offset.
  return Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?$/.test(value)
    ? `${value.replace(' ', 'T')}Z` : value);
}

/**
 * When the supervisor starts the Dream that reads a message sent at `millis`: Dream reads up to local midnight, so it
 * is the first instant on the next local date (or later) whose local hour reaches the Dream hour, the supervisor's
 * catch-up test. A clock set back can leave that hour again, so the day is scanned forward, not bisected: in
 * 15-minute steps, then by the minute. `cache` keeps one answer per local date.
 */
export function scheduledDreamAt(millis, timeZone, hour, { calendarInTimeZone, midnightInTimeZone }, cache = new Map()) {
  const { date } = calendarInTimeZone(new Date(millis), timeZone);
  const next = new Date(Date.parse(`${date}T00:00:00Z`) + ONE_DAY_MS).toISOString().slice(0, 10);
  if (cache.has(next)) return cache.get(next);
  const reached = time => {
    const parts = calendarInTimeZone(new Date(time), timeZone);
    return parts.date >= next && parts.hour >= hour;
  };
  const start = Date.parse(midnightInTimeZone(next, timeZone)), end = start + 26 * HOUR_MS;
  let found = end;
  for (let step = start; step < end; step += QUARTER_MS) {
    if (!reached(step)) continue;
    found = Math.max(start, step - QUARTER_MS);
    while (found < step && !reached(found)) found += MINUTE_MS;
    break;
  }
  cache.set(next, found);
  return found;
}

/** Reads every key at once; when the reader fails, each group is unreadable. */
async function readAll(groupBacklog, keys) {
  try { return await groupBacklog.many(keys); } catch { return keys.map(() => null); }
}

/** Groups with messages awaiting Dream or an unreadable count are listed. */
const listed = row => (known(row.count) && row.count > 0) || Boolean(row.reason);

/**
 * A group is late once the Dream that should have read its oldest pending message started more than an hour ago.
 * When the time zone, the Dream hour (0-23) or the time helpers cannot be read, or the Dream time cannot be worked
 * out, it is late after a day instead. With daily dreaming turned off no Dream is scheduled, so no group is late.
 */
export function createMemoryBacklog({ zylosDir, getSnapshot, groupBacklog, dreamSchedule = () => null,
  dreamEnabled = () => true, loadBudgets = budgetModule, loadTime = timeModule, now = Date.now } = {}) {
  async function budgets() {
    try {
      const { BUDGETS, WARN_THRESHOLDS, measureMemoryText } = await loadBudgets();
      const checks = {};
      for (const file of ['identity.md', 'references.md']) {
        try {
          checks[file] = measureMemoryText(file, await fs.readFile(path.join(zylosDir, 'memory', file), 'utf8'));
        } catch { checks[file] = null; }
      }
      return { limits: { ...BUDGETS }, warnings: { ...WARN_THRESHOLDS }, checks };
    } catch { return null; }
  }
  return async function getMemoryBacklog(at = now()) {
    const [snapshot, limits] = await Promise.all([getSnapshot(at), budgets()]);
    const rows = new Map(snapshot.rows
      .map(row => [snapshot.view === 'single' ? row.sessionGroup ?? 'origin' : row.sessionGroup, row])
      .filter(([key]) => key !== null));
    const keys = [...rows.keys()];
    const reads = await readAll(groupBacklog, keys);
    let dreaming = true;
    try { dreaming = dreamEnabled() !== false; } catch {}
    let schedule = null;
    try {
      const { timeZone, hour } = dreamSchedule() ?? {};
      if (timeZone && Number.isInteger(hour) && hour >= 0 && hour <= 23) {
        schedule = { timeZone, hour, time: await loadTime(), cache: new Map() };
      }
    } catch {}
    const lateAfter = millis => {
      try {
        if (schedule) return scheduledDreamAt(millis, schedule.timeZone, schedule.hour, schedule.time, schedule.cache) + HOUR_MS;
      } catch {}
      return millis + ONE_DAY_MS;
    };
    const groups = reads.map((read, index) => {
      const sessionGroup = keys[index], row = rows.get(sessionGroup);
      const backlog = read ?? { count: null, firstAt: null, reason: 'backlog_failed' };
      const firstAt = backlog.firstAt ?? null, firstMillis = timestampMillis(firstAt);
      return {
        sessionGroup, displayName: row.name?.displayName ?? null,
        c4: { componentName: row.c4?.componentName ?? null },
        count: backlog.count ?? null, firstAt,
        aged: dreaming && parseSessionGroup(sessionGroup) !== null && Number.isFinite(firstMillis) && at > lateAfter(firstMillis),
        ...(backlog.reason ? { reason: backlog.reason } : {}),
      };
    }).filter(listed);
    return { groups, budgets: limits };
  };
}

// The one backlog order: long-waiting groups first, then the pending count (unknown after known), the oldest
// pending message (unknown last) and the session-group ID.
function orderKey(row) {
  const first = timestampMillis(row.firstAt);
  return [row.aged ? 0 : 1, known(row.count) ? -row.count : 1, Number.isFinite(first) ? first : null, row.sessionGroup];
}
function compareKeys(a, b) {
  for (let index = 0; index < a.length; index++) {
    const x = a[index], y = b[index];
    if (x === y) continue;
    if (x === null) return 1;
    if (y === null) return -1;
    return x < y ? -1 : 1;
  }
  return 0;
}
const orderPosition = position => Array.isArray(position) && position.length === 4
  && [0, 1].includes(position[0]) && Number.isSafeInteger(position[1])
  && (position[2] === null || Number.isFinite(position[2])) && typeof position[3] === 'string';

function backlogSummary(groups) {
  return {
    groups: groups.length,
    waiting: groups.filter(row => known(row.count) && row.count > 0).length,
    aged: groups.filter(row => row.aged).length,
    unknown: groups.filter(row => row.count == null).length,
  };
}

/** The backlog list's query (`q`, `limit`, `cursor`), checked before any group is read. */
export function parseBacklogQuery(searchParams) {
  const query = parseListQuery('memory-backlog', searchParams, { q: true });
  if (query.after !== null && !orderPosition(query.after)) throw listFailure(400, 'invalid_cursor', 'The cursor is no longer valid; reload the first page');
  return query;
}

/**
 * One page of the backlog under the list API standard. The listed groups are ordered in memory (the group
 * reader's 30-second cache is shared with group details and the memory entries' group badges), then `q` (session-group ID or
 * display name) selects and the cursor pages. Budgets and the summary are page fields.
 */
export function memoryBacklogPage(value, query) {
  const needle = query.q?.toLowerCase() ?? null;
  const ordered = value.groups.map(row => ({ row, key: orderKey(row) })).sort((a, b) => compareKeys(a.key, b.key));
  const matched = needle ? ordered.filter(({ row }) => row.sessionGroup.toLowerCase().includes(needle)
    || (row.displayName ?? '').toLowerCase().includes(needle)) : ordered;
  const start = query.after === null ? 0 : matched.findIndex(({ key }) => compareKeys(key, query.after) > 0);
  const rest = start < 0 ? [] : matched.slice(start);
  const page = rest.slice(0, query.limit);
  return {
    items: page.map(({ row }) => row),
    nextCursor: rest.length > query.limit ? query.nextCursor(page.at(-1).key) : null,
    summary: backlogSummary(value.groups),
    budgets: value.budgets,
  };
}

/**
 * GET /api/memory/backlog: the query is checked before any group is read, and a backlog that cannot be read is
 * the standard 503 `unavailable`.
 */
export async function readBacklogPage(read, searchParams) {
  const query = parseBacklogQuery(searchParams);
  let value;
  try { value = await read(); } catch { throw listFailure(503, 'unavailable', 'The memory backlog cannot be read'); }
  return memoryBacklogPage(value, query);
}

/** Read the pending counts for the groups on a page of memory entries. */
export async function groupBadges(groupBacklog, keys) {
  const reads = await readAll(groupBacklog, keys);
  return reads.map(read => read ? { count: known(read.count) ? read.count : null } : null);
}
