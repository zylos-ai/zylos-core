import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadCoreModule } from './core-modules.js';
import { TMUX_COMMAND as C, TMUX_FORMAT as F, isIdentityError, adapterError } from '../tmux-protocol.js';
const { openTmuxConnection } = await loadCoreModule('runtime/tmux-connection.js');
const { groupRunDir } = await loadCoreModule('session-group-paths.js');
const { buildKickPrompt } = await loadCoreModule('runtime/kick-prompt.js');
const { resolveSessionTarget, revalidateSessionTarget } = await loadCoreModule('runtime/session-target.js');
import { STOP_NOTICE_PRIORITY, stopNoticeEscapeId } from '../c4-stop-notice.js';
import { PeriodicEnter } from '../periodic-enter.js';
import { sanitizeMessage } from '../c4-utils.js';
import { queueNotice } from './format.js';
import { saveEnterCapture } from '../c4-diagnostic.js';
import { DELIVERY_DELAY_BASE, DELIVERY_DELAY_PER_KB, DELIVERY_DELAY_MAX, MAX_RETRIES, RETRY_BASE_MS,
  CONTROL_MAX_RETRIES, ENTER_VERIFY_MAX_RETRIES, ENTER_VERIFY_WAIT_MS, PERIODIC_ENTER_ENABLED,
  PERIODIC_ENTER_INTERVAL_MS, PERIODIC_ENTER_MAX_ATTEMPTS, ENTER_CAPTURE_ENABLED, BRACKETED_PASTE_ENABLED, REQUIRE_IDLE_MIN_SECONDS,
  REQUIRE_IDLE_POST_SEND_HOLD_MS, REQUIRE_IDLE_EXECUTION_MAX_WAIT_MS, REQUIRE_IDLE_EXECUTION_POLL_MS } from '../c4-config.js';

const { SUPPORTED_RUNTIMES } = await loadCoreModule('runtime/descriptors.js');
const { findRuntime } = await loadCoreModule('runtime/index.js');
const { UNSUPPORTED } = await loadCoreModule('runtime/contract.js');

const failure = adapterError;
const STOP_NOTICE_PREFIX = '[System note] ';
const STOP_NOTICE_DELAY_MS = 1000;
const offline = state => state === 'offline' || state === 'stopped';
export function getDeliveryDelay(bytes) {
  return Math.min(DELIVERY_DELAY_BASE + Math.floor(bytes / 1024) * DELIVERY_DELAY_PER_KB, DELIVERY_DELAY_MAX);
}
export function getHeartbeatPhase(content) { return String(content || '').match(/\[phase=([a-z_-]+)\]/i)?.[1]?.toLowerCase() ?? 'unknown'; }
export function isRecoveryHeartbeatPhase(phase) { return phase === 'recovery' || phase === 'post_restart'; }
export function isBypassState(item) { return item.type === 'control' && item.bypass_state === 1; }
export function isKeystrokeControl(item) { return item.type === 'control' && item.priority !== STOP_NOTICE_PRIORITY && (item.content || '').startsWith('[KEYSTROKE]'); }
export function parseKeystrokeKey(content) { return (content || '').slice('[KEYSTROKE]'.length).trim(); }
export function isExitLifecycleControl(item, runtime) { return item.type === 'control' && item.priority !== STOP_NOTICE_PRIORITY && SUPPORTED_RUNTIMES.includes(runtime) && item.content === '/exit'; }
export function shouldAutoAckHeartbeat({ item, agentState, procState, confirmedActive }) {
  return Boolean(item?.content?.includes('Heartbeat check') && !isRecoveryHeartbeatPhase(getHeartbeatPhase(item.content)) &&
    agentState?.healthy === true && !offline(agentState.state) && procState?.alive === true && confirmedActive);
}

/** A claimed row owns its bound executor until every delayed send has drained.
 * Scheduler lane serialization remains the authority for one claim per group. */
export function createDelivery(deps, configuration = {}) {
  const options = { verifyWaitMs: ENTER_VERIFY_WAIT_MS, verifyAttempts: ENTER_VERIFY_MAX_RETRIES,
    periodicEnabled: PERIODIC_ENTER_ENABLED, periodicIntervalMs: PERIODIC_ENTER_INTERVAL_MS,
    periodicMaxAttempts: PERIODIC_ENTER_MAX_ATTEMPTS, captureEnabled: ENTER_CAPTURE_ENABLED,
    idleHoldMs: REQUIRE_IDLE_POST_SEND_HOLD_MS, idleWaitMs: REQUIRE_IDLE_EXECUTION_MAX_WAIT_MS,
    idlePollMs: REQUIRE_IDLE_EXECUTION_POLL_MS, retryBaseMs: RETRY_BASE_MS,
    gateBackoffBaseMs: 1000, gateBackoffMaxMs: 30000, ...configuration };
  const now = deps.now ?? Date.now;
  const periodicNow = deps.now ?? (() => performance.now());
  const sleep = deps.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
  const open = deps.openTmuxConnection ?? openTmuxConnection;
  const resolve = deps.resolveSessionTarget ?? resolveSessionTarget;
  const find = deps.findRuntime ?? findRuntime;
  const revalidate = deps.revalidateSessionTarget ?? revalidateSessionTarget;
  const active = new Set();
  const periodicGroups = new Map();
  const waits = new Map();
  let stopped = false;
  const diagnostic = (event, fields) => {
    try { Promise.resolve(deps.diagnostic?.(event, fields)).catch(() => {}); } catch {}
  };
  function groupPeriodic(group, fields) {
    let entry = periodicGroups.get(group);
    if (!entry) {
      entry = { fields };
      entry.timer = new PeriodicEnter({ enabled: options.periodicEnabled, intervalMs: options.periodicIntervalMs,
        maxAttempts: options.periodicMaxAttempts, now: periodicNow,
        emit: (event, details) => diagnostic(event, { ...entry.fields, ...details }) });
      if (options.periodicEnabled && !stopped) periodicGroups.set(group, entry);
    }
    return entry.timer;
  }
  function clearPeriodicEnter(group, reason = 'lane_stopped') {
    periodicGroups.get(group)?.timer.reset(reason);
    periodicGroups.delete(group);
  }
  async function captureBound({ target, connection }, fields, phase, details = {}) {
    if (!options.captureEnabled) return;
    try {
      const text = await deps.session.captureScreen({ target, connection });
      await revalidate({ target, connection });
      const geometry = await connection.command([C.displayMessage, '-p', '-t', target.paneId, F.geometry]);
      const status = saveEnterCapture(text, phase, { ...fields, ...details, geometry: geometry.trim() });
      if (status === 'capacity' || status === 'failed') diagnostic('capture_skipped', { ...fields, reason: status });
    } catch (cause) {
      if (isIdentityError(cause)) throw cause;
      diagnostic('capture_failed', { ...fields, phase });
    }
  }
  async function supplement(group) {
    const entry = periodicGroups.get(group), periodic = entry?.timer;
    if (stopped || !periodic?.pending) return;
    if (periodic.pending.attempts >= options.periodicMaxAttempts) return clearPeriodicEnter(group, 'exhausted');
    if (periodicNow() - periodic.pending.lastAt < options.periodicIntervalMs) return;
    // A supplementary operation owns a fresh bound executor in the same lane.
    // It never reuses a settled claim's connection or changes its ledger.
    let connection;
    await periodic.tick({ eligible: !stopped, send: async () => {
      try {
        connection = await open(options.tmux ?? {});
        const target = await resolve({ sessionGroup: group, connection });
        if (stopped || !target.ready || !SUPPORTED_RUNTIMES.includes(target.runtime)) throw failure('ENTER_UNVERIFIED');
        entry.fields = { ...entry.fields, runId: target.runId, runtime: target.runtime };
        await captureBound({ target, connection }, entry.fields, 'before', { kind: 'periodic' });
        await revalidate({ target, connection });
        await deps.session.sendKeys({ target, connection, keys: ['Enter'] });
        await sleep(options.verifyWaitMs);
        await captureBound({ target, connection }, entry.fields, 'after', { kind: 'periodic' });
      } finally { await connection?.close(); }
    } });
    if (periodic.pending?.attempts >= options.periodicMaxAttempts) clearPeriodicEnter(group, 'exhausted');
  }

  const waitKey = (row, type) => `${type}:${row.id}`;
  function waitFields(wait) {
    return { ...wait.fields, code: wait.code, reason: wait.reason, attempts: wait.attempts,
      deferredChecks: wait.deferredChecks, durationMs: Math.max(0, now() - wait.startedAt),
      phaseDurationMs: Math.max(0, now() - wait.changedAt) };
  }
  function finishWait(row, type, outcome = 'resumed', fields) {
    const key = waitKey(row, type), wait = waits.get(key);
    if (!wait) return;
    if (fields) wait.fields = fields;
    waits.delete(key);
    diagnostic(outcome === 'expired' ? 'delivery_expired' : outcome === 'resumed' ? 'delivery_resumed' : 'delivery_wait_ended',
      { ...waitFields(wait), ...(outcome === 'expired' || outcome === 'resumed' ? {} : { outcome }) });
  }
  function defer(row, type, code, reason, fields) {
    const key = waitKey(row, type);
    let wait = waits.get(key);
    if (!wait) {
      wait = { fields, row, type, code, reason, attempts: 1, deferredChecks: 0, startedAt: now(), changedAt: now() };
      waits.set(key, wait);
      diagnostic('delivery_deferred', waitFields(wait));
    } else {
      wait.fields = fields;
      wait.attempts++;
      if (wait.code !== code || wait.reason !== reason) {
        diagnostic('delivery_wait_changed', { ...waitFields(wait), previousCode: wait.code, previousReason: wait.reason, code, reason });
        wait.code = code; wait.reason = reason; wait.changedAt = now();
      }
    }
    wait.retryAt = now() + Math.min(options.gateBackoffBaseMs * 2 ** Math.min(wait.attempts - 1, 10), options.gateBackoffMaxMs);
  }
  function canAttempt(row, type) {
    const wait = waits.get(waitKey(row, type));
    if (!wait || now() >= wait.retryAt) return true;
    wait.deferredChecks++;
    return false;
  }
  function sweepWaits() {
    for (const wait of waits.values()) {
      if (wait.type === 'conversation' && typeof deps.db.getConversationsByRange !== 'function') continue;
      const row = wait.type === 'control' ? deps.db.getControlById?.(wait.row.id)
        : deps.db.getConversationsByRange(wait.row.id, wait.row.id)[0];
      if (row?.status === 'pending' || row?.status === 'running') continue;
      // Expiration and cancellation can settle a row before its lane sees it
      // again. Diagnostic memory follows the same authoritative row lifetime.
      const expired = wait.type === 'control' && row?.status === 'timeout' && row.last_error === 'ACK_DEADLINE_EXCEEDED';
      const outcome = wait.type === 'control' ? row?.last_error ?? row?.status : row?.status;
      finishWait(wait.row, wait.type, expired ? 'expired' : outcome ?? 'removed');
    }
  }

  async function deliver(row, type) {
    const single = deps.getSessionMode() === 'single';
    const group = single ? 'origin' : row.session_group;
    const escapeId = type === 'conversation' ? stopNoticeEscapeId(row) : null;
    const legacyStopNotice = type === 'control' && row.priority === STOP_NOTICE_PRIORITY;
    const standaloneStopNotice = legacyStopNotice || escapeId !== null;
    const escape = escapeId === null ? null : deps.db.getControlById(escapeId);
    if (escapeId !== null && escape?.status !== 'done') {
      // Only a settled Escape authorizes live delivery. The record remains available at startup.
      if (escape?.status === 'pending' || escape?.status === 'running') deps.db.requeueConversation(row.id);
      else deps.db.expireStopNotice(row.id);
      return { delivered: false, blocked: true };
    }
    const rawBinding = type === 'control' ? row.target_binding : escape?.target_binding;
    const binding = typeof rawBinding === 'string' ? JSON.parse(rawBinding) : rawBinding;
    const expectedSessionId = escapeId === null ? binding?.expectedSessionId : row.session_id ?? binding?.expectedSessionId;
    // Notices queued by beta.1 still carry require_idle.
    const requiresIdle = row.require_idle === 1 && !standaloneStopNotice;
    const continuation=type==='control' && row.content==='Continue' && row.require_idle===1 && binding?.expectedRunId && binding?.expectedSessionId;
    const fields = { session_group: group, [type === 'control' ? 'control_id' : 'conversation_id']: row.id };
    const emit = (event, details = {}) => diagnostic(event, { ...fields, ...details });
    const periodic = groupPeriodic(group, fields);
    let connection, target, runtime, timer, draining = false, queue = Promise.resolve();
    let result = 'blocked', gateCode, gateReason, error, state = { state: 'offline' }, initial = true, sessionId = null, entered = false, pastedAt = null;
    let pasteStarted = false;
    // A control typed into the session as a message (not a key, a slash command or an auto-acknowledged heartbeat) is
    // input the agent works on, delivered like a conversation message.
    let typed = false;
    const bound = () => ({ target, connection });
    function io(action) {
      const work = queue.then(action);
      queue = work.catch(() => {});
      return work;
    }
    async function capture(phase, details) {
      return captureBound({ target, connection }, fields, phase, details);
    }
    async function enter(kind) {
      emit('enter_attempt', { kind });
      await deps.session.sendKeys({ ...bound(), keys: ['Enter'] });
      entered = true; emit('enter_sent', { kind });
    }
    function schedulePeriodic() {
      if (draining || stopped || !periodic.pending || periodic.pending.attempts >= options.periodicMaxAttempts) return;
      timer = setTimeout(() => {
        if (draining || stopped) return;
        io(() => periodic.tick({ eligible: !draining && !stopped, send: async () => {
          await capture('before', { kind: 'periodic' });
          await enter('periodic');
          await sleep(options.verifyWaitMs);
          await capture('after', { kind: 'periodic' });
        } })).finally(schedulePeriodic).catch(() => {});
      }, Math.max(0, options.periodicIntervalMs - (periodicNow() - periodic.pending.lastAt)));
    }
    async function readState() {
      let sample;
      try { sample = await deps.readSessionState(group, { freshnessMs: 5000 }); }
      catch (cause) { emit('state_unavailable', { reason: cause.code ?? cause.message }); return { state: 'offline' }; }
      if (sample?.identity?.runId !== target.runId || sample?.identity?.runtime !== target.runtime ||
          !sample.identity.ready) return { state: 'offline' };
      if (sample.status?.valid) return sample.status.value;
      if (sample.status?.reason === 'stale') {
        emit('state_stale', { sampledAt: sample.status.sampledAt, health: sample.status.lastValue?.health ?? null });
        // Old health is useful, but old idle/activity evidence cannot pace a lane
        // or acknowledge a heartbeat on behalf of the live runtime.
        return { state: 'unknown', health: sample.status.lastValue?.health ?? null };
      }
      if (['missing', 'unparseable'].includes(sample.status?.reason)) return { state: 'unknown' };
      return { state: 'offline' };
    }
    const captureScreen = () => deps.session.captureScreen(bound());
    async function inputState() {
      await revalidate(bound());
      const rawX = await connection.command([C.displayMessage, '-p', '-t', target.paneId, F.cursorX]);
      const cursorX = Number.parseInt(rawX.trim(), 10);
      const readCursorY = async () => {
        await revalidate(bound());
        const rawY = await connection.command([C.displayMessage, '-p', '-t', target.paneId, F.cursorY]);
        return Number.parseInt(rawY.trim(), 10);
      };
      const verdict = await runtime.input.inputState({ cursorX, readCursorY, capture: captureScreen });
      emit('input_check', { verdict });
      return verdict;
    }
    async function verify() {
      await io(() => enter('initial'));
      let disputeRetried = false, lastVerdict;
      for (let attempt = 0; attempt < options.verifyAttempts; attempt++) {
        await sleep(options.verifyWaitMs);
        let verdict = 'indeterminate';
        try {
          verdict = await io(async () => { await capture('after', { kind: 'normal_verify', attempt }); return inputState(); });
        } catch (cause) { if (isIdentityError(cause)) throw cause; }
        lastVerdict = verdict;
        if (verdict === 'empty') return true;
        if (verdict === 'disputed_empty') {
          if (disputeRetried) return true;
          disputeRetried = true;
          await io(() => enter('dispute_retry'));
          continue;
        }
        if (verdict === 'has_content') await io(() => enter('verify_retry'));
        else if (runtime.input.dismissOverlay !== UNSUPPORTED) {
          try {
            await io(async () => {
              const key = runtime.input.dismissOverlay(await captureScreen());
              if (key) await deps.session.sendKeys({ ...bound(), keys: [key] });
            });
          } catch (cause) { if (isIdentityError(cause)) throw cause; }
        }
      }
      return lastVerdict === 'disputed_empty';
    }
    const pacingWait = new AbortController();
    async function waitForPacing(ms) {
      if (stopped || draining) return;
      try { await sleep(ms, pacingWait.signal); }
      catch (error) { if (error.name !== 'AbortError' || !pacingWait.signal.aborted) throw error; }
    }
    async function idleSettlement() {
      // Router stop already blocks the next message. Only this queue pacing
      // wait may be cancelled; paste, Enter and verification still drain.
      if (stopped || draining) return;
      await waitForPacing(options.idleHoldMs);
      const deadline = now() + options.idleWaitMs;
      for (;;) {
        if (stopped || draining) return;
        const current = await readState();
        if (current.state === 'idle' || offline(current.state) || now() >= deadline || stopped) return;
        await waitForPacing(options.idlePollMs);
      }
    }
    const controller = { cancel: () => { draining = true; pacingWait.abort(); clearTimeout(timer); } };
    active.add(controller);
    try {
      // The lane delivers Escape first. Give the runtime time to process the key
      // before resolving the bound target and checking the input for the notice.
      if (standaloneStopNotice) await waitForPacing(STOP_NOTICE_DELAY_MS);
      if (stopped || draining) gateCode = 'delivery_stopped';
      else {
        connection = await open(options.tmux ?? {});
        target = await resolve({ sessionGroup: group, connection });
        initial = false;
        Object.assign(fields, { runId: target.runId, runtime: target.runtime });
        if (binding) {
          if (binding.expectedRunId !== target.runId ||
            ['serverGeneration', 'sessionId', 'paneId'].some(key => binding.tmuxTarget[key] !== target[key]) ||
            (expectedSessionId != null && expectedSessionId !== target.runtimeSessionId)) throw failure('RUNID_MISMATCH');
        }
        if (target.ready) runtime = await find(target.runtime);
        if (!target.ready) { gateCode = 'wait_ready'; }
        else if (!runtime) { gateCode = 'runtime_unknown'; try { deps.alert?.('runtime_unknown', fields); } catch {} }
        else {
        state = await readState();
        const item = { ...row, type };
        const bypass = isBypassState(item);
        const health = deps.readRuntimeHealth(target.runtime);
        const publicHealth = health.missing ? 'ok' : health.unreadable ? 'unavailable' : (health.publicHealth ?? health.health);
        const sessionHealthy = (state.health ?? 'ok') === 'ok';
        const idleRequired = requiresIdle &&
          (state.state !== 'idle' || !(Number.isFinite(state.idle_seconds) && state.idle_seconds >= REQUIRE_IDLE_MIN_SECONDS));
        const deliveryBlocked = (!bypass && (offline(state.state) || !sessionHealthy || publicHealth !== 'ok')) || idleRequired;
        let verdict = !runtime.input.requireEmptyBeforePaste || isKeystrokeControl(item) ? 'empty' : await inputState();
        if (verdict === 'indeterminate' && !deliveryBlocked && state.state === 'idle' && sessionHealthy &&
            publicHealth === 'ok' && typeof runtime.input.dismissBeforePaste === 'function') {
          const dismissed = await io(async () => {
            const key = runtime.input.dismissBeforePaste(await captureScreen());
            if (!key) return false;
            await deps.session.sendKeys({ ...bound(), keys: [key] });
            return true;
          });
          if (dismissed) {
            await sleep(options.verifyWaitMs);
            verdict = await inputState();
          }
        }
        const inputReady = verdict === 'empty';
        if (!inputReady || deliveryBlocked) {
          gateCode = !inputReady ? 'input_not_empty' : !bypass && offline(state.state) ? 'session_offline'
            : !bypass && !sessionHealthy ? 'session_unhealthy'
            : !bypass && publicHealth !== 'ok' ? 'runtime_unavailable' : 'require_idle';
          gateReason = gateCode === 'session_unhealthy' ? `session_${state.health}`
            : gateCode === 'runtime_unavailable' ? `runtime_${publicHealth}` : gateCode;
        } else {
          finishWait(row, type, 'resumed', { ...fields });
          const rawContent = row.content || '';
          const content = legacyStopNotice && !rawContent.startsWith('[')
            ? STOP_NOTICE_PREFIX + rawContent : rawContent;
          if (bypass && shouldAutoAckHeartbeat({ item, agentState: { state: state.state, healthy: !offline(state.state) }, procState: state.proc,
            confirmedActive: state.active_tools > 0 && Number.isFinite(state.last_api_activity) && now() / 1000 - state.last_api_activity < 60 })) {
            result = 'ack';
          } else if (isKeystrokeControl(item)) {
            periodic.reset('keystroke');
            await io(() => deps.session.sendKeys({ ...bound(), keys: [parseKeystrokeKey(content)] }));
            result = 'ack';
          } else {
            if (type === 'control' && content.startsWith('/')) periodic.reset('slash_control');
            const notice = type === 'conversation' && !standaloneStopNotice ? queueNotice(row, now()) : '';
            let sanitized;
            const clearSource = runtime.switch.clearFiresSessionStart === false
              && type === 'control' && !standaloneStopNotice && content === runtime.switch.command;
            if (clearSource) {
              await revalidate(bound());
              const directory = groupRunDir(group ?? 'origin');
              await fs.mkdir(directory, { recursive: true });
              await fs.writeFile(path.join(directory, runtime.switch.clearSourceMarker), JSON.stringify({ runId: target.runId, source: 'clear' }), { mode: 0o600 });
            }
            await io(async () => {
              if(continuation && deps.db.getControlById(row.id)?.status!=='running')throw failure('CONTROL_NOT_ACTIVE');
              const message = type === 'conversation'
                ? deps.formatConversation(row, { pasteCharThreshold: runtime.input.pasteCharThreshold,
                  notice })
                : content.startsWith('/') || continuation || standaloneStopNotice ? content : `Meanwhile, ${content}`;
              sanitized = sanitizeMessage(message);
              pasteStarted = true;
              return deps.session.sendText({ ...bound(), runtime: target.runtime, text: sanitized, bracketedPaste: BRACKETED_PASTE_ENABLED });
            });
            pastedAt = now();
            // Record successful text input even while Enter verification is still pending.
            if (!standaloneStopNotice) {
              try { deps.db.recordInputAfterEscape?.(group); }
              catch (cause) { emit('escape_input_record_failed', { reason: cause.code ?? cause.message }); }
            }
            try { Promise.resolve(deps.notifyDelivered({
              ...(type === 'conversation' ? { conversationId: row.id, channel: row.channel } : { controlId: row.id }),
              sessionGroup: group, runId: target.runId, runtime: target.runtime, pastedAt })).catch(() => {}); } catch {}
            if (type === 'conversation' || !content.startsWith('/')) {
              const entry = periodicGroups.get(group);
              if (entry) entry.fields = fields;
              periodic.arm(row.id, type);
            }
            await sleep(getDeliveryDelay(Buffer.byteLength(sanitized, 'utf8')));
            let verified;
            try { verified = await verify(); }
            catch (cause) {
              // Exact lifecycle commands may remove their own pane after Enter.
              // A replacement server/run is never accepted as shutdown.
              if (isExitLifecycleControl(item, target.runtime) && entered && cause.code === 'TARGET_GONE') verified = true;
              else throw cause;
            }
            if (!verified) {
              const after = await readState();
              if (type === 'conversation' || ((after.proc?.alive === false || offline(after.state)) &&
                !(isExitLifecycleControl(item, target.runtime)))) throw failure('ENTER_UNVERIFIED');
            }
            if (clearSource) {
              // The first message after this switch fires SessionStart, so
              // send the same internal sentinel as launch.
              await io(() => deps.session.sendText({ ...bound(), runtime: target.runtime, text: buildKickPrompt(), bracketedPaste: BRACKETED_PASTE_ENABLED }));
              await sleep(getDeliveryDelay(Buffer.byteLength(buildKickPrompt(), 'utf8')));
              if (!await verify()) throw failure('ENTER_UNVERIFIED');
            }
            schedulePeriodic();
            result = type === 'conversation' ? 'delivered' : !standaloneStopNotice && content.includes('---- ack via:') ? 'submitted' : 'ack';
            typed = type === 'control' && !content.startsWith('/');
            if (requiresIdle) await idleSettlement();
            else if (notice) await waitForPacing(options.idleHoldMs);
          }
        }
        }
      }
    } catch (cause) { error = cause; }
    finally {
      controller.cancel();
      await queue;
      try { await connection?.close(); } catch (cause) { error ??= cause; }
      active.delete(controller);
    }
    // No bound I/O may run beyond this point. A DB error propagates rather than
    // entering another transition and risking a replay of a successful paste.
    if (error) {
      const code = error.code ?? 'ENTER_UNVERIFIED';
      emit('delivery_failed', { reason: code });
      if(code==='CONTROL_NOT_ACTIVE')return {delivered:false,blocked:true,state:state.state};
      if (isIdentityError(code) || (initial && code === 'TMUX_UNAVAILABLE')) {
        if (type === 'control' && row.target_binding != null && isIdentityError(code)) deps.db.failStaleTargetControl(row.id);
        else if (type === 'control') deps.db.requeueControl(row.id, code);
        else if (standaloneStopNotice && isIdentityError(code)) deps.db.expireStopNotice(row.id);
        else deps.db.requeueConversation(row.id);
      } else if (type === 'control') deps.db.retryOrFailControl(row.id, code, CONTROL_MAX_RETRIES);
      else if (!pasteStarted && !standaloneStopNotice) {
        const requeued = deps.db.requeueConversation(row.id);
        return { delivered: false, blocked: true, state: state.state,
          ...(requeued ? { retryBeforePaste: { runtime: target?.runtime, code: error.code ?? 'unknown' } } : {}) };
      } else {
        const reason = code === 'ENTER_UNVERIFIED' ? 'delivery_unverified' : 'delivery_failed';
        const transition = deps.db.failDelivery(row.id, { maxRetries: MAX_RETRIES, reason });
        if (!standaloneStopNotice && transition.changed && transition.status === 'failed') deps.sendFailureAlert?.(row, reason);
        if (!transition.changed) emit('conditional_write_lost', { operation: 'failDelivery' });
        else if (!standaloneStopNotice && transition.status === 'failed' && code === 'ENTER_UNVERIFIED' && pastedAt !== null) {
          try { Promise.resolve(deps.notifyDeliveryFailed?.({ conversationId: row.id, sessionGroup: group,
            runId: target.runId, sessionId: target.runtimeSessionId, runtime: target.runtime, pastedAt })).catch(() => {}); } catch {}
        }
        else if (transition.status === 'pending') await sleep(options.retryBaseMs * 2 ** (transition.retryCount - 1));
      }
      return { delivered: false, blocked: true, state: state.state };
    }
    if (result === 'blocked') {
      if (type === 'control') deps.db.requeueControl(row.id);
      else deps.db.requeueConversation(row.id);
      defer(row, type, gateCode, gateReason ?? gateCode, { ...fields });
    } else if (result === 'delivered' || typed) {
      if (result === 'ack') deps.db.ackControl(row.id);
      // The body is already verified. Missing final identity only affects attribution.
      try {
        const current = await deps.readCurrentSession(group);
        if (current?.runId === target.runId && typeof current.sessionId === 'string' && current.sessionId) sessionId = current.sessionId;
        else emit('delivery_identity_lost', { reason: current && current.runId !== target.runId ? 'run_mismatch' : 'missing' });
      } catch {
        emit('delivery_identity_lost', { reason: 'read_failed' });
      }
      // A message that waits for the session to be idle is recorded long after it was typed in: the record carries when.
      if (type === 'control') emit('deliver', { sessionId, pasted_at: pastedAt });
      else if (!deps.db.markDelivered(row.id, { sessionId, ...(single ? { sessionGroup: 'origin' } : {}) })) emit('mark_delivered_stale', { sessionId });
      else emit('deliver', { sessionId, pasted_at: pastedAt });
    } else if (result === 'ack') deps.db.ackControl(row.id);
    return { delivered: result !== 'blocked', blocked: result === 'blocked', state: state.state };
  }
  const tasks = new Set();
  function run(row, type) {
    const task = deliver(row, type); tasks.add(task);
    task.finally(() => tasks.delete(task)).catch(() => {});
    return task;
  }
  return { canAttempt, finishWait, sweepWaits, clearPeriodicEnter,
    maybePeriodicEnter(group) {
      const task = supplement(group); tasks.add(task);
      task.finally(() => tasks.delete(task)).catch(() => {}); return task;
    },
    deliverConversation: row => run(row, 'conversation'), deliverControl: row => run(row, 'control'),
    async stop() { stopped = true; for (const controller of active) controller.cancel(); await Promise.allSettled([...tasks]);
      for (const group of periodicGroups.keys()) clearPeriodicEnter(group); waits.clear(); } };
}
