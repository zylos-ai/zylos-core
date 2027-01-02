import { readInstanceConfigurationIssue } from './instance-config-status.js';
import { readOriginFacts, readOriginHealth } from './origin-presence.js';
import { readSessionMode, readZylosConfigStrict, ZYLOS_DIR } from './config.js';
import { listGroupTmuxSessions } from './session-group-paths.js';
import { readSessionState, readRuntimeHealth } from './session-state-reader.js';
import { SUPPORTED_RUNTIMES } from './runtime/index.js';
import fs from 'node:fs';
import { RestartRequestStore } from '../../skills/activity-monitor/scripts/restart-request-store.js';

const readError = error => ({ code: 'READ_FAILED', message: error.message });

export async function collectStatus({ mode = readSessionMode, list = listGroupTmuxSessions,
  session = readSessionState,
  health = readRuntimeHealth, config = readZylosConfigStrict, runtimes = SUPPORTED_RUNTIMES,
  now = Date.now, facts = readOriginFacts, originHealth = readOriginHealth, configIssue = readInstanceConfigurationIssue, resolveRoot = () => fs.realpathSync(ZYLOS_DIR),
  requests = () => new RestartRequestStore().read() } = {}) {
  const configurationIssue = configIssue();
  resolveRoot();
  const readAt = now();
  let supervisorPaused = false;
  try { await requests(); } catch { supervisorPaused = true; }
  let sessionMode;
  try { sessionMode = mode().mode; if (![null, 'single', 'multi'].includes(sessionMode)) sessionMode = 'unreadable'; }
  catch { sessionMode = 'unreadable'; }
  const view = sessionMode === null || sessionMode === 'single' ? 'single' : 'multi';
  // readGroup is the session actually read; the row keeps sessionGroup as reported.
  let originLaunchConfig;
  async function item(sessionGroup, readGroup = sessionGroup) {
    const empty = { sessionGroup, presence: 'unknown', runId: null, sessionId: null, runtime: null,
      status: { valid: false, reason: null, state: null, idleSeconds: null, lastState: null, lastIdleSeconds: null, sampledAt: null }, error: null };
    try {
      const { identity, status } = await session(readGroup, { freshnessMs: 5000 });
      if (sessionGroup === 'origin' || sessionGroup === null) originLaunchConfig = identity.present ? identity.launchConfig : undefined;
      return { ...empty, presence: !identity.present ? 'not_running' : identity.ready ? 'running' : 'starting',
        runId: identity.present ? identity.runId : null, sessionId: identity.present ? identity.sessionId : null,
        runtime: identity.present ? identity.runtime : null,
        status: { valid: status.valid, reason: status.reason, sampledAt: status.sampledAt,
          state: status.valid ? status.value.state : null,
          idleSeconds: status.valid ? status.value.idle_seconds ?? null : null,
          lastState: status.lastValue?.state ?? null, lastIdleSeconds: status.lastValue?.idle_seconds ?? null } };
    } catch (error) { return { ...empty, error: readError(error) }; }
  }
  // Native single runs only Origin and reads it; a pre-migration instance reads its sole session.
  // Both keep sessionGroup null in the single view.
  const origin = view === 'multi' ? await item('origin') : await item(null, sessionMode === 'single' ? 'origin' : null);
  let groups = [], groupListError = null;
  if (view === 'multi') {
    try {
      const names = [...new Set((await list()).map(row => row.sessionGroup).filter(group => group !== 'origin'))].sort();
      groups = await Promise.all(names.map(name => item(name)));
    } catch (error) { groupListError = readError(error); }
  }
  const runtimeHealth = {};
  const defaults = config().config?.default_credentials;
  for (const runtime of runtimes) {
    let record;
    try { record = await health(runtime, defaults?.[runtime]); } catch { record = { unreadable: true }; }
    const source = record.missing ? 'missing' : record.unreadable ? 'unreadable' : 'record';
    runtimeHealth[runtime] = { source, health: source === 'record' ? record.health : source === 'missing' ? 'ok' : null,
      publicHealth: source === 'record' ? record.publicHealth : source === 'missing' ? 'ok' : null,
      cooldownUntil: source === 'record' ? record.cooldownUntil : null,
      updatedAt: source === 'record' ? record.updatedAt : null };
  }
  const originNeed = view === 'multi' || sessionMode === 'single' ? (await facts({ nowSec: Math.floor(readAt / 1000), sessionMode: sessionMode === 'single' ? 'single' : 'multi' })).originNeed : null;
  const target = view === 'multi' || sessionMode === 'single'
    ? await originHealth({ origin, sessionMode, launchConfig: originLaunchConfig }) : null;
  const result = { sessionMode, view, origin, originNeed, groups, groupListError, runtimeHealth, supervisorPaused, readAt,
    ...(configurationIssue ? { configurationIssue } : {}) };
  // Origin may use a different credential from the engine overview.
  Object.defineProperty(result, 'originHealthTarget', { value: target });
  return result;
}
