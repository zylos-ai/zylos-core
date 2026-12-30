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

function readWorkingEvents(store, filter) {
  const end = store.queryEvents({ ...filter, types: END_TYPES, agentScope: 'main', limit: 1 });
  // A queued message can be timestamped just before the stop of the previous turn.
  const afterStop = end[0] ? { since: new Date(Date.parse(end[0].timestamp) - STOP_HOOK_LAG_MS).toISOString() } : {};
  const actions = store.queryEvents({ ...filter, ...afterStop, types: MAIN_ACTION_TYPES, agentScope: 'main', limit: activityLookbackLimit });
  const input = store.queryEvents({ ...filter, ...afterStop, types: MAIN_INPUT_TYPES, agentScope: 'main', limit: 1 });
  const children = store.queryEvents({ ...filter, types: CHILD_TYPES, agentScope: 'child', limit: activityLookbackLimit });
  // Keep each child's latest tool event so a noisy sibling cannot hide it.
  const childTools = store.queryEvents({ ...filter, types: TOOL_TYPES, agentScope: 'child', latestPerAgent: true, limit: activityLookbackLimit });
  return [...end, ...actions, ...input, ...children, ...childTools];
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

export function readSnapshotEvents(store, { at, requests }) {
  const started = performance.now();
  const counts = {
    requests: requests.length,
    fullReads: { baseline: 0 },
    incrementalHits: 0,
    rows: { working: 0, incremental: 0, pending: 0, nudge: 0, duration: 0, restarts: 0 },
    elapsedMs: 0,
  };
  const until = new Date(at).toISOString();
  const groups = new Map();
  for (const { sessionGroup, runId, includeLegacyOrigin, working, duration } of requests) {
    const filter = { sessionGroup, runId, includeLegacyOrigin, until };
    const evidence = {};
    if (working) {
      const workingFilter = { ...filter, sourceTime: true, order: 'desc' };
      evidence.workingEvents = readWorkingEvents(store, workingFilter);
      counts.fullReads.baseline++;
      counts.rows.working += evidence.workingEvents.length;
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
