import { launchHash, runIsLive } from './files.js';

/**
 * The real isolation state of one component, from its run records and its saved profile. The profile alone never
 * decides it: "enabled" says what the owner wants, the run records say what is running.
 *
 *   unisolated       no live sandbox, and the profile does not ask for one
 *   sandboxed        a live sandbox started with the current launch boundary
 *   pending_restart  a live sandbox with an older launch boundary, a live sandbox the profile no longer wants,
 *                    or an assigned component that has not started in a sandbox yet
 *   blocked          the newest run failed to start and the profile still asks for a sandbox (lastError says why)
 */
export function isolationState(profile, runs, live = record => runIsLive(record)) {
  const wanted = profile?.enabled === true;
  const latest = runs[0] ?? null;
  const active = runs.find(record => record.state !== 'failed' && live(record)) ?? null;
  const run = active ?? latest;
  const summary = run ? { id: run.id ?? null, state: run.state, startedAt: run.startedAt ?? null, live: Boolean(active) } : null;
  const result = state => ({ state, lastError: null, run: summary });
  if (active) {
    if (!wanted) return result('pending_restart');
    return result(active.profileHash === launchHash(profile) ? 'sandboxed' : 'pending_restart');
  }
  if (!wanted) return result('unisolated');
  if (latest?.state === 'failed') {
    return { state: 'blocked', lastError: typeof latest.lastError === 'string' ? latest.lastError : null, run: summary };
  }
  return result('pending_restart');
}
