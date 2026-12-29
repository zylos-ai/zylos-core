import { randomBytes, randomUUID } from 'node:crypto';

import { loadCoreModule } from './core-modules.js';

const { BUILTIN_CREDENTIAL, credentialOf, healthKey, healthTarget, sameTarget, sceneTarget } = await loadCoreModule('runtime-credential.js');
const { launcherProcess } = await loadCoreModule('launcher-process.js');

const restricted = new Set(['rate_limited', 'unavailable', 'recovering', 'down']);
const timedCodes = new Set(['rate_limit_cooldown', 'probe_cache', 'attempt_backoff', 'down_retry_interval']);
const plainCodes = new Set(['invalid_request', 'auth_blocked', 'scene_present', 'probe_inflight', 'health_write_failed']);
const absent = (value, fields) => fields.every(field => !Object.hasOwn(value, field));

function sameLaunchConfig(first, current) {
  return first.runtime === current.runtime && first.mode === current.mode &&
    first.model === current.model && first.effort === current.effort &&
    credentialOf(first) === credentialOf(current);
}

/** Validate the caller-specific branch, even with an injected transport. */
export function validStartAttemptReply(reply, request) {
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return false;
  if (reply.ok === false && reply.code === 'invalid_request' && !Object.hasOwn(reply, 'type') && !Object.hasOwn(reply, 'requestId')) return true;
  if (reply.version !== 1 || reply.type !== request.type || reply.requestId !== request.requestId || typeof reply.ok !== 'boolean') return false;
  if (reply.ok) {
    if (reply.result === 'not_restricted') return absent(reply, ['reason', 'code', 'notBefore']);
    // Provider counters and timestamps are not part of this response contract.
    return reply.result === 'registered' && ['user_message', 'recovery_due'].includes(reply.reason) &&
      absent(reply, ['code', 'notBefore']);
  }
  if (!absent(reply, ['result', 'reason'])) return false;
  if (timedCodes.has(reply.code)) return Number.isSafeInteger(reply.notBefore) && reply.notBefore >= 1e12;
  return plainCodes.has(reply.code) && !Object.hasOwn(reply, 'notBefore');
}

export function createActivationManager(context) {
  const { deps, options, state, diagnostic, now } = context;
  const readLaunch = (sessionGroup) => deps.db.readSessionLaunchConfig({ sessionGroup, sessionMode: state.mode });
  const unchanged = (group, original) => {
    const current = readLaunch(group);
    return original.runtimeSource === current.runtimeSource && sameLaunchConfig(original.launchConfig, current.launchConfig);
  };
  const requests = new Map();
  const uncertain = new Map();
  const uuid = deps.randomUUID ?? randomUUID;
  const requestId = () => `sa-${now()}-${randomBytes(6).toString('hex')}`;
  function hasTarget(target) {
    return [...state.live.values()].some(live => live?.present && sameTarget(sceneTarget(live), target)) ||
      [...state.activations.values()].some(activation => activation.launchStarted && sameTarget(healthTarget(activation.launchConfig.runtime, credentialOf(activation.launchConfig)), target));
  }
  function wait(group, code) {
    context.capacityWaits?.clear(group);
    diagnostic('wait_health', { session_group: group, code, reason: code });
  }
  function waitOrigin(code) {
    if (state.resident.waitCode !== code) wait('origin', code);
    state.resident.waitCode = code;
  }

  async function submitStartAttempt(target, group) {
    const key = healthKey(target);
    if (requests.has(key) || uncertain.get(key) === state.round) return null;
    // Hold admission until the caller publishes its in-flight launch or returns.
    const token = {}; requests.set(key, token);
    try {
      const runId = uuid();
      const request = { version: 1, type: 'start_attempt', requestId: requestId(), runtime: target.runtime, ...(target.credential === BUILTIN_CREDENTIAL ? {} : { credential: target.credential }), sessionGroup: group, runId };
      let result;
      try { result = await deps.submit(request); }
      catch { result = { kind: 'no_reply', sent: true }; }
      if (!['accepted','rejected','connect_failed','deadline_exceeded','no_reply','invalid_reply','timeout'].includes(result?.kind)) result = { kind: 'invalid_reply', sent: true };
      if (['accepted', 'rejected'].includes(result?.kind) &&
          (!validStartAttemptReply(result.reply, request) || (result.kind === 'accepted') !== result.reply.ok)) {
        result = { kind: 'invalid_reply', sent: true };
      }
      if (result.kind !== 'accepted') {
        if (['no_reply', 'invalid_reply', 'timeout'].includes(result.kind) || (result.kind === 'deadline_exceeded' && result.sent)) {
          uncertain.set(key, state.round);
        }
        const code = result.kind === 'invalid_reply' ? 'start_attempt_protocol_error' : result.reply?.code ?? result.kind;
        return { key, token, runId, accepted: false, code };
      }
      return { key, token, runId, accepted: true };
    } catch (error) {
      if (requests.get(key) === token) requests.delete(key);
      throw error;
    }
  }

  async function begin(group, candidate) {
    const resident = group === 'origin';
    if (state.activations.has(group)) return;
    let requestKey;
    let token, slot, runId, originClaim;
    try {
      if (resident) {
        if (deps.db.getDrainFence('*') !== null || deps.db.getDrainFence(group) !== null) {
          if (!state.resident.fenced) diagnostic('start_skipped_fenced', { session_group: group });
          state.resident.fenced = true;
          return;
        }
        state.resident.fenced = false;
      }
      const launch = readLaunch(group);
      const { launchConfig } = launch;
      const target = healthTarget(launchConfig.runtime, credentialOf(launchConfig));
      if (group === 'origin') {
        const waitHealth = waitOrigin;
        const health = deps.readRuntimeHealth(target.runtime, target.credential);
        const known = !health.missing && !health.unreadable;
        if (known && health.health === 'auth_failed') { waitHealth('auth_blocked'); return; }
        if (known && health.health === 'rate_limited') {
          if (hasTarget(target)) {
            waitHealth('scene_present'); return;
          } else {
            const attempt = await submitStartAttempt(target, group);
            if (!attempt) return;
            ({ key: requestKey, token, runId } = attempt);
            if (!attempt.accepted) { waitHealth(attempt.code); return; }
          }
        }
        state.resident.waitCode = null;
      }
      if (!resident) {
        const health = deps.readRuntimeHealth(target.runtime, target.credential);
        if (!health.missing && !health.unreadable && health.health === 'auth_failed') { wait(group, 'auth_blocked'); return; }
        const before = await deps.readLiveIdentity(group);
        state.live.set(group, before);
        if (before.present || deps.db.getDrainFence(group) !== null || deps.db.getDrainFence('*') !== null) {
          context.capacityWaits?.clear(group); return;
        }
        const launcher = launcherProcess.identity();
        runId = uuid();
        slot = deps.db.takeSlot(group, { runId, k: options.poolSize(), launcher, ...launch });
        context.refreshSlots();
        if (!slot.taken) {
          if (slot.reason === 'full') context.capacityWaits?.wait(group, candidate, launchConfig);
          return;
        }
        context.capacityWaits?.acquired(group);
        // A configured start can commit after the first read but before slot acquisition.
        // After taking the slot, that path can no longer replace these overrides.
        if (!unchanged(group, launch)) return;
        if (!health.missing && !health.unreadable && restricted.has(health.health) && !hasTarget(target)) {
          requestKey = healthKey(target);
          if (requests.has(requestKey) || uncertain.get(requestKey) === state.round) return;
          // Claim the runtime's single-flight position before submit can yield.
          token = {}; requests.set(requestKey, token);
          const request = { version: 1, type: 'start_attempt', requestId: requestId(), runtime: target.runtime, ...(target.credential === BUILTIN_CREDENTIAL ? {} : { credential: target.credential }), sessionGroup: group, runId };
          let result;
          try { result = await deps.submit(request); }
          catch { result = { kind: 'no_reply', sent: true }; }
          if (!['accepted','rejected','connect_failed','deadline_exceeded','no_reply','invalid_reply','timeout'].includes(result?.kind)) result = { kind: 'invalid_reply', sent: true };
          if (['accepted', 'rejected'].includes(result?.kind) &&
              (!validStartAttemptReply(result.reply, request) || (result.kind === 'accepted') !== result.reply.ok)) {
            result = { kind: 'invalid_reply', sent: true };
          }
          if (result?.kind !== 'accepted') {
            if (['no_reply', 'invalid_reply', 'timeout'].includes(result?.kind) || (result?.kind === 'deadline_exceeded' && result.sent)) {
              uncertain.set(requestKey, state.round);
            }
            wait(group, result?.kind === 'invalid_reply' ? 'start_attempt_protocol_error' : result?.reply?.code ?? result?.kind ?? 'start_attempt_protocol_error');
            return;
          }
        }
        // A grant belongs only to this candidate. Its occupancy is already reserved;
        // re-observe identity and the pending head before claiming.
        const live = await deps.readLiveIdentity(group);
        state.live.set(group, live);
        if (live.present) return;
        const current = deps.db.getNextPending({ sessionGroups: [group] });
        if (!current || current.id !== candidate.id) return;
        if (!deps.db.claimConversation(current.id)) return;
      } else {
        const launcher = launcherProcess.identity();
        runId ??= uuid();
        originClaim = deps.db.claimOriginRun({ runId, launcher, ...launch });
        if (!originClaim.taken || !unchanged(group, launch)) return;
        const live = await deps.readLiveIdentity(group);
        state.live.set(group, live);
        if (live.present) return;
      }
      runId ??= uuid();
      const activation = { group, runId, launchConfig, createdAt: now(), message: candidate ?? null,
        resident, originTaken: originClaim?.taken === true, slotPrior: slot?.prior, slotTaken: slot?.taken === true, launchStarted: false, launchSettled: false, launchError: null };
      state.activations.set(group, activation);
      originClaim = null;
      slot = null; // The activation now owns release/convergence.
      if (!resident) context.releaseOpportunity(group);
      if (resident) { state.resident.failures++; state.resident.absentSince = null; state.resident.readySince = null; }
      try {
        if (!resident) {
          for (const row of deps.db.expirePendingControls({ sessionGroup: group })) {
            diagnostic('control_expired', { session_group: group, control_id: row.id });
          }
        }
        diagnostic(resident ? 'start_always' : 'activate_new', { session_group: group, runId, runtime: launchConfig.runtime,
          launchConfig, conversation_id: candidate?.id ?? null, backoffCount: state.resident.failures });
        activation.startedAt = now();
        activation.monotonicStartedAt = performance.now();
        activation.launchStarted = true;
        // Publish the in-flight launch before releasing runtime admission.
        if (token && requests.get(requestKey) === token) requests.delete(requestKey);
        activation.launchTiming = (await deps.session.launch({ runtime: launchConfig.runtime, sessionGroup: group, runId, launchConfig, sessionMode: state.mode }))?.launchTiming;
      } catch (error) { activation.launchError = error; }
      activation.launchSettled = true;
      if (activation.launchError && activation.launchError.code !== 'NAME_CONFLICT') recordFailureTiming(activation);
      if (activation.launchError?.code === 'NAME_CONFLICT') {
        if (candidate) deps.db.requeueConversation(candidate.id);
        releaseSlot(activation);
        state.activations.delete(group);
        diagnostic('launch_name_conflict', { session_group: group, runId, conversation_id: candidate?.id ?? null });
        return;
      }
      await advance(group, { afterLaunch: true });
    } catch (error) {
      diagnostic('activate_failed', { session_group: group, conversation_id: candidate?.id ?? null, reason: error.code ?? error.message });
      // Once claimed, the activation owns convergence and the running row.
      const activation = state.activations.get(group);
      if (activation && !activation.launchStarted) { activation.launchError = error; activation.launchSettled = true; }
    } finally {
      if (token && requests.get(requestKey) === token) requests.delete(requestKey);
      if (!state.activations.get(group)?.launchStarted) context.releaseLaunch(group);
      if (originClaim?.taken) deps.db.releaseOriginRun(runId);
      if (slot?.taken && !state.activations.has(group)) {
        deps.db.releaseSlot(group, { runId, prior: slot.prior }); context.refreshSlots();
      }
    }
  }

  async function beginContinuation(group) {
    if (state.activations.has(group) || group === 'origin') return;
    let requestKey, token, activation, slot, runId;
    let opportunity = false;
    try {
      if (deps.db.getDrainFence(group) !== null || deps.db.getDrainFence('*') !== null) { context.deferOpportunity(group); return; }
      if (!context.continuationRestarts.canStart(group)) { context.deferOpportunity(group); return; }
      const launch = readLaunch(group);
      const { launchConfig } = launch;
      const target = healthTarget(launchConfig.runtime, credentialOf(launchConfig));
      const health = deps.readRuntimeHealth(target.runtime, target.credential);
      if (!health.missing && !health.unreadable && health.health === 'auth_failed') { wait(group, 'auth_blocked'); context.deferOpportunity(group); return; }
      const live = await deps.readLiveIdentity(group);
      state.live.set(group, live);
      if (live.present || deps.db.getDrainFence(group) !== null || deps.db.getDrainFence('*') !== null) return;
      if (deps.db.getNextPending({ sessionGroups: [group] })) return;
      const current = deps.db.listPendingContinuations().find(row => row.sessionGroup === group);
      if (!current) return;
      opportunity = context.acquireOpportunity(group, { id: group, continuation: true });
      if (!opportunity) return;
      const launcher = launcherProcess.identity();
      runId = uuid();
      slot = deps.db.takeSlot(group, { runId, k: options.poolSize(), launcher, ...launch });
      context.refreshSlots();
      if (!slot.taken) {
        if (slot.reason === 'full') context.capacityWaits?.wait(group, null, launchConfig);
        return;
      }
      context.capacityWaits?.acquired(group);
      // A configured start can commit after the first read but before slot acquisition.
      // After taking the slot, that path can no longer replace these overrides.
      if (!unchanged(group, launch)) return;
      activation = { group, runId, launchConfig, createdAt: now(), message: null,
        resident: false, continuation: true, slotTaken: true, slotPrior: slot.prior, launchStarted: false, launchSettled: false, launchError: null };
      state.activations.set(group, activation);
      slot = null; // The activation now owns release/convergence.
      context.releaseOpportunity(group); opportunity = false;
      if (!health.missing && !health.unreadable && restricted.has(health.health) && !hasTarget(target)) {
        requestKey = healthKey(target);
        if (requests.has(requestKey) || uncertain.get(requestKey) === state.round) return;
        token = {}; requests.set(requestKey, token);
        const request = { version: 1, type: 'start_attempt', requestId: requestId(), runtime: target.runtime, ...(target.credential === BUILTIN_CREDENTIAL ? {} : { credential: target.credential }), sessionGroup: group, runId };
        let result;
        try { result = await deps.submit(request); }
        catch { result = { kind: 'no_reply', sent: true }; }
        if (!['accepted','rejected','connect_failed','deadline_exceeded','no_reply','invalid_reply','timeout'].includes(result?.kind)) result = { kind: 'invalid_reply', sent: true };
        if (['accepted','rejected'].includes(result?.kind) &&
            (!validStartAttemptReply(result.reply, request) || (result.kind === 'accepted') !== result.reply.ok)) result = { kind: 'invalid_reply', sent: true };
        if (result?.kind !== 'accepted') {
          if (['no_reply', 'invalid_reply', 'timeout'].includes(result?.kind) || (result?.kind === 'deadline_exceeded' && result.sent)) uncertain.set(requestKey, state.round);
          wait(group, result?.kind === 'invalid_reply' ? 'start_attempt_protocol_error' : result?.reply?.code ?? result?.kind ?? 'start_attempt_protocol_error');
          return;
        }
      }
      const latest = await deps.readLiveIdentity(group);
      state.live.set(group, latest);
      if (latest.present || deps.db.getDrainFence(group) !== null || deps.db.getDrainFence('*') !== null || deps.db.getNextPending({ sessionGroups: [group] })) return;
      if (!deps.db.listPendingContinuations().some(row => row.sessionGroup === group)) return;
      for (const row of deps.db.expirePendingControls({ sessionGroup: group })) diagnostic('control_expired', { session_group: group, control_id: row.id });
      try {
        context.continuationRestarts.started(group);
        diagnostic('activate_continuation', { session_group: group, runId, runtime: launchConfig.runtime });
        activation.startedAt = now();
        activation.monotonicStartedAt = performance.now();
        activation.launchStarted = true;
        if (token && requests.get(requestKey) === token) requests.delete(requestKey);
        activation.launchTiming = (await deps.session.launch({ runtime: launchConfig.runtime, sessionGroup: group, runId, launchConfig, sessionMode: state.mode }))?.launchTiming;
      } catch (error) { activation.launchError = error; }
      activation.launchSettled = true;
      if (activation.launchError?.code === 'NAME_CONFLICT') context.releaseLaunch(group);
      if (activation.launchError && activation.launchError.code !== 'NAME_CONFLICT') recordFailureTiming(activation);
      await advance(group, { afterLaunch: true });
    } catch (error) {
      diagnostic('activate_failed', { session_group: group, reason: error.code ?? error.message });
    } finally {
      if (token && requests.get(requestKey) === token) requests.delete(requestKey);
      if (opportunity) context.releaseOpportunity(group);
      if (!activation?.launchStarted) context.releaseLaunch(group);
      if (slot?.taken && !activation) {
        deps.db.releaseSlot(group, { runId, prior: slot.prior }); context.refreshSlots();
      }
      if (activation && !activation.launchStarted && state.activations.get(group) === activation) {
        releaseSlot(activation); state.activations.delete(group); context.releaseOpportunity(group);
      }
    }
  }

  function recordFailureTiming(activation) {
    if (activation.timingLogged) return;
    const timing = activation.launchError?.launchTiming ?? activation.launchTiming;
    if (!timing) return;
    activation.timingLogged = true;
    const readyTimeout = !activation.launchError;
    diagnostic('session_launch_failed', {
      ...timing,
      ...(readyTimeout ? { last_phase: 'runtime_ready', timeout_ms: readyDeadline(activation) - activation.startedAt,
        total_ms: performance.now() - activation.monotonicStartedAt } : {}),
      run_id: activation.runId, conversation_id: activation.message?.id ?? null,
      session_group: activation.group,
      cause: readyTimeout ? 'ready_timeout' : activation.launchError.cause === 'timeout' ? 'timeout'
        : activation.launchError.code ?? 'launch_failed',
    });
  }

  function releaseSlot(activation) {
    if (activation.originTaken) {
      deps.db.releaseOriginRun(activation.runId);
      activation.originTaken = false;
    }
    if (!activation.slotTaken) return;
    deps.db.releaseSlot(activation.group, { runId: activation.runId, prior: activation.slotPrior });
    activation.slotTaken = false; context.refreshSlots();
  }

  // READY deadline for one activation. Until the runtime has reached
  // SessionStart it is the fixed readyTimeoutMs from the launch, which also
  // bounds a session whose chain never starts. Once this run's SessionStart is
  // recorded (the activity hook's session_start row), the deadline is never
  // before the hooks' READY window, measured from that start, ends plus two
  // router polls: one poll to observe READY and one to deliver it (delivery
  // happens on the tick after the one that observes READY; see the ready-wake
  // fix). The window is computed now from the current chain, so newly
  // installed components count without a router restart.
  function readyDeadline(activation) {
    const base = activation.startedAt + options.readyTimeoutMs;
    const start = activation.sessionStart;
    if (!start) return base;
    return Math.max(base, start.ts + start.windowMs + 2 * options.pollIntervalMs);
  }

  // Read once, when the fixed deadline has passed. Rows from another run and
  // subagent starts are ignored by the reader.
  async function observeSessionStart(activation) {
    if (activation.sessionStartRead || typeof deps.readSessionStart !== 'function') return;
    activation.sessionStartRead = true;
    try {
      const ts = await deps.readSessionStart(activation.group, { runId: activation.runId, notBefore: activation.startedAt });
      if (!Number.isSafeInteger(ts)) return;
      const windowMs = await deps.readyWindowMs(activation.launchConfig?.runtime);
      if (Number.isSafeInteger(windowMs) && windowMs > 0) activation.sessionStart = { ts, windowMs };
    } catch { /* unreadable: keep the fixed deadline */ }
  }

  async function advance(group, { afterLaunch = false } = {}) {
    const activation = state.activations.get(group);
    if (!activation) return;
    // Failed prelaunch cleanup retains ownership so a later round can retry it.
    if (!activation.launchStarted && !activation.launchSettled) {
      releaseSlot(activation); state.activations.delete(group); return;
    }
    if (!activation.launchSettled) return;
    if (activation.launchError?.code === 'NAME_CONFLICT') {
      if (activation.message) deps.db.requeueConversation(activation.message.id);
      releaseSlot(activation);
      state.activations.delete(group);
      if (activation.continuation) context.continuationRestarts.failed(group, activation.runId, { kind: 'launch_error', code: activation.launchError.code ?? 'unknown' });
      return;
    }
    try {
      // Periodic readiness follows the shared scene snapshot. Cleanup reacquires
      // a fresh identity immediately before the existing guarded stop action.
      // Launch completion also keeps its original immediate identity check.
      if (!activation.launchError && now() - activation.startedAt >= options.readyTimeoutMs) await observeSessionStart(activation);
      const converging = Boolean(activation.launchError) || now() >= readyDeadline(activation);
      const live = converging || afterLaunch ? await deps.readLiveIdentity(group) : state.live.get(group);
      if (converging || afterLaunch) state.live.set(group, live);
      if (live?.present && live.runId === activation.runId && live.ready) {
        if (!activation.runSettled) {
          deps.db.settleRun(group, activation.runId);
          activation.runSettled = true;
        }
        context.releaseLaunch(group);
        context.continuationRestarts.ready(group);
        return;
      }
      if (!activation.launchError && now() < readyDeadline(activation)) return;
      recordFailureTiming(activation);
      await deps.session.stop({
        tmuxName: context.tmuxName(group), expectedRunId: activation.runId,
      });
    } catch (error) {
      // Before the deadline, a failed observation is only a transient read
      // failure. At convergence it means termination cannot be confirmed.
      if (!activation.launchError && now() < readyDeadline(activation)) throw error;
      context.releaseLaunch(group);
      diagnostic('stop_unconfirmed', { session_group: group, runId: activation.runId, reason: error.code ?? error.message });
      deps.alert?.('stop_unconfirmed', { sessionGroup: group, runId: activation.runId });
      return;
    }
    context.releaseLaunch(group);
    releaseSlot(activation);
    const reason = activation.launchError ? { kind: 'launch_error', code: activation.launchError.code ?? 'unknown' }
      : { kind: 'timeout', seconds: Math.floor((now() - activation.startedAt) / 1000) };
    if (activation.message && deps.db.requeueConversation(activation.message.id)) {
      context.deliveryBackoff.failed(group, healthTarget(activation.launchConfig.runtime, credentialOf(activation.launchConfig)), 'could_not_restart', reason);
    }
    state.activations.delete(group);
    state.live.delete(group); // Observation must be refreshed, never fabricate READY.
    if (activation.resident) state.resident.absentSince = now();
    if (activation.continuation) context.continuationRestarts.failed(group, activation.runId, reason);
    diagnostic(activation.launchError ? 'activate_failed' : 'activate_timeout', {
      session_group: group, runId: activation.runId, conversation_id: activation.message?.id ?? null,
      reason: activation.launchError?.code ?? 'ready_timeout',
    });
  }
  return { begin, beginContinuation, advance, requests, uncertain };
}
