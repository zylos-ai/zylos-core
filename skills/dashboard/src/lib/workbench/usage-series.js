// This module awaits the Dashboard runtime factory at module scope.
// The corresponding runtime implementations must not statically import it.

import { loadCoreModule } from '../core-modules.js';
import { getDashboardRuntime } from '../runtime/index.js';
import { SUMMARY_TOOL, SUMMARY_TYPES } from '../runtime-event-summary.js';
import { UNSUPPORTED } from '../runtime/contract.js';
import { costRows, otherCostByCaller, summarizeCosts, summarizeOtherCost, usageIntervals, usageBounds, usageTokenRows } from './cost-query.js';

const { runtimesWith } = await loadCoreModule('runtime/descriptors.js');
const usageRuntimes = await Promise.all(runtimesWith('usage').map(id => getDashboardRuntime(id)));

export { usageBounds } from './cost-query.js';

const HOUR_MS = 3600000;

function readEventCounts(db, intervals) {
  const completeHours = [];
  const edges = [];
  for (const { at, since, until } of intervals) {
    const start = Date.parse(since), end = Date.parse(until) + 1;
    const firstHour = Math.ceil(start / HOUR_MS) * HOUR_MS;
    const endHour = Math.floor(end / HOUR_MS) * HOUR_MS;
    if (firstHour >= endHour) {
      edges.push([at, since, until]);
      continue;
    }
    const first = new Date(firstHour).toISOString(), after = new Date(endHour).toISOString();
    completeHours.push([at, first, after]);
    if (start < firstHour) edges.push([at, since, new Date(firstHour - 1).toISOString()]);
    if (endHour < end) edges.push([at, after, until]);
  }

  // Each range is visited once. The edge lookup uses the timestamp index, so
  // SQLite only parses tool metadata for events in partial UTC hours.
  const hoursSql = completeHours.map(() => '(?, ?, ?)').join(', ');
  const edgesSql = edges.map(() => '(?, ?, ?)').join(', ');
  const rows = db.prepare(`
    WITH hours(at, since, until) AS (${hoursSql ? `VALUES ${hoursSql}` : 'SELECT NULL, NULL, NULL WHERE 0'}),
    edges(at, since, until) AS (${edgesSql ? `VALUES ${edgesSql}` : 'SELECT NULL, NULL, NULL WHERE 0'}),
    counts(at, event_type, name, count) AS (
      SELECT hours.at, event_type, tool_name, count
      FROM hours CROSS JOIN runtime_event_hourly AS hourly
        ON hourly.hour >= hours.since AND hourly.hour < hours.until
      UNION ALL
      SELECT edges.at, event_type, ${SUMMARY_TOOL}, 1
      FROM edges CROSS JOIN runtime_events AS raw INDEXED BY idx_events_timestamp
        ON raw.timestamp BETWEEN edges.since AND edges.until
      WHERE event_type IN ${SUMMARY_TYPES}
    )
    SELECT CASE WHEN event_type = 'rotate_done' THEN at END AS bucket, name, SUM(count) AS count
    FROM counts GROUP BY event_type, bucket, name
    ORDER BY event_type, bucket, count DESC, name ASC
  `).all(...completeHours.flat(), ...edges.flat());

  const rotations = [];
  const tools = [];
  let toolTotal = 0;
  for (const { bucket, name, count } of rows) {
    if (bucket !== null) {
      rotations.push({ at: bucket, value: count });
    } else {
      toolTotal += count;
      if (tools.length < 10) tools.push({ name, count });
    }
  }
  return { rotations, tools, toolTotal };
}

export function readUsageSeries(store, options = {}) {
  const now = options.now ?? new Date();
  const bounds = usageBounds({ ...options, now });
  const { since, until } = bounds;
  const intervals = usageIntervals(bounds);
  const costs = costRows(store, { ...bounds, intervals });
  const tokenRows = usageTokenRows(store, { ...bounds, intervals });
  const tokens = tokenRows.map(row => ({ runtime: row.runtime, at: row.at, value: row.inputTokens + row.outputTokens }));
  const cacheBuckets = new Map(intervals.map(({ at }) => [at, { at, inputTokens: 0, cacheReadTokens: 0 }]));
  for (const row of tokenRows) {
    const value = cacheBuckets.get(row.at);
    value.inputTokens += row.inputTokens;
    value.cacheReadTokens += row.cacheReadTokens;
  }
  const cache = [...cacheBuckets.values()].map(row => ({ ...row,
    value: row.inputTokens > 0 ? row.cacheReadTokens / row.inputTokens : null }));
  const inputTokens = tokenRows.reduce((total, row) => total + row.inputTokens, 0);
  const cacheReadTokens = tokenRows.reduce((total, row) => total + row.cacheReadTokens, 0);
  // Runtime events are retained for seven rolling days. A wider selection
  // cannot prove zero rotations/tools, so report the whole item as unknown.
  const runtimeEventsUnknown = new Date(since).getTime() < now.getTime() - 7 * 86400000;
  const { rotations, tools, toolTotal } = runtimeEventsUnknown
    ? { rotations: null, tools: null, toolTotal: null }
    : readEventCounts(store.db, intervals);
  const costTotals = summarizeCosts(costs);
  // Part of the instance total that no group owns (see costRows), split by caller.
  const { total: otherCost, breakdown: otherBreakdown } = summarizeOtherCost(otherCostByCaller(store, bounds));
  const toolWeights = {};
  for (const { collector } of usageRuntimes) {
    if (collector.projectWeights === UNSUPPORTED) continue;
    for (const [project, count] of Object.entries(collector.projectWeights(store, { since, until }))) {
      toolWeights[project] = (toolWeights[project] || 0) + count;
    }
  }
  const series = { ...bounds, buckets: intervals.map(({ at }) => at), scope: 'all_groups',
    cache,
    totals: { inputTokens, cacheReadTokens, cacheHitRate: inputTokens > 0 ? cacheReadTokens / inputTokens : null, tokens: tokens.reduce((total, row) => total + row.value, 0), cost: costTotals.total,
      costByRuntime: costTotals.byRuntime, otherCost, otherBreakdown,
      rotations: rotations === null ? null : rotations.reduce((total, row) => total + row.value, 0), tools: toolTotal },
    costByRuntime: costs, tokensByRuntime: tokens,
    rotations, tools,
    runtimeEventsUnknown, projects: store.getProjectDistribution({ since, until, toolWeights }) };
  return { series, intervals };
}
