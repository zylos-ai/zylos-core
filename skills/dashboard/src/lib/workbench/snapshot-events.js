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
  const nudge = store.queryEvents({ ...filter, types: ['no_response_nudge'], limit: 1 })[0];
  const nudgedAt = nudge ? Date.parse(nudge.timestamp) : NaN;
  const nudgeSince = Number.isFinite(nudgedAt) && !store.queryEvents({
    ...filter, since: nudge.timestamp, order: 'asc', limit: 20, types: RESPONSE_TYPES, agentScope: 'main',
  }).some(event => Date.parse(event.timestamp) > nudgedAt) ? nudgedAt : null;
  return { workingEvents: [...end, ...actions, ...input, ...children, ...childTools], nudgeSince };
}

export function readSnapshotEvents(store, { at, requests }) {
  const until = new Date(at).toISOString();
  const groups = new Map();
  for (const { sessionGroup, runId, includeLegacyOrigin, working, duration } of requests) {
    const filter = { sessionGroup, runId, includeLegacyOrigin, until };
    const evidence = working ? readWorkingEvents(store, { ...filter, sourceTime: true, order: 'desc' }) : {};
    if (duration) evidence.durationEvents = queryAllEvents(store, { ...filter, types: ['user_prompt_submit', 'stop'] });
    groups.set(sessionGroup, evidence);
  }
  // The restart record is counted once, independently of the exit it caused.
  const restarts = store.queryEvents({ types: AUTO_RESTART_TYPES, since: new Date(at - AUTO_RESTART_WINDOW_MS).toISOString(),
    until, sourceTime: true, limit: 1000 }).length;
  return { groups, restarts };
}
