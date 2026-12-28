import { dayBoundsUTC } from '../day-bounds.js';
import { loadCoreModule } from '../core-modules.js';

const { runtimesWith } = await loadCoreModule('runtime/descriptors.js');

export function resolveUsageTimezone(tz) {
  try {
    const value = new Intl.DateTimeFormat('en-US', { timeZone: tz || 'UTC' }).resolvedOptions().timeZone;
    return { tz: value, tzFallback: !tz };
  } catch {
    return { tz: 'UTC', tzFallback: true };
  }
}

function invalidRange() {
  return Object.assign(new Error('invalid_range'), { statusCode: 400, code: 'invalid_range' });
}

export function usageBounds({ range = '7d', since, until, tz, now = new Date() } = {}) {
  const timezone = resolveUsageTimezone(tz);
  let bounds;
  if (['24h', '7d', '30d'].includes(range)) {
    bounds = range === '24h'
      ? { since: new Date(Math.floor(now.getTime() / 3600000) * 3600000 - 23 * 3600000).toISOString(), until: now.toISOString() }
      : dayBoundsUTC(timezone.tz, range === '7d' ? 6 : 29, now);
  } else if (range === 'month') {
    const day = Number(new Intl.DateTimeFormat('en-US', { timeZone: timezone.tz, day: 'numeric' }).format(now));
    bounds = dayBoundsUTC(timezone.tz, day - 1, now);
  } else if (range === 'custom') {
    const start = new Date(since), end = new Date(until);
    if (!since || !until || !Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start >= end
      || end - start > 366 * 86400000) throw invalidRange();
    bounds = { since: start.toISOString(), until: end.toISOString() };
  } else throw invalidRange();
  return { range, ...bounds, ...timezone, bucket: range === '24h' ? 'hour' : 'day' };
}

export function usageBucket(timestamp, bucket, tz) {
  if (bucket === 'total') return null;
  const date = new Date(timestamp);
  if (bucket === 'hour') return new Date(Math.floor(date.getTime() / 3600000) * 3600000).toISOString();
  return dayBoundsUTC(tz, 0, date).since;
}

// Keep bucket identities and reader bounds together. Calendar days can span
// 23 or 25 hours; epoch-hour buckets remain fixed-width.
export function usageIntervals({ since, until, bucket = 'day', tz = 'UTC' }) {
  const start = new Date(since).getTime(), end = new Date(until).getTime();
  const intervals = [];
  for (let cursor = start; cursor <= end;) {
    const at = usageBucket(cursor, bucket, tz);
    const next = bucket === 'hour' ? new Date(at).getTime() + 3600000
      : new Date(dayBoundsUTC(tz, -1, new Date(cursor)).since).getTime();
    if (!Number.isFinite(next) || next <= cursor) throw invalidRange();
    intervals.push({ at, since: new Date(cursor).toISOString(),
      until: new Date(Math.min(end, next - 1)).toISOString() });
    cursor = next;
  }
  return intervals;
}

// Balanced CASE keeps each row to logarithmic timestamp comparisons. Calendar
// conversion happens only while the request's small interval list is built.
export function usageBucketSql(intervals, column = 'timestamp') {
  const params = {};
  function branch(first, last) {
    if (first === last) {
      params[`at${first}`] = intervals[first].at;
      return `@at${first}`;
    }
    const middle = Math.floor((first + last + 1) / 2);
    params[`edge${middle}`] = intervals[middle].since;
    return `CASE WHEN ${column} < @edge${middle} THEN ${branch(first, middle - 1)} ELSE ${branch(middle, last)} END`;
  }
  return { sql: intervals.length ? branch(0, intervals.length - 1) : 'NULL', params };
}

// "Other": a runtime zylos starts itself (an upgrade evaluation, doctor's fixer,
// an auth check) runs without a session group or run. Its samples belong to no
// group, so they count in instance-wide totals only. A child an agent starts
// keeps its run (and its group in multi-session mode) and stays in that group.
// Null-safe comparisons only: the negated form must keep every other row.
const OTHER_USAGE_SQL = "(COALESCE(session_group, '') = '' AND json_extract(dimensions, '$.child') IS 1"
  + " AND json_extract(dimensions, '$.run_id') IS NULL)";

// No scope reads the whole instance; `group` reads one group's view, where
// groupless rows other than "Other" stay with Origin; `other` reads only "Other".
function scopeFilter(group, other) {
  if (other) return ` AND ${OTHER_USAGE_SQL}`;
  return group === undefined ? '' : ` AND COALESCE(NULLIF(session_group, ''), 'origin') = @group AND NOT ${OTHER_USAGE_SQL}`;
}

export function costRows(store, { since, until, bucket = 'day', tz = 'UTC', byModel = false, intervals, group, other = false }) {
  const groups = usageBucketSql(bucket === 'total' ? [] : (intervals ?? usageIntervals({ since, until, bucket, tz })));
  const filter = scopeFilter(group, other);
  return store.db.prepare(`
    SELECT runtime, ${groups.sql} AS at,
      ${byModel ? 'model,' : ''} SUM(cost) AS value
    FROM (
      SELECT runtime, timestamp, json_extract(dimensions, '$.model') AS model, metric_value AS cost FROM metric_points
      WHERE metric_name = 'api_request_cost' AND timestamp BETWEEN @since AND @until${filter}
      UNION ALL
      SELECT runtime, timestamp, json_extract(dimensions, '$.model') AS model, json_extract(dimensions, '$.cost') AS cost FROM metric_points
      WHERE metric_name = 'usage_event' AND json_extract(dimensions, '$.cost') IS NOT NULL
        AND timestamp BETWEEN @since AND @until${filter}
    ) GROUP BY runtime, at${byModel ? ', model' : ''} ORDER BY at, runtime${byModel ? ', model' : ''}
  `).all({ since, until, ...groups.params, ...(group === undefined || other ? {} : { group }) });
}

// Other's cost per raw caller (`dimensions.caller`, written by model calls
// zylos makes itself), for the selected period. One row per distinct value and
// SQL type, so a non-string caller is never mistaken for a string one.
export function otherCostByCaller(store, { since, until }) {
  return store.db.prepare(`
    SELECT caller, kind, SUM(cost) AS value
    FROM (
      SELECT json_extract(dimensions, '$.caller') AS caller, json_type(dimensions, '$.caller') AS kind, metric_value AS cost
      FROM metric_points
      WHERE metric_name = 'api_request_cost' AND timestamp BETWEEN @since AND @until AND ${OTHER_USAGE_SQL}
      UNION ALL
      SELECT json_extract(dimensions, '$.caller'), json_type(dimensions, '$.caller'), json_extract(dimensions, '$.cost')
      FROM metric_points
      WHERE metric_name = 'usage_event' AND json_extract(dimensions, '$.cost') IS NOT NULL
        AND timestamp BETWEEN @since AND @until AND ${OTHER_USAGE_SQL}
    ) GROUP BY caller, kind
  `).all({ since, until });
}

// The category of a caller. A component's inference is `infer:<component>`,
// memory dreaming is `dream:<stage>`, conversation naming is `naming`. A caller
// that is missing, not a string or blank is unlabeled; any other caller keeps
// its own name. Keys pair the category with the name, so a component named
// like a built-in category stays its own item.
export function otherCallerItem(caller, kind) {
  const value = kind === 'text' && typeof caller === 'string' ? caller.trim() : '';
  if (!value) return { key: 'unlabeled', category: 'unlabeled' };
  if (value === 'naming') return { key: 'naming', category: 'naming' };
  if (value.startsWith('dream:')) return { key: 'dreaming', category: 'dreaming' };
  if (value === 'infer') return { key: 'infer', category: 'infer' };
  if (value.startsWith('infer:') && value.slice(6).trim()) {
    const name = value.slice(6).trim();
    return { key: 'component:' + name, category: 'component', name };
  }
  return { key: 'caller:' + value, category: 'caller', name: value };
}

// Items in descending cost order; zero-cost items are left out. The total is
// added up from the returned items in their order, so a reader adding the items
// gets exactly the total. Summing per caller first can move the last bit of a
// float, so at an exact half cent the total may format one cent away from a
// single SQL sum over the same rows.
export function summarizeOtherCost(rows) {
  const items = new Map();
  for (const row of rows) {
    const cost = Number(row.value) || 0;
    const item = otherCallerItem(row.caller, row.kind);
    const entry = items.get(item.key) ?? { ...item, cost: 0 };
    entry.cost += cost;
    items.set(item.key, entry);
  }
  const breakdown = [...items.values()].filter(item => item.cost !== 0)
    .sort((a, b) => b.cost - a.cost || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { total: breakdown.reduce((total, item) => total + item.cost, 0), breakdown };
}

// Both stored forms represent request usage. Legacy rows have no group and
// belong to Origin; token counts come from dimensions, never cache percentages.
export function usageTokenRows(store, { since, until, bucket = 'day', tz = 'UTC', intervals, group }) {
  const groups = usageBucketSql(bucket === 'total' ? [] : (intervals ?? usageIntervals({ since, until, bucket, tz })));
  const filter = scopeFilter(group, false);
  return store.db.prepare(`
    SELECT runtime, ${groups.sql} AS at,
      SUM(CASE WHEN metric_name = 'api_request_tokens'
        THEN COALESCE(json_extract(dimensions, '$.total_input'), metric_value, 0)
        ELSE COALESCE(json_extract(dimensions, '$.total_input'), 0) END) AS inputTokens,
      SUM(COALESCE(json_extract(dimensions, '$.output'), 0)) AS outputTokens,
      SUM(COALESCE(json_extract(dimensions, '$.cache_read'), 0)) AS cacheReadTokens
    FROM metric_points
    WHERE metric_name IN ('usage_event', 'api_request_tokens')
      AND timestamp BETWEEN @since AND @until${filter}
    GROUP BY runtime, at ORDER BY at, runtime
  `).all({ since, until, ...groups.params, ...(group === undefined ? {} : { group }) });
}

export function summarizeCosts(rows) {
  const byRuntime = Object.fromEntries(runtimesWith('usage').map(runtime => [runtime, 0]));
  let total = 0;
  for (const row of rows) {
    total += row.value;
    byRuntime[row.runtime] = (byRuntime[row.runtime] || 0) + row.value;
  }
  return { total, byRuntime };
}
