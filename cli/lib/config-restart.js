import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { findRuntime, SUPPORTED_RUNTIMES } from './runtime/index.js';
import { readSessionMode } from './config.js';
import { readyWindowForRuntime } from '../../skills/comm-bridge/scripts/router/ready-window.js';
import { submit } from './am-sock-client.js';
import { listGroupTmuxSessions } from './session-group-paths.js';

const readLiveIdentity = async sessionGroup => (await import('./session-state-reader.js')).readLiveIdentity(sessionGroup);

const loadStore = () => import('../../skills/comm-bridge/scripts/c4-db.js');
const listRuns = async () => (await loadStore()).listSessionRuns();
const retryable = ['starting', 'not_ready', 'manual_restart_pending', 'fence_conflict', 'stale_target'];

async function configurationOverrides(groups, modelRuntime) {
  const store = await loadStore();
  if (!modelRuntime) return store.listGroupRuntimeOverrides();
  return store.listOverridesForGroups(groups).model.filter(row => row.runtime === modelRuntime);
}

export async function requestConfigRestart({ sessionGroup, runId, deadlineAt = Infinity }, send = submit) {
  if (!runId) return { status: 'not_restarted', reason: 'identity_unavailable' };
  try {
    const result = await send({ version: 1, type: 'manual_restart', requestId: randomUUID(),
      sessionGroup, expectedRunId: runId }, { deadlineAt: Math.min(Date.now() + 10000, deadlineAt) });
    if (result.kind === 'accepted' && ['accepted', 'already_accepted'].includes(result.reply.result)) {
      return { status: 'accepted' };
    }
    const reason = result.reply?.reason ?? result.reply?.code ?? result.reply?.result ?? result.kind;
    return { status: result.sent && !result.reply ? 'unknown' : 'not_restarted', reason };
  } catch (error) {
    return { status: 'unknown', reason: error.code ?? error.message };
  }
}

export async function observeRuntimeGroups(baseline, sessionMode, { list = listGroupTmuxSessions,
  modelRuntime = null, upgrade = false, overrides = configurationOverrides,
  identity = readLiveIdentity, afterSave = false, runs = listRuns } = {}) {
  const result = { groups: [], groupsComplete: true, observationErrors: [] };
  const names = new Set(['origin']);
  const failures = (source, sessionGroup, error) => {
    result.groupsComplete = false;
    result.observationErrors.push({ source, sessionGroup, code: 'READ_FAILED', message: error.message });
  };
  try { if (sessionMode !== 'single') for (const row of await list()) names.add(row.sessionGroup); } catch (error) { failures('tmux', null, error); }
  const launching = new Map();
  if (afterSave) {
    try {
      for (const row of await runs()) {
        if (row.phase !== 'launching' || (sessionMode === 'single' && row.sessionGroup !== 'origin')) continue;
        if (modelRuntime ? row.runtime !== modelRuntime || row.mode !== 'default' : row.runtime === baseline) continue;
        launching.set(row.sessionGroup, row);
        names.add(row.sessionGroup);
      }
    } catch (error) { failures('runs', null, error); }
  }
  let configured;
  if (!upgrade) {
    try {
      configured = new Set((await overrides([...names], modelRuntime)).map(row => row.sessionGroup));
      for (const group of configured) names.add(group);
    } catch (error) { failures('overrides', null, error); }
  }
  for (const sessionGroup of [...names].sort()) {
    let live = null, error = null;
    try { if (sessionMode !== 'single' || sessionGroup === 'origin') live = await identity(sessionGroup); }
    catch (cause) { error = { code: 'READ_FAILED', message: cause.message }; failures('session', sessionGroup, cause); }
    const record = launching.get(sessionGroup);
    if (record && !live?.present && !error) live = { ...record, present: true, ready: false, launchConfig: record };
    const liveRuntime = live?.present ? live.runtime : null;
    if (upgrade) {
      // A CLI upgrade affects the running binary regardless of saved runtime or model overrides.
      if (!live?.present || !live.ready) continue;
      if (!liveRuntime || liveRuntime === 'unknown') {
        failures('session', sessionGroup, new Error('Cannot identify the running runtime'));
      } else if (liveRuntime === baseline) {
        result.groups.push({ sessionGroup, liveRuntime, status: 'restart_needed', error,
          ...(typeof live.runId === 'string' && live.runId && { runId: live.runId }) });
      }
      continue;
    }
    const inherits = modelRuntime && live?.launchConfig?.mode === 'override' ? false
      : configured ? !configured.has(sessionGroup) : null;
    const otherRuntime = modelRuntime && liveRuntime && liveRuntime !== 'unknown' && liveRuntime !== modelRuntime;
    let status;
    if (inherits === false) status = 'override_kept';
    else if (otherRuntime || (afterSave && !modelRuntime && liveRuntime === baseline)) status = 'effective';
    else if (live?.present && live.ready === false) status = 'starting';
    else if (inherits === null || error || liveRuntime === 'unknown' || (live?.present && !live.launchConfig)) status = 'unknown';
    else if (!live?.present) status = 'not_running';
    else status = !modelRuntime && liveRuntime === baseline ? 'effective' : 'restart_needed';
    result.groups.push({ sessionGroup, inherits, liveRuntime, status, error,
      ...((!modelRuntime || ['starting', 'restart_needed'].includes(status)) && live?.present && typeof live.runId === 'string' && live.runId && { runId: live.runId }) });
  }
  return result;
}

export async function restartObservedGroups(observed, { restart = requestConfigRestart, modeChanged = false, skipStartingRuntime } = {}) {
  await Promise.all(observed.groups.map(async group => {
    const { sessionGroup, runId, inherits, status } = group;
    if (['override_kept', 'effective', 'not_running'].includes(status) ||
      (status === 'starting' && group.liveRuntime === skipStartingRuntime)) return;
    const reason = modeChanged ? 'mode_changed' : inherits === null ? 'override_state_unknown'
      : status === 'starting' ? 'not_ready' : !runId ? 'identity_unavailable' : null;
    group.restart = reason ? { status: 'not_restarted', reason } : await restart({ sessionGroup, runId });
  }));
}

export async function waitForConfigRestart(group, sessionMode, { modelRuntime, restart = requestConfigRestart,
  identity = readLiveIdentity, runs = listRuns, now = Date.now, pause = sleep,
  desired = async sessionGroup => (await loadStore()).resolveSessionLaunchConfig({ sessionGroup, sessionMode }),
  overrides = configurationOverrides, mode = readSessionMode } = {}) {
  const { sessionGroup } = group;
  const { runId, deadlineAt } = group.restart;
  let { reason } = group.restart;
  let obsoleteRun = reason === 'stale_target' ? runId : null;
  if (['not_ready', 'manual_restart_pending', 'fence_conflict'].includes(reason)) {
    await pause(Math.max(0, Math.min(1000, deadlineAt - now())));
  }
  while (now() < deadlineAt) {
    if (mode().mode !== sessionMode) return { status: 'not_restarted', reason: 'mode_changed' };
    const live = await identity(sessionGroup);
    if (!live.present && !(await runs()).some(row => row.sessionGroup === sessionGroup)) {
      return { status: 'not_running', reason: 'run_ended' };
    }
    if (live.present && live.ready && live.runId !== obsoleteRun) {
      if (!live.runId || !SUPPORTED_RUNTIMES.includes(live.runtime)) {
        return { status: 'not_restarted', reason: 'identity_unavailable' };
      }
      const needed = modelRuntime && live.runId === runId
        ? live.runtime === modelRuntime && live.launchConfig?.mode === 'default' &&
          !(await overrides([sessionGroup], modelRuntime)).some(row => row.sessionGroup === sessionGroup)
        : live.runtime !== (await desired(sessionGroup)).runtime;
      if (!needed) return { status: 'effective' };
      if (now() >= deadlineAt) break;
      const result = await restart({ sessionGroup, runId: live.runId, deadlineAt });
      if (result.status !== 'not_restarted') return result;
      reason = result.reason;
      if (['stale_target', 'already_stopped'].includes(reason)) obsoleteRun = live.runId;
      else if (!retryable.includes(reason)) return result;
    }
    await pause(Math.max(0, Math.min(1000, deadlineAt - now())));
  }
  return { status: 'not_restarted', reason };
}

export async function restartAfterConfigSave(observed, sessionMode, { observedAt, noWait, modeChanged,
  window = runtime => readyWindowForRuntime(runtime, { findRuntime }), now = Date.now, restart = requestConfigRestart, ...options }) {
  const windows = new Map();
  await Promise.all(observed.groups.map(async group => {
    const { sessionGroup, status, runId, liveRuntime: runtime } = group;
    if (['override_kept', 'effective', 'not_running'].includes(status)) return;
    const blocked = modeChanged ? 'mode_changed' : group.inherits === null ? 'override_state_unknown'
      : !runId ? 'identity_unavailable' : null;
    if (blocked) { group.restart = { status: 'not_restarted', reason: blocked }; return; }
    const budgets = SUPPORTED_RUNTIMES.includes(runtime) ? [runtime] : SUPPORTED_RUNTIMES;
    const deadlineAt = observedAt + 45000 + Math.max(...await Promise.all(budgets.map(id => {
      if (!windows.has(id)) windows.set(id, window(id));
      return windows.get(id);
    })));
    group.restart = status === 'starting' || now() >= deadlineAt
      ? { status: 'not_restarted', reason: status === 'starting' ? 'starting' : 'deadline_exceeded' }
      : await restart({ sessionGroup, runId, deadlineAt });
    if (group.restart.status !== 'not_restarted') return;
    const reason = group.restart.reason === 'already_stopped' ? 'stale_target' : group.restart.reason;
    if (!retryable.includes(reason)) return;
    group.restart = { status: 'waiting', runId, runtime, reason, deadlineAt };
    if (!noWait) group.restart = await waitForConfigRestart(group, sessionMode, { ...options, restart, now })
      .catch(error => ({ status: 'not_restarted', reason: error.code ?? 'observation_failed' }));
  }));
  if (noWait) observed.waiting = observed.groups.filter(group => group.restart?.status === 'waiting').length;
}

export function configRestartMessage({ status, reason }) {
  if (status === 'accepted') return 'Restart request accepted. Configuration saved.';
  if (status === 'effective') return 'Already using the new configuration. Configuration saved.';
  if (status === 'not_running') return 'This run ended. The next start will use the new configuration. Configuration saved.';
  if (status === 'unknown') return 'Restart result unknown (the request may have been accepted). Configuration saved.';
  if (status === 'waiting') return 'Restart check pending. Configuration saved.';
  if (reason === 'starting') return 'Still starting at the deadline. No restart requested. Configuration saved.';
  if (['manual_restart_pending', 'fence_conflict'].includes(reason)) {
    return `A restart request or operation is occupying the session. Restart request rejected (${reason}). Configuration saved.`;
  }
  return `Restart request rejected (${reason}). Configuration saved.`;
}
