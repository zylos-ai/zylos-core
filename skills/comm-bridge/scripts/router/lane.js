import { STOP_NOTICE_PRIORITY } from '../c4-store-control.js';

/** One in-memory execution slot per group. No waiting lane owns another lane. */
export function createLane(context, group) {
  const { state, deps, diagnostic, now, inFlightControls } = context;
  const filter = { sessionGroups: [group] };
  const modeOptions = { sessionMode: state.mode };
  const conversationFilter = { ...(state.mode === 'multi' ? filter : {}), ...modeOptions };
  const activationFilter = { ...conversationFilter, stopNotices: 'exclude' };
  let working = null;
  let startupIdentity = null;
  let startupIds = [];
  let startupLoaded = false;
  let stopped = false;

  function releaseActivation(reason) {
    const activation = state.activations.get(group);
    if (!activation) return;
    if (activation.message) deps.db.requeueConversation(activation.message.id);
    state.activations.delete(group);
    diagnostic(reason, { session_group: group, runId: activation.runId, conversation_id: activation.message?.id ?? null });
  }
  async function sendControl(row, live, startup = false) {
    // Wakes and follow-up deliveries can run between deadline sweeps.
    if ((row.ack_deadline_at != null && row.ack_deadline_at < Math.floor(now() / 1000)) ||
        deps.canAttemptDelivery?.(row, 'control') === false) return { claimed: false, blocked: true };
    if (!deps.db.claimControl(row.id)) {
      if (startup && deps.db.getControlById(row.id)?.status === 'pending') releaseActivation('fenced_during_launch');
      return { claimed: false, blocked: true };
    }
    // Publish the claim before yielding so the scheduler cannot expire a live delivery.
    inFlightControls.add(row.id);
    let result;
    try {
      result = await deps.deliverControl(row, live);
    } finally {
      inFlightControls.delete(row.id);
    }
    if (startup && result?.blocked) releaseActivation('activation_released');
    return { claimed: true, blocked: result?.blocked ?? false, delivered: result?.delivered === true };
  }
  async function ready(live) {
    const key = `${live.runId}\0${live.sessionId}`;
    if (startupIdentity !== key) { startupIdentity = key; startupLoaded = false; startupIds = []; }
    if (!startupLoaded) {
      const current = await deps.readCurrentSession(group);
      if (!current || current.runId !== live.runId || current.sessionId !== live.sessionId || !Array.isArray(current.startupControlIds)) return;
      startupIds = [...current.startupControlIds];
      startupLoaded = true;
      diagnostic('adopt_ready', { session_group: group, runId: live.runId, session_id: live.sessionId });
      if (!startupIds.length) {
        const skipped = current.startupPrompt?.state === 'skipped';
        diagnostic(skipped ? 'startup_prompt_skipped' : 'startup_prompt_missing', {
          session_group: group, runId: live.runId, session_id: live.sessionId,
          reason: skipped ? current.startupPrompt.reason : current.startupPrompt?.state === 'failed' ? 'enqueue_failed' : 'unknown',
        });
      }
    }
    const control = deps.db.getNextPendingControl(Math.floor(now() / 1000), filter);
    // Recovery controls are already priority-zero and bypass-gated by their
    // producers. They must not wait behind a health-blocked startup prompt.
    if ((control?.bypass_state || control?.priority === STOP_NOTICE_PRIORITY) && !startupIds.includes(control.id)) {
      return (await sendControl(control, live)).delivered;
    }
    while (startupIds.length) {
      const id = startupIds[0];
      const row = deps.db.getControlById(id);
      if (!row || row.status !== 'pending') { startupIds.shift(); continue; }
      if (row.session_group !== group || (row.available_at !== null && row.available_at > Math.floor(now() / 1000))) return;
      const result = await sendControl(row, live, true);
      if (result.claimed && !result.blocked) startupIds.shift();
      return result.delivered;
    }
    if (control) return (await sendControl(control, live)).delivered;
    const activation = state.activations.get(group);
    if (activation) {
      // A settled delivery failure must not replay an already-pasted trigger.
      // If its DB write threw, the row remains running for startup recovery.
      if (activation.message && deps.canAttemptDelivery?.(activation.message, 'conversation') === false) return;
      try {
        if (activation.message) return await deliverConversation(activation.message, live);
      } finally { state.activations.delete(group); }
      return;
    }
    if (!context.deliveryBackoff.mayAttempt(group)) return;
    const row = deps.db.getNextPending(conversationFilter);
    if (row && deps.canAttemptDelivery?.(row, 'conversation') !== false && deps.db.claimConversation(row.id, modeOptions)) {
      return deliverConversation(row, live);
    }
  }
  async function deliverConversation(row, live) {
    const result = await deps.deliverConversation(row, live);
    if (result?.delivered) context.deliveryBackoff.delivered(group);
    else if (result?.retryBeforePaste) {
      const { runtime, code } = result.retryBeforePaste;
      context.deliveryBackoff.failed(group, runtime ?? live.runtime, 'could_not_receive', { code });
    }
    return result?.delivered === true;
  }
  async function step() {
    if (state.mode === 'single' && state.keyPresent === false) {
      // During migration, only stop traffic for an already-running Origin can go out.
      const control = deps.db.getNextPendingControl(Math.floor(now() / 1000), { ...filter, stopOnly: true });
      const notices = deps.db.listPendingStopNotices();
      if (!control && !notices.length) return;
      const live = await deps.readLiveIdentity(group);
      context.reconcileStopNotices(notices, new Map([[group, live]]));
      if (!live?.present || !live.ready || !live.runId) return;
      const notice = control ? null : deps.db.getNextPending({ ...conversationFilter, stopNotices: 'only' });
      if (control) await sendControl(control, live);
      else if (notice && deps.canAttemptDelivery?.(notice, 'conversation') !== false &&
          deps.db.claimConversation(notice.id, modeOptions)) await deliverConversation(notice, live);
      return;
    }
    const activation = state.activations.get(group);
    if (activation) {
      await context.activation.advance(group);
      if (!state.activations.has(group)) return;
    }
    const live = state.live.get(group);
    if (!live) return; // Unobservable is not absent.
    // A prelaunch snapshot or another run cannot authorize startup delivery.
    if (activation && (!activation.launchSettled || !live.present || !live.ready || live.runId !== activation.runId)) return;
    if (live.present) {
      context.capacityWaits.clear(group);
      if (live.ready && live.runId) {
        // Cached identities can pace guarded delivery while a batch is pending,
        // but cannot clear a newer restart marker. Activation pins its run.
        if (activation) context.clearContinuation(group, live);
        await deps.maybePeriodicEnter?.(group);
        // A blocked or unsuccessful attempt always goes back to normal polling.
        // Check the observed identity again before taking another item.
        while (!stopped && !state.stopped) {
          const current = state.live.get(group);
          if (!current?.present || !current.ready || current.runId !== live.runId || current.sessionId !== live.sessionId) break;
          if (!await ready(current)) break;
        }
        return;
      }
      if (activation) return;
      return context.handleUnowned(group, live);
    }
    startupIdentity = null; startupLoaded = false;
    if (group === 'origin') {
      state.resident.readySince = null;
      state.resident.absentSince ??= now();
      const row = deps.db.getNextPending(activationFilter);
      if (!row) {
        const need = deps.db.getOriginNeed(Math.floor(now() / 1000), { sessionMode: state.mode });
        if (need.controls.count === 0 && !need.continuation?.pending) return;
      }
      const delay = Math.min(5 * 2 ** Math.min(state.resident.failures, 4), 60) * 1000;
      if (now() - state.resident.absentSince >= delay) await context.activation.begin(group, null);
      return;
    }
    const row = deps.db.getNextPending(activationFilter);
    if (!row) {
      if (state.continuations.has(group)) await context.activation.beginContinuation(group);
      else context.capacityWaits.clear(group);
      return;
    }
    if (!context.deliveryBackoff.mayAttempt(group)) { context.capacityWaits.clear(group); return; }
    if (context.availableCapacity() <= 0 && state.slots.get(group)?.state !== 'held') {
      if (deps.db.getDrainFence(group) !== null || deps.db.getDrainFence('*') !== null) {
        context.capacityWaits.clear(group); return;
      }
      context.capacityWaits.wait(group, row);
      return;
    }
    if (!context.acquireOpportunity(group, row)) return;
    try { await context.activation.begin(group, row); }
    finally { context.releaseOpportunity(group); }
  }
  function kick() {
    if (working || stopped) return working;
    working = Promise.resolve().then(step).catch(error => {
      diagnostic('lane_error', { session_group: group, reason: error.code ?? error.message });
    }).finally(() => { working = null; });
    return working;
  }
  return { kick, get working() { return working; }, stop() { stopped = true; deps.clearPeriodicEnter?.(group); } };
}
