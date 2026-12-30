import { performance } from 'node:perf_hooks';
import { END_TYPES, TOOL_TYPES, CHILD_TYPES, MAIN_ACTION_TYPES, MAIN_INPUT_TYPES, STOP_HOOK_LAG_MS } from './working.js';

export const activityLookbackLimit = 200;
const AUTO_RESTART_TYPES = ['no_response_restart', 'tool_timeout_restart'];
const AUTO_RESTART_WINDOW_MS = 3600_000;
const RESPONSE_TYPES = ['pre_tool_use', 'tool_call', 'assistant_message'];

export function queryAllEvents(store, filter) {
  const events = [];
  for (let offset = 0; ; offset += 1000) {
    const page = store.queryEvents({ ...filter, limit: 1000, offset, order: 'asc' });
    events.push(...page);
    if (page.length < 1000) return events;
  }
}

const MAX_INCREMENTAL_ROWS = 2000;
const MAX_PENDING_ROWS = 2000;
const WORKING_QUERIES = [
  { types: END_TYPES, agentScope: 'main', limit: 1 },
  { types: MAIN_ACTION_TYPES, agentScope: 'main', limit: activityLookbackLimit, afterStop: true },
  { types: MAIN_INPUT_TYPES, agentScope: 'main', limit: 1, afterStop: true },
  { types: CHILD_TYPES, agentScope: 'child', limit: activityLookbackLimit },
  { types: TOOL_TYPES, agentScope: 'child', limit: activityLookbackLimit, latestPerAgent: true },
];

function sinceStop(stop) {
  // A queued message can be timestamped just before the stop of the previous turn.
  return stop ? new Date(Date.parse(stop.timestamp) - STOP_HOOK_LAG_MS).toISOString() : undefined;
}

function readWorkingEvents(store, filter, parsed) {
  const parts = [];
  const parsedBySequence = parsed && new Map();
  for (const { afterStop, ...query } of WORKING_QUERIES) {
    const since = afterStop ? sinceStop(parsed ? parts[0][0]?.row : parts[0][0]) : undefined;
    const rows = store.queryEvents({ ...filter, ...query, since }, { rawWorking: Boolean(parsed) });
    if (parsed) {
      for (const row of rows) {
        const event = parsedBySequence.get(row.row.event_seq) ?? store.parseWorkingEvent(row);
        parsedBySequence.set(row.row.event_seq, event);
        parsed.set(row, event);
      }
    }
    parts.push(rows);
  }
  return parts;
}

function eventCacheIssue(row) {
  if (!row.fixedTime) return 'nonFixedTime';
  if (row.agentKey === null) return 'nonTextAgent';
  if (!row.safeSequence) return 'unsafeSequence';
  return null;
}

function cacheRows(store, parts, previous = new Map()) {
  const parsed = new Map();
  for (const row of parts.flat()) {
    if (!parsed.has(row)) parsed.set(row, previous.get(row) ?? store.parseWorkingEvent(row));
  }
  return parsed;
}

function fullWorkingRead(store, filter, counts, reason, next, key, sequence, until) {
  const issue = reason ? null : store.workingEventCacheIssue(filter);
  if (reason || issue) {
    const events = readWorkingEvents(store, filter).flat();
    const cause = reason ?? issue;
    counts.fullReads[cause] = (counts.fullReads[cause] ?? 0) + 1;
    counts.rows.working += events.length;
    return events;
  }
  const parsed = new Map();
  const parts = readWorkingEvents(store, filter, parsed);
  const pending = store.readRawWorkingEvents(filter, { afterTime: until, limit: MAX_PENDING_ROWS + 1 });
  counts.rows.pending += pending.length;
  const cause = pending.length > MAX_PENDING_ROWS ? 'pendingLimit' : next.reason;
  counts.fullReads[cause] = (counts.fullReads[cause] ?? 0) + 1;
  counts.rows.working += parsed.size;
  if (pending.length <= MAX_PENDING_ROWS) next.entries.set(key, { parts, parsed, pending, sequence,
    since: store.eventTimeBounds(sinceStop(parts[0][0]?.row), filter.until).since });
  return parts.flat().map(row => parsed.get(row));
}

function mergeWorkingRows(previous, rows, query, since) {
  const eligible = rows.filter(row => row.eventTime !== null && row.eventTime >= since
    && query.types.includes(row.row.event_type) && (row.agentKey === '') === (query.agentScope === 'main'));
  if (!eligible.length) return previous;
  const candidates = previous.concat(eligible);
  candidates.sort((a, b) => b.eventTime - a.eventTime || b.row.event_seq - a.row.event_seq);
  if (query.latestPerAgent) {
    const agents = new Set();
    return candidates.filter(row => {
      if (agents.has(row.agentKey)) return false;
      agents.add(row.agentKey);
      return true;
    }).slice(0, query.limit);
  }
  return candidates.slice(0, query.limit);
}

function readCachedWorkingEvents(store, filter, counts, state, next, watermark, bounds) {
  const key = JSON.stringify([filter.sessionGroup ?? null, filter.runId ?? null, filter.includeLegacyOrigin === true,
    filter.sessionGroup === undefined, filter.runId === undefined]);
  const previous = state.entries.get(key);
  const fullRead = (cause, uncached = false) => fullWorkingRead(store, filter, counts, uncached ? cause : null,
    { ...next, reason: cause }, key, watermark.sequence, bounds.until);
  if (next.invalidated) return fullRead('deletion', true);
  if (next.duplicates) return fullRead('duplicateSequence', true);
  if (!Number.isSafeInteger(watermark.sequence)) return fullRead('unsafeSequence', true);
  if (!previous) return fullRead('cold');
  if (next.at < state.at) return fullRead('clockRollback');

  const added = store.readRawWorkingEvents(filter, { afterSequence: previous.sequence, limit: MAX_INCREMENTAL_ROWS + 1 });
  counts.rows.incremental += added.length;
  if (added.length > MAX_INCREMENTAL_ROWS) return fullRead('incrementalLimit');

  const pending = [];
  const visible = [];
  for (const row of [...previous.pending, ...added]) {
    const issue = eventCacheIssue(row);
    if (issue) return fullRead(issue, true);
    (row.eventTime > bounds.until ? pending : visible).push(row);
  }
  if (pending.length > MAX_PENDING_ROWS) return fullRead('pendingLimit');

  const end = mergeWorkingRows(previous.parts[0], visible, WORKING_QUERIES[0], bounds.since);
  if (end[0] !== previous.parts[0][0]) return fullRead('stopChanged');
  const afterStop = previous.since;
  const parts = [end];
  for (let i = 1; i < WORKING_QUERIES.length; i++) {
    const query = WORKING_QUERIES[i];
    parts.push(mergeWorkingRows(previous.parts[i], visible, query, query.afterStop ? afterStop : bounds.since));
  }
  const parsed = cacheRows(store, parts, previous.parsed);
  next.entries.set(key, { parts, parsed, pending, sequence: watermark.sequence, since: afterStop });
  counts.incrementalHits++;
  return parts.flat().map(row => parsed.get(row));
}

export function createSnapshotEventReader(store) {
  let state = { entries: new Map() };
  const read = store.db.transaction(options => {
    const watermark = store.readEventWatermark();
    const invalidated = state.revision !== undefined && state.revision !== watermark.revision;
    // Deletion can only remove duplicates, and inserts allocate sequences above MAX(event_seq).
    const checkDuplicates = state.revision === undefined || (state.duplicates && invalidated);
    const next = {
      at: options.at, entries: new Map(), invalidated, revision: watermark.revision,
      duplicates: checkDuplicates ? store.hasDuplicateEventSequences() : state.duplicates,
    };
    return { snapshot: readSnapshotEvents(store, options, { state, next, watermark }), next };
  });
  return options => {
    const started = performance.now();
    const { snapshot, next } = read(options);
    snapshot.counts.elapsedMs = performance.now() - started;
    // Publish only after every group and the unchanged queries succeeded.
    state = next;
    return snapshot;
  };
}

function readNudge(store, filter, counts) {
  const nudge = store.queryEvents({ ...filter, types: ['no_response_nudge'], limit: 1 })[0];
  const nudgedAt = nudge ? Date.parse(nudge.timestamp) : NaN;
  if (!Number.isFinite(nudgedAt)) {
    counts.rows.nudge += Number(Boolean(nudge));
    return null;
  }
  const responses = store.queryEvents({
    ...filter, since: nudge.timestamp, order: 'asc', limit: 20, types: RESPONSE_TYPES, agentScope: 'main',
  });
  counts.rows.nudge += 1 + responses.length;
  return responses.some(event => Date.parse(event.timestamp) > nudgedAt) ? null : nudgedAt;
}

export function readSnapshotEvents(store, { at, requests }, cache) {
  const started = performance.now();
  const counts = {
    requests: requests.length,
    fullReads: cache ? {} : { baseline: 0 },
    incrementalHits: 0,
    rows: { working: 0, incremental: 0, pending: 0, nudge: 0, duration: 0, restarts: 0 },
    elapsedMs: 0,
  };
  const until = new Date(at).toISOString();
  const bounds = cache && store.eventTimeBounds(undefined, until);
  const groups = new Map();
  for (const { sessionGroup, runId, includeLegacyOrigin, working, duration } of requests) {
    const filter = { sessionGroup, runId, includeLegacyOrigin, until };
    const evidence = {};
    if (working) {
      const workingFilter = { ...filter, sourceTime: true, order: 'desc' };
      if (cache) {
        evidence.workingEvents = readCachedWorkingEvents(store, workingFilter, counts,
          cache.state, cache.next, cache.watermark, bounds);
      } else {
        evidence.workingEvents = readWorkingEvents(store, workingFilter).flat();
        counts.fullReads.baseline++;
        counts.rows.working += evidence.workingEvents.length;
      }
      evidence.nudgeSince = readNudge(store, workingFilter, counts);
    }
    if (duration) {
      evidence.durationEvents = queryAllEvents(store, { ...filter, types: ['user_prompt_submit', 'stop'] });
      counts.rows.duration += evidence.durationEvents.length;
    }
    groups.set(sessionGroup, evidence);
  }
  // The restart record is counted once, independently of the exit it caused.
  const restarts = store.queryEvents({ types: AUTO_RESTART_TYPES, since: new Date(at - AUTO_RESTART_WINDOW_MS).toISOString(),
    until, sourceTime: true, limit: 1000 }).length;
  counts.rows.restarts = restarts;
  counts.elapsedMs = performance.now() - started;
  return { groups, restarts, counts };
}
