import { loadCoreModule } from './core-modules.js';
const { ZYLOS_DIR } = await loadCoreModule('config.js');
const { tmuxNameForGroup, groupFromTmuxName } = await loadCoreModule('session-group-paths.js');
import { createLane } from './lane.js';
import { createActivationManager } from './activation.js';
import { createContinuationRestarts } from './continuation.js';
import { createCapacityWaits } from './capacity-wait.js';
import { createDeliveryBackoff } from './delivery-backoff.js';
import { initializeRouter } from './startup.js';
import { tmuxClientArgs, isTmuxDirectoryError } from '../tmux-client-args.js';
import { CONTROL_CLEANUP_INTERVAL_MS, CONTROL_RETENTION_DAYS, READY_TIMEOUT_MS } from '../c4-config.js';

/** Shared router entry for the production dispatcher and isolated tests.
 * All DB calls use the shared store. Terminal I/O lives in the supplied delivery
 * functions, which settle their claimed row only after all callbacks finish.
 * The shared READY default can be overridden by isolated tests. */
export function createRouter(dependencies, configuration = {}) {
  const required = ['readSessionMode','readLiveIdentities','readLiveIdentity','readCurrentSession','listGroupTmuxSessions','readRuntimeHealth',
    'submit','deliverControl','deliverConversation','findLegacySessions','advanceLegacy'];
  for (const name of required) if (typeof dependencies[name] !== 'function') throw new TypeError(`Router dependency ${name} is required`);
  if (!dependencies.session || typeof dependencies.session !== 'object') throw new TypeError('Router dependency session is required');
  if (!dependencies.db) throw new TypeError('Router database is required');
  const options = { cleanupIntervalMs: CONTROL_CLEANUP_INTERVAL_MS, retentionDays: CONTROL_RETENTION_DAYS,
    readyTimeoutMs: READY_TIMEOUT_MS, diagnosticsIntervalMs: 60000, mismatchIntervalMs: 60000, pollIntervalMs: 1000,
    launchConcurrency: Number.MAX_SAFE_INTEGER, ...configuration };
  if (typeof options.poolSize !== 'function') throw new TypeError('poolSize must be a function');
  for (const name of ['readyTimeoutMs','diagnosticsIntervalMs','launchConcurrency']) {
    if (!Number.isSafeInteger(options[name]) || options[name] <= 0) throw new TypeError(`${name} must be a positive integer`);
  }
  const deps = dependencies;
  const now = deps.now ?? Date.now;
  const state = { mode: null, keyPresent: false, inert: false, ready: false, stopped: false, round: 0, sceneObservable: false,
    slots: new Map(), live: new Map(), continuations: new Map(), activations: new Map(), lanes: new Map(), listed: new Set(), legacy: [],
    resident: { failures: 0, absentSince: null, readySince: null, fenced: false } };
  const tasks = new Set();
  const opportunities = new Set();
  const launchPositions = new Set();
  const attemptedRound = new Map();
  const wakeGroups = new Set();
  let wakeBatch;
  let sceneTask = null, legacyTask = null, maintenanceTask = null, timer = null, initialization = null;
  let lastCleanup = -Infinity, lastDiagnostics = -Infinity, lastMismatch = -Infinity;
  let directoryFailed = false;
  function directoryAvailable() {
    if (directoryFailed) return false;
    try { tmuxClientArgs(); return true; }
    catch (error) {
      if (!isTmuxDirectoryError(error)) throw error;
      directoryFailed = true;
      state.sceneObservable = false;
      for (const current of state.lanes.values()) current.stop();
      diagnostic('tmux_directory_unavailable', { reason: error.code });
      return false;
    }
  }
  const diagnostic = (event, fields = {}) => {
    try { Promise.resolve(deps.diagnostic?.(event, fields)).catch(error => deps.log?.(`Router diagnostic: ${error.message}`)); }
    catch (error) { deps.log?.(`Router diagnostic: ${error.message}`); }
  };
  function track(promise) { tasks.add(promise); promise.finally(() => tasks.delete(promise)).catch(() => {}); return promise; }
  const inFlightControls = new Set();
  const context = { deps, options, state, diagnostic, now, inFlightControls, tmuxName: group => tmuxNameForGroup(group ?? 'origin') };
  context.capacityWaits = createCapacityWaits({ ...context, track });
  context.deliveryBackoff = createDeliveryBackoff({ ...context, credentialRoot: ZYLOS_DIR });
  context.continuationRestarts = createContinuationRestarts({ now, deps, diagnostic });
  context.refreshSlots = () => { state.slots = new Map(deps.db.listSlotOccupancy().map(row => [row.sessionGroup, row])); };
  context.availableCapacity = () => {
    if (!state.sceneObservable || [...state.listed].some(group => !state.live.has(group))) return 0;
    return options.poolSize() - state.slots.size;
  };
  function reserveLaunch(group) {
    launchPositions.add(group);
    opportunities.add(group);
    attemptedRound.set(group, state.round);
    return true;
  }
  // Pending rows remain available to the scheduler while all launch positions
  // are held. Reserve before asynchronous preflight to serialize admission.
  context.acquireOpportunity = (group, candidate) => {
    if (attemptedRound.get(group) === state.round) return false;
    const owned = state.slots.get(group);
    const available = context.availableCapacity();
    if (!owned && available <= 0) {
      if (candidate.continuation) context.capacityWaits.wait(group);
      return false;
    }
    const launchAvailable = options.launchConcurrency - launchPositions.size;
    if (launchAvailable <= 0) return false;
    if (owned) {
      if (!state.sceneObservable || owned.state !== 'held') return false;
      return reserveLaunch(group);
    }
    const slots = available - [...opportunities].filter(key => !state.slots.has(key)).length;
    if (slots <= 0) {
      if (candidate.continuation) context.capacityWaits.wait(group);
      return false;
    }
    const inbound = deps.db.listPendingSessionGroups();
    const inboundGroups = new Set(inbound.map(row => row.sessionGroup));
    const candidates = [
      ...inbound.map(row => ({ ...row, candidateId: row.headId, continuation: false })),
      ...deps.db.listPendingContinuations().filter(row => !inboundGroups.has(row.sessionGroup))
        .sort((a, b) => a.endedAt - b.endedAt || (a.sessionGroup < b.sessionGroup ? -1 : a.sessionGroup > b.sessionGroup ? 1 : 0))
        .map(row => ({ ...row, candidateId: row.sessionGroup, continuation: true })),
    ];
    const eligible = candidates.filter(row => row.sessionGroup !== 'origin' && !state.slots.has(row.sessionGroup) &&
      !state.live.get(row.sessionGroup)?.present && !state.activations.has(row.sessionGroup) && !opportunities.has(row.sessionGroup) &&
      (row.continuation || context.deliveryBackoff.mayAttempt(row.sessionGroup)) &&
      attemptedRound.get(row.sessionGroup) !== state.round);
    const selected = eligible.slice(0, Math.min(slots, launchAvailable)).some(row =>
      row.sessionGroup === group && row.candidateId === candidate.id && row.continuation === Boolean(candidate.continuation));
    if (!selected) return false;
    return reserveLaunch(group);
  };
  function kickCandidates() {
    // Run the next candidate without awaiting or replaying the completed lane.
    queueMicrotask(() => {
      if (state.stopped || !state.ready || state.mode !== 'multi') return;
      try {
        for (const row of [...deps.db.listPendingSessionGroups(), ...deps.db.listPendingContinuations()]) {
          if (attemptedRound.get(row.sessionGroup) === state.round) continue;
          const current = state.lanes.get(row.sessionGroup);
          if (current && !current.working) track(current.kick());
        }
      } catch (error) { diagnostic('scheduler_error', { reason: error.code ?? error.message }); }
    });
  }
  context.releaseOpportunity = group => {
    opportunities.delete(group);
    kickCandidates();
  };
  context.releaseLaunch = group => {
    if (launchPositions.delete(group)) kickCandidates();
  };
  context.deferOpportunity = group => { attemptedRound.set(group, state.round); context.releaseOpportunity(group); };
  context.clearContinuation = (group, live) => {
    if (!live?.present || !live.ready || !live.runId) return;
    try {
      const pending = deps.db.listRunEndings([group]).some(row => row.continuationPending);
      if (pending && deps.db.clearContinuation(group, { runId: live.runId }).cleared) {
        diagnostic('continuation_cleared', { session_group: group, runId: live.runId });
      }
    } catch (error) {
      diagnostic('continuation_clear_failed', { session_group: group, runId: live.runId, reason: error.code ?? error.message });
    }
  };
  function acceptObservation(group, live) {
    state.live.set(group, live);
    context.continuationRestarts.observe(group, live);
    context.clearContinuation(group, live);
    if (group === 'origin') {
      if (live.present) state.resident.absentSince = null;
      else state.resident.absentSince ??= now();
      if (live.ready) {
        state.resident.readySince ??= now();
        if (now() - state.resident.readySince >= 60000) state.resident.failures = 0;
      } else state.resident.readySince = null;
    }
  }
  context.refreshScene = async (requested = [], { startup = false } = {}) => {
    try {
      const sessions = state.mode === 'single' ? [] : await deps.listGroupTmuxSessions();
      const groups = state.mode === 'single' ? new Set(['origin']) :
        new Set(sessions.filter(row => groupFromTmuxName(row.tmuxName) === row.sessionGroup).map(row => row.sessionGroup));
      state.listed = groups;
      const wanted = new Set([...groups, ...state.live.keys(), ...requested, 'origin']);
      const observation = Promise.resolve().then(() => deps.readLiveIdentities([...wanted])).then(identities => {
        for (const group of wanted) {
          if (!identities.get(group)) throw new Error('Batch identity observation is incomplete');
        }
        for (const group of wanted) acceptObservation(group, identities.get(group));
        state.sceneObservable = true;
      }).catch(error => {
        state.sceneObservable = false; state.live.clear();
        diagnostic('scene_unobservable', { reason: error.code ?? error.message });
      });
      if (startup) track(observation);
      else await observation;
    } catch (error) {
      state.sceneObservable = false;
      // A failed listing retains known identities for guarded delivery, while
      // unobservable capacity prevents admitting an unseen session.
      diagnostic('scene_unobservable', { reason: error.code ?? error.message });
    }
  };
  context.handleUnowned = async (group, live) => {
    if (!live.runId || now() - live.createdAt * 1000 >= options.readyTimeoutMs) {
      try {
        const last = await deps.readLiveIdentity(group);
        state.live.set(group, last);
        if (!last.present || last.ready || last.runId !== live.runId) return;
        if (last.runtime === 'unknown') {
          diagnostic('stop_unconfirmed', { session_group: group, reason: 'runtime_unknown' });
          deps.alert?.('stop_unconfirmed', { sessionGroup: group, reason: 'runtime_unknown' }); return;
        }
        await deps.session.stop({ tmuxName: last.tmuxName, expectedRunId: last.runId });
        state.live.delete(group);
        diagnostic(last.runId ? 'unowned_start_stopped' : 'tmux_runid_missing', { session_group: group, runId: last.runId });
        if (!last.runId) deps.alert?.('tmux_runid_missing', { sessionGroup: group });
      } catch (error) {
        diagnostic('stop_unconfirmed', { session_group: group, reason: error.code ?? error.message });
        deps.alert?.('stop_unconfirmed', { sessionGroup: group });
      }
    }
  };
  context.activation = createActivationManager(context);
  function lane(group) {
    if (!state.lanes.has(group)) state.lanes.set(group, createLane(context, group));
    return state.lanes.get(group);
  }
  const kickReady = group => {
    const live = state.live.get(group);
    if (!live?.present || !live.ready || !live.runId) return;
    const current = lane(group);
    if (!current.working) track(current.kick());
  };
  // A wake can be the first sign that a launching or unobserved session became
  // READY (its ready file is published after the startup control is queued).
  // Observe that one group now and let its lane take the ordinary path,
  // including activation settlement, instead of waiting for the batch tick.
  const refreshing = new Map();
  function refreshForWake(group) {
    if (refreshing.has(group)) { refreshing.set(group, true); return; }
    refreshing.set(group, false);
    const activation = state.activations.get(group);
    track(Promise.resolve().then(() => deps.readLiveIdentity(group)).then(live => {
      if (state.stopped || state.inert || !state.ready || !live) return;
      // A launch, timeout or delivery that moved the activation owns its observation.
      if (state.activations.get(group) !== activation) return;
      acceptObservation(group, live);
      if (directoryAvailable()) kickReady(group);
    }).catch(error => diagnostic('wake_refresh_failed', { session_group: group, reason: error.code ?? error.message }))
      .finally(() => {
        const again = refreshing.get(group);
        refreshing.delete(group);
        if (again && !state.stopped) refreshForWake(group);
      }));
  }
  function wake(group) {
    if (!state.ready || state.inert || state.stopped || (state.mode === 'single' && state.keyPresent === false)) return;
    wakeGroups.add(state.mode === 'single' ? 'origin' : group);
    wakeBatch ??= setImmediate(() => {
      wakeBatch = undefined;
      try {
        if (!directoryAvailable()) return;
        for (const group of wakeGroups) {
          const live = state.live.get(group);
          // An observed absent group without an activation is left to the tick,
          // which owns admission; a wake for it cannot be a READY session.
          if (state.activations.has(group) || !live || (live.present && !(live.ready && live.runId))) refreshForWake(group);
          else kickReady(group);
        }
      } catch (error) {
        diagnostic('scheduler_error', { reason: error.code ?? error.message });
      } finally { wakeGroups.clear(); }
    });
  }
  function adoptReadySlots() {
    if (!state.sceneObservable) return;
    let launching;
    for (const group of state.listed) {
      const live = state.live.get(group);
      if (!live?.present || !live.ready || !live.runId) continue;
      const own = state.slots.get(group);
      try {
        if (group === 'origin' || (own?.state === 'running' && own.runId === live.runId)) {
          launching ??= new Map(deps.db.listSessionRuns()
            .filter(record => record.phase === 'launching')
            .map(record => [record.sessionGroup, record.runId]));
          if (launching.get(group) === live.runId) deps.db.settleRun(group, live.runId);
          continue;
        }
        if (state.mode !== 'multi') continue;
        const result = deps.db.adoptSlot(group, { runId: live.runId });
        if (result.adopted || result.reason === 'already') {
          state.slots.set(group, { sessionGroup: group, runId: live.runId, state: 'running', heldUntil: null });
        }
      } catch (error) {
        diagnostic('slot_adoption_failed', { session_group: group, runId: live.runId, reason: error.code ?? error.message });
      }
    }
  }
  function tick() {
    if (!state.ready || state.inert || state.stopped) return;
    if (!directoryAvailable()) return;
    state.round++;
    const seconds = Math.floor(now() / 1000);
    deps.db.expireTimedOutControls(seconds);
    if (state.mode === 'multi' || state.keyPresent) {
      for (const row of deps.db.expireOrphanGroupControls(inFlightControls)) {
        diagnostic('control_expired', { session_group: row.session_group, control_id: row.id });
      }
    }
    deps.sweepDeliveryWaits?.();
    if (now() - lastCleanup >= options.cleanupIntervalMs) {
      deps.db.cleanupControlQueue(seconds - options.retentionDays * 86400); lastCleanup = now();
    }
    if (!maintenanceTask && deps.maintainDiagnostics && now() - lastDiagnostics >= options.diagnosticsIntervalMs) {
      lastDiagnostics = now();
      maintenanceTask = track(Promise.resolve().then(deps.maintainDiagnostics)
        .catch(error => diagnostic('maintenance_error', { reason: error.message })).finally(() => { maintenanceTask = null; }));
    }
    if (now() - lastMismatch >= options.mismatchIntervalMs) {
      let counts = deps.db.countNonTerminalControls(state.mode === 'multi' ? { machine: true } : { allSessionGroups: true });
      if (state.mode === 'single' && state.keyPresent) {
        const machine = deps.db.countNonTerminalControls({ machine: true });
        const origin = deps.db.countNonTerminalControls({ sessionGroup: 'origin' });
        counts = Object.fromEntries(Object.keys(counts).map(key => [key, counts[key] + machine[key] - origin[key]]));
      }
      if (counts.pending) { diagnostic('mode_mismatch', { count: counts.pending, mode: state.mode }); deps.alert?.('mode_mismatch', counts); }
      lastMismatch = now();
    }
    if (state.mode === 'single' && state.keyPresent === false) {
      if (!legacyTask) legacyTask = track(Promise.resolve().then(() => deps.advanceLegacy(state.legacy))
        .catch(error => diagnostic('legacy_error', { reason: error.message })).finally(() => { legacyTask = null; }));
      const origin = lane('origin');
      if (!origin.working) track(origin.kick());
      return;
    }
    context.deliveryBackoff.refreshHealth();
    if (state.mode === 'multi') context.refreshSlots();
    adoptReadySlots();
    const pending = state.mode === 'multi' ? deps.db.listPendingSessionGroups() : [];
    const continuations = state.mode === 'multi' ? deps.db.listPendingContinuations() : [];
    state.continuations = new Map(continuations.map(row => [row.sessionGroup, row]));
    context.capacityWaits.sweep(new Set([...pending, ...continuations].map(row => row.sessionGroup)));
    // Lifecycle reconciliation also runs without queued work: resident restart,
    // stable READY backoff reset, absence timing, unowned starts and slot adoption
    // require observation. Each round uses one batch, never per-session polling.
    if (!sceneTask) sceneTask = track(context.refreshScene([...pending, ...continuations].map(row => row.sessionGroup))
      .finally(() => { sceneTask = null; }));
    const wanted = new Set(state.mode === 'single' ? ['origin'] : ['origin', ...state.listed,
      ...pending.map(row => row.sessionGroup), ...continuations.map(row => row.sessionGroup), ...state.activations.keys()]);
    const ordered = state.mode === 'single' ? ['origin'] : ['origin', ...pending.sort((a,b) => a.headPriority-b.headPriority || a.headId-b.headId).map(row => row.sessionGroup), ...continuations.sort((a,b) => a.endedAt-b.endedAt || (a.sessionGroup < b.sessionGroup ? -1 : a.sessionGroup > b.sessionGroup ? 1 : 0)).map(row => row.sessionGroup), ...wanted];
    for (const group of new Set(ordered)) {
      const active = state.activations.get(group);
      if (active && !active.launchSettled && now() - active.createdAt >= options.readyTimeoutMs && !active.warned) {
        active.warned = true; diagnostic('stop_unconfirmed', { session_group: group, runId: active.runId, reason: 'launch_pending' });
        deps.alert?.('launch_pending', { sessionGroup: group, runId: active.runId });
      }
      const work = lane(group).kick(); if (work) track(work);
    }
    for (const [group, current] of state.lanes) if (!wanted.has(group) && !current.working) { current.stop(); state.lanes.delete(group); state.live.delete(group); }
  }
  function initialize() { initialization ??= initializeRouter(context); return initialization; }
  async function start() {
    if (directoryAvailable()) await initialize();
    if (timer || state.stopped) return;
    timer = setInterval(() => { try { tick(); } catch (error) { diagnostic('scheduler_error', { reason: error.code ?? error.message }); } }, options.pollIntervalMs);
  }
  async function stop() {
    state.stopped = true; clearInterval(timer); timer = null;
    clearImmediate(wakeBatch); wakeGroups.clear();
    context.capacityWaits.stop();
    for (const current of state.lanes.values()) current.stop();
    await Promise.allSettled([...tasks]);
  }
  return { initialize, start, tick, wake, stop, state, availableCapacity: context.availableCapacity,
    // Wait for the current round only; follow-up lanes may wait on external I/O.
    async idle() { await Promise.allSettled([...tasks]); } };
}
