import { dataError, requireGroup, parseSessionGroup } from './c4-session-group.js';
import { normalizeTargetBinding } from './c4-target-binding.js';
import { fileURLToPath } from 'node:url';
// Reserved priority for inbound Stop notices and legacy Stop controls.
export const STOP_NOTICE_PRIORITY = -1;
export const STOP_ESCAPE_PRIORITY = -2;
export const ESCAPE_DEDUP_SECONDS = 5;
const ESCAPE_CONTENT = '[KEYSTROKE]Escape';
const STOP_NOTICE_ACTION_PREFIX = 'stop-notice:';

export function controlFunctions({ read, write, get, all, run, seconds, baseline, applyStart, queued, insert: insertConversation }) {
  const fenceColumns = 'session_group AS sessionGroup,reason,run_id AS runId,created_at AS createdAt';
  const unfenced = `NOT EXISTS(SELECT 1 FROM drain_fences WHERE session_group=control_queue.session_group OR session_group='*'
    OR (session_group='origin' AND control_queue.session_group IS NULL AND control_queue.priority=${STOP_ESCAPE_PRIORITY}))`;
  function target(value, { allowKeepOrigin = false } = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw dataError('INVALID_ARGS', 'Choose exactly one control target');
    const keys = Object.keys(value);
    const hasKeepOrigin = Object.hasOwn(value, 'keepOrigin');
    if (hasKeepOrigin && (!allowKeepOrigin || value.allSessionGroups !== true || value.keepOrigin !== true)) throw dataError('INVALID_ARGS', 'Invalid Origin preservation option');
    if (keys.length !== (hasKeepOrigin ? 2 : 1)) throw dataError('INVALID_ARGS', 'Choose exactly one control target');
    if (value.machine === true) return { sql: 'session_group IS NULL', args: [] };
    if (value.allSessionGroups === true) {
      let sql = 'session_group IS NOT NULL';
      if (value.keepOrigin) sql += " AND session_group<>'origin'";
      return { sql, args: [] };
    }
    requireGroup(value.sessionGroup); return { sql: 'session_group=?', args: [value.sessionGroup] };
  }
  const endingColumns = 'session_group AS sessionGroup,run_id AS runId,reason,ended_at AS endedAt,continuation_pending AS continuationPending';
  const slotColumns = 'session_group AS sessionGroup,run_id AS runId,state,held_until AS heldUntil,created_at AS createdAt';
  const runColumns = `session_group AS sessionGroup,run_id AS runId,created_at AS createdAt,phase,
    launcher_boot_id AS bootId,launcher_pid AS pid,launcher_started_at AS startedAt,
    launch_runtime AS runtime,launch_runtime_source AS runtimeSource,launch_mode AS mode,
    launch_model AS model,launch_effort AS effort`;
  const runFields = 'phase,launcher_boot_id,launcher_pid,launcher_started_at,launch_runtime,launch_runtime_source,launch_mode,launch_model,launch_effort';
  const launchingFields = ({ launcher, launchConfig, runtimeSource }) => [
    launchConfig ? 'launching' : null, launcher?.bootId ?? null, launcher?.pid ?? null, launcher?.startedAt ?? null,
    launchConfig?.runtime ?? null, runtimeSource ?? null, launchConfig?.mode ?? null,
    launchConfig?.model ?? null, launchConfig?.effort ?? null,
  ];
  const runTable = group => group === 'origin' ? 'origin_run' : 'slot_occupancy';
  const running = group => group === 'origin' ? '' : " AND state='running'";
  function slotGroup(group) {
    requireGroup(group);
    if (group === 'origin') throw dataError('INVALID_ARGS', 'Origin does not occupy a pool slot');
  }
  function slotOptions(value, keys) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw dataError('INVALID_ARGS', 'Invalid slot options');
  }
  function slotRun(runId) {
    if (typeof runId !== 'string' || !runId.trim()) throw dataError('INVALID_ARGS', 'Invalid slot run identity');
  }
  function multiSlots() {
    if (baseline().sessionMode !== 'multi') throw dataError('INVALID_ARGS', 'Pool slots require multi mode');
  }
  // createdAt: the caller's own reading of now (Unix seconds) when it derived ackDeadlineAt or availableAt from it,
  // so the stored window is exactly the requested number of seconds; otherwise the store reads the clock.
  function insert(c, content, { sessionGroup = null, targetBinding = null, priority = 3, requireIdle = false, bypassState = false, ackDeadlineAt = null, availableAt = null, appendAckSuffix = true, createdAt = null, rawContent = content } = {}) {
    const current = createdAt ?? seconds();
    const open = get(c, "SELECT 1 FROM mode_transitions WHERE phase<>'complete'");
    if (sessionGroup === null) {
      let config; try { config = baseline(); } catch (cause) { throw dataError('CONTROL_TARGET_REQUIRED', 'A control target is required when configuration cannot be read', { cause }); }
      if (open || config.keyPresent || config.sessionMode !== 'single') throw dataError('CONTROL_TARGET_REQUIRED', 'A control target is required after migration or during transition');
    } else requireGroup(sessionGroup);
    if (sessionGroup !== null && (appendAckSuffix || priority !== STOP_NOTICE_PRIORITY && / ---- ack via:/.test(content)) && ackDeadlineAt === null) throw dataError('ACK_DEADLINE_REQUIRED', 'Targeted acknowledged controls require a deadline');
    const binding = normalizeTargetBinding(targetBinding);
    const superseded = priority === STOP_NOTICE_PRIORITY ? 0 : run(c, `UPDATE control_queue
      SET status='superseded',updated_at=?,last_error=NULL
      WHERE status='pending' AND raw_content=? AND session_group IS ? AND target_binding IS ?
        AND priority<>? AND (priority<>? OR priority=?)`,
    current, rawContent, sessionGroup, binding, STOP_NOTICE_PRIORITY, STOP_ESCAPE_PRIORITY, priority).changes;
    const id = Number(run(c, `INSERT INTO control_queue(raw_content,content,priority,require_idle,bypass_state,ack_deadline_at,status,retry_count,available_at,last_error,created_at,updated_at,session_group,target_binding) VALUES(?,?,?,?,?,?,'pending',0,?,NULL,?,?,?,?)`, rawContent, content, priority, requireIdle ? 1 : 0, bypassState ? 1 : 0, ackDeadlineAt, availableAt, current, current, sessionGroup, binding).lastInsertRowid);
    if (appendAckSuffix) run(c, 'UPDATE control_queue SET content=? WHERE id=?', `${content} ---- ack via: node ${fileURLToPath(new URL('./c4-control.js', import.meta.url))} ack --id ${id}`, id);
    if (sessionGroup !== null) {
      const queuedAt = seconds();
      if ((availableAt === null || availableAt <= queuedAt) && (ackDeadlineAt === null || ackDeadlineAt >= queuedAt)) queued(sessionGroup);
    }
    return { ...get(c, 'SELECT * FROM control_queue WHERE id=?', id), superseded_count: superseded };
  }
  function queueBoundInterrupt(c, group, { targetBinding, notice, deduplicate = false }) {
    const options = { sessionGroup: group, appendAckSuffix: false };
    const current = seconds();
    const binding = JSON.parse(normalizeTargetBinding(targetBinding));
    const escapeGroup = baseline().keyPresent ? group : null;
    const existing = deduplicate && get(c, `SELECT * FROM control_queue
      WHERE session_group IS ? AND raw_content=?
        AND json_extract(target_binding,'$.expectedRunId')=?
        AND json_extract(target_binding,'$.tmuxTarget.serverGeneration')=?
        AND json_extract(target_binding,'$.tmuxTarget.sessionId')=?
        AND json_extract(target_binding,'$.tmuxTarget.paneId')=?
        AND (json_extract(target_binding,'$.expectedSessionId') IS NULL
          OR ? IS NULL OR json_extract(target_binding,'$.expectedSessionId')=?)
        AND ((status IN ('pending','running') AND (ack_deadline_at IS NULL OR ack_deadline_at>=?))
          OR (status='done' AND escape_input_followed=0 AND updated_at>?))
      ORDER BY (status IN ('pending','running')) DESC,id DESC LIMIT 1`,
    escapeGroup, ESCAPE_CONTENT, binding.expectedRunId,
    binding.tmuxTarget.serverGeneration, binding.tmuxTarget.sessionId, binding.tmuxTarget.paneId,
    binding.expectedSessionId ?? null, binding.expectedSessionId ?? null, current, current - ESCAPE_DEDUP_SECONDS);
    const escape = existing || insert(c, ESCAPE_CONTENT, {
      ...options, sessionGroup: escapeGroup, targetBinding: binding, priority: STOP_ESCAPE_PRIORITY, bypassState: true,
    });
    if (existing?.status === 'pending' && existing.priority !== STOP_ESCAPE_PRIORITY) {
      run(c, 'UPDATE control_queue SET priority=? WHERE id=?', STOP_ESCAPE_PRIORITY, existing.id);
      queued(group);
    }
    const deliveryAction = STOP_NOTICE_ACTION_PREFIX + escape.id;
    if (notice !== undefined && !get(c, `SELECT 1 FROM conversations
      WHERE session_group=? AND delivery_action=? AND status<>'cancelled'`, group, deliveryAction)) {
      const content = notice.startsWith('[') ? notice : '[System note] ' + notice;
      insertConversation(c, 'in', 'system', '', content, group, {
        deliveryAction, priority: STOP_NOTICE_PRIORITY,
      });
    }
    return { id: escape.id, supersededCount: escape.superseded_count ?? 0,
      ...(escape.target_binding ? { targetBinding: JSON.parse(escape.target_binding) } : {}) };
  }
  function clear(c, group, { expectedReason, expectedRunId } = {}, conditional = false) {
    requireGroup(group, { global: true });
    const row = get(c, 'SELECT * FROM drain_fences WHERE session_group=?', group);
    if (conditional && (!row || row.reason !== expectedReason || row.run_id !== expectedRunId)) throw dataError('FENCE_MISMATCH', 'Fence identity does not match');
    if (!row) return;
    if (row.reason === 'delete') throw dataError('FENCE_MISMATCH', 'Deletion fences are released only by finalization');
    if (row.reason === 'manual_restart' || expectedReason === 'manual_restart') {
      if (expectedReason !== 'manual_restart' || !expectedRunId || row.reason !== expectedReason || row.run_id !== expectedRunId) throw dataError('FENCE_MISMATCH', 'Manual restart fence identity does not match');
    } else if (group === '*') throw dataError('FENCE_INVALID', 'Transition fences are removed only on completion');
    run(c, 'DELETE FROM drain_fences WHERE session_group=?', group);
  }
  return {
    queueBoundInterruptInTransaction: queueBoundInterrupt,
    queueBoundInterrupt: (group, options) => write(c => queueBoundInterrupt(c, group, options)),
    recordInputAfterEscape: group => write(c => {
      run(c, `UPDATE control_queue SET escape_input_followed=1
        WHERE (session_group=? OR (?='origin' AND session_group IS NULL)) AND raw_content=? AND status='done'
          AND escape_input_followed=0 AND updated_at>?`, group, group, ESCAPE_CONTENT, seconds() - ESCAPE_DEDUP_SECONDS);
    }),
    insertControl: (content, options) => write(c => insert(c, content, options)),
    recordRunEnd: (sessionGroup, options = {}) => write(c => {
      requireGroup(sessionGroup);
      if (!options || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).some(key => !['runId', 'reason', 'clearFence', 'skipContinuation'].includes(key))) throw dataError('INVALID_ARGS', 'Invalid run ending options');
      const { runId, reason, clearFence = false, skipContinuation = false } = options;
      if (typeof runId !== 'string' || !runId.trim() || !['ttl', 'evict', 'release', 'upgrade', 'auth', 'model_config', 'mode_switch', 'manual_restart', 'unexpected', 'delete'].includes(reason)) throw dataError('INVALID_ARGS', 'Invalid run ending identity or reason');
      if (typeof skipContinuation !== 'boolean' || skipContinuation && (reason !== 'upgrade' || sessionGroup === 'origin')) throw dataError('INVALID_ARGS', 'Only a non-Origin upgrade can skip continuation');
      if (typeof clearFence !== 'boolean' && (!clearFence || typeof clearFence !== 'object' || Array.isArray(clearFence) || Object.keys(clearFence).some(key => !['expectedReason', 'expectedRunId'].includes(key)) || typeof clearFence.expectedReason !== 'string' || typeof clearFence.expectedRunId !== 'string' || !clearFence.expectedRunId)) throw dataError('INVALID_ARGS', 'Invalid fence condition');
      const config = baseline();
      if (!config.keyPresent || (config.sessionMode === 'single' && sessionGroup !== 'origin')) throw dataError('INVALID_ARGS', 'Run endings require an active migrated session scope');
      const previous = get(c, 'SELECT * FROM run_endings WHERE session_group=?', sessionGroup);
      const recorded = previous?.run_id !== runId;
      if (recorded) {
        const current = seconds();
        const open = get(c, "SELECT 1 FROM mode_transitions WHERE phase<>'complete'");
        const resident = reason === 'upgrade' && sessionGroup !== 'origin' && get(c,
          'SELECT evict_exempt, ttl_exempt FROM slot_occupancy WHERE session_group=? AND run_id=?', sessionGroup, runId);
        // Pending work is hidden from the Router by the drain fence. Check it here
        // so arrivals that race with the stop still get the normal continuation.
        const skip = skipContinuation && !resident?.evict_exempt && !resident?.ttl_exempt && !get(c,
          "SELECT 1 FROM conversations WHERE session_group=? AND direction='in' AND status IN ('pending','running') LIMIT 1", sessionGroup);
        const continuationPending = !open && !skip && (['upgrade', 'auth', 'model_config', 'unexpected'].includes(reason) || (reason === 'manual_restart' && sessionGroup !== 'origin')) ? 1 : 0;
        const evictExempt = continuationPending ? resident?.evict_exempt ?? 0 : 0;
        const ttlExempt = continuationPending ? resident?.ttl_exempt ?? 0 : 0;
        run(c, `INSERT INTO run_endings(session_group,run_id,reason,ended_at,continuation_pending,evict_exempt,ttl_exempt)
          VALUES(?,?,?,?,?,?,?) ON CONFLICT(session_group) DO UPDATE SET run_id=excluded.run_id,reason=excluded.reason,
          ended_at=excluded.ended_at,continuation_pending=excluded.continuation_pending,
          evict_exempt=excluded.evict_exempt,ttl_exempt=excluded.ttl_exempt`, sessionGroup, runId, reason, current, continuationPending, evictExempt, ttlExempt);
        if (skip || ['ttl', 'evict', 'release'].includes(reason)) run(c, 'DELETE FROM slot_occupancy WHERE session_group=? AND run_id=?', sessionGroup, runId);
        else run(c, "UPDATE slot_occupancy SET state='held',held_until=? WHERE session_group=? AND run_id=? AND state='running'", current + 120, sessionGroup, runId);
      }
      if (sessionGroup === 'origin') run(c, 'DELETE FROM origin_run WHERE run_id=?', runId);
      if (clearFence && reason !== 'delete') clear(c, sessionGroup, clearFence === true ? {} : clearFence, clearFence !== true);
      return { recorded };
    }),
    takeSlot: (sessionGroup, options) => write(c => {
      slotGroup(sessionGroup); slotOptions(options, ['runId', 'k', 'launcher', 'launchConfig', 'runtimeSource']);
      const { runId, k } = options; slotRun(runId);
      if (!Number.isSafeInteger(k) || k < 1) throw dataError('INVALID_ARGS', 'Slot capacity must be a positive integer');
      multiSlots();
      if (get(c, "SELECT 1 FROM drain_fences WHERE session_group=? AND reason='delete'", sessionGroup)) {
        return { taken: false, reason: 'fenced' };
      }
      const fields = launchingFields(options);
      const current = seconds();
      run(c, "DELETE FROM slot_occupancy WHERE state='held' AND held_until<=?", current);
      const prior = get(c, `SELECT ${slotColumns},evict_exempt AS evictExempt,ttl_exempt AS ttlExempt FROM slot_occupancy WHERE session_group=?`, sessionGroup);
      if (prior?.state === 'running') return { taken: false, reason: 'own_running' };
      const pending = get(c, 'SELECT evict_exempt,ttl_exempt FROM run_endings WHERE session_group=? AND continuation_pending=1', sessionGroup);
      const pendingExemption = pending?.evict_exempt ?? 0, pendingTtlExemption = pending?.ttl_exempt ?? 0;
      if (prior) {
        run(c, `UPDATE slot_occupancy SET run_id=?,state='running',held_until=NULL,created_at=?,evict_exempt=max(evict_exempt,?),ttl_exempt=max(ttl_exempt,?),(${runFields})=(?,?,?,?,?,?,?,?,?) WHERE session_group=?`, runId, current, pendingExemption, pendingTtlExemption, ...fields, sessionGroup);
        return { taken: true, prior };
      }
      if (get(c, 'SELECT count(*) AS count FROM slot_occupancy').count >= k) return { taken: false, reason: 'full' };
      run(c, `INSERT INTO slot_occupancy(session_group,run_id,state,held_until,created_at,evict_exempt,ttl_exempt,${runFields})
        VALUES(?,?,'running',NULL,?,?,?,?,?,?,?,?,?,?,?,?)`, sessionGroup, runId, current, pendingExemption, pendingTtlExemption, ...fields);
      return { taken: true, prior: null };
    }),
    releaseSlot: (sessionGroup, options) => write(c => {
      slotGroup(sessionGroup); slotOptions(options, ['runId', 'prior']);
      const { runId, prior } = options; slotRun(runId); multiSlots();
      if (prior !== null) {
        slotOptions(prior, ['sessionGroup', 'runId', 'state', 'heldUntil', 'createdAt', 'evictExempt', 'ttlExempt']);
        slotRun(prior.runId);
        if (prior.sessionGroup !== sessionGroup || prior.state !== 'held' || !Number.isSafeInteger(prior.heldUntil) || !Number.isSafeInteger(prior.createdAt) || [prior.evictExempt, prior.ttlExempt].some(value => value !== undefined && ![0, 1].includes(value))) throw dataError('INVALID_ARGS', 'Invalid prior held slot');
        return { released: run(c, "UPDATE slot_occupancy SET run_id=?,state='held',phase=NULL,held_until=?,created_at=?,evict_exempt=coalesce(?,evict_exempt),ttl_exempt=coalesce(?,ttl_exempt) WHERE session_group=? AND run_id=? AND state='running'", prior.runId, prior.heldUntil, prior.createdAt, prior.evictExempt ?? null, prior.ttlExempt ?? null, sessionGroup, runId).changes > 0 };
      }
      return { released: run(c, "DELETE FROM slot_occupancy WHERE session_group=? AND run_id=? AND state='running'", sessionGroup, runId).changes > 0 };
    }),
    claimOriginRun: options => write(c => {
      const { runId } = options;
      slotRun(runId);
      const row = run(c, `INSERT INTO origin_run(session_group,run_id,created_at,${runFields})
        VALUES('origin',?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(session_group) DO NOTHING`, runId, seconds(), ...launchingFields(options));
      return { taken: row.changes > 0 };
    }),
    releaseOriginRun: runId => write(c => run(c, 'DELETE FROM origin_run WHERE run_id=?', runId).changes > 0),
    settleRun: (group, runId) => write(c => {
      requireGroup(group); slotRun(runId);
      return run(c, `UPDATE ${runTable(group)} SET phase='settled'
        WHERE session_group=? AND run_id=? AND phase='launching'${running(group)}`, group, runId).changes > 0;
    }),
    listSessionRuns: () => read(c => all(c, `SELECT ${runColumns} FROM slot_occupancy WHERE state='running' AND phase IS NOT NULL
      UNION ALL SELECT ${runColumns} FROM origin_run`)),
    adoptSlot: (sessionGroup, options) => write(c => {
      slotGroup(sessionGroup); slotOptions(options, ['runId']);
      const { runId } = options; slotRun(runId); multiSlots();
      if (get(c, "SELECT 1 FROM drain_fences WHERE session_group=? AND reason='delete'", sessionGroup)) return { adopted: false, reason: 'fenced' };
      // A completed deletion removes run_endings. Its audit still identifies
      // the ended run, including when an older Router observation arrives late.
      if (get(c, "SELECT 1 FROM group_deletion_audit WHERE session_group=? AND run_id=? AND status='done'", sessionGroup, runId)) return { adopted: false, reason: 'ended' };
      if (get(c, 'SELECT run_id FROM run_endings WHERE session_group=?', sessionGroup)?.run_id === runId) return { adopted: false, reason: 'ended' };
      const prior = get(c, 'SELECT run_id,state,phase FROM slot_occupancy WHERE session_group=?', sessionGroup);
      if (prior?.run_id === runId && prior.state === 'running') return { adopted: false, reason: 'already' };
      if (prior?.state === 'running' && prior.phase === 'launching') return { adopted: false, reason: 'launching' };
      run(c, `INSERT INTO slot_occupancy(session_group,run_id,state,held_until,created_at,phase)
        VALUES(?,?,'running',NULL,?,'settled') ON CONFLICT(session_group) DO UPDATE SET
        run_id=excluded.run_id,state='running',held_until=NULL,created_at=excluded.created_at,phase='settled',
        launcher_boot_id=NULL,launcher_pid=NULL,launcher_started_at=NULL,launch_runtime=NULL,
        launch_runtime_source=NULL,launch_mode=NULL,launch_model=NULL,launch_effort=NULL`, sessionGroup, runId, seconds());
      return { adopted: true };
    }),
    listSlotOccupancy: () => read(c => all(c, `SELECT ${slotColumns},evict_exempt AS evictExempt,ttl_exempt AS ttlExempt FROM slot_occupancy WHERE state='running' OR held_until>? ORDER BY session_group COLLATE BINARY`, seconds())
      .map(row => ({ ...row, evictExempt: row.evictExempt === 1, ttlExempt: row.ttlExempt === 1 }))),
    // The mark lives on the occupancy row: a run that takes over a held row keeps it,
    // and every path that deletes the row (ttl, evict, release, deletion, held expiry) clears it.
    markSlotEvictExempt: (sessionGroup, options) => write(c => {
      slotGroup(sessionGroup); slotOptions(options, ['runId']);
      const { runId } = options; slotRun(runId); multiSlots();
      return { marked: run(c, "UPDATE slot_occupancy SET evict_exempt=1 WHERE session_group=? AND run_id=? AND state='running'", sessionGroup, runId).changes > 0 };
    }),
    clearSlotEvictExempt: sessionGroup => write(c => {
      slotGroup(sessionGroup);
      return get(c, "UPDATE slot_occupancy SET evict_exempt=0 WHERE session_group=? AND state='running' RETURNING run_id AS runId", sessionGroup) ?? null;
    }),
    // The idle-TTL exemption lives on the same row with the same lifetime; it does not affect capacity
    // eviction or memory-pressure reclaim, and the eviction exemption does not affect idle TTL.
    markSlotTtlExempt: (sessionGroup, options) => write(c => {
      slotGroup(sessionGroup); slotOptions(options, ['runId']);
      const { runId } = options; slotRun(runId); multiSlots();
      return { marked: run(c, "UPDATE slot_occupancy SET ttl_exempt=1 WHERE session_group=? AND run_id=? AND state='running'", sessionGroup, runId).changes > 0 };
    }),
    clearSlotTtlExempt: sessionGroup => write(c => {
      slotGroup(sessionGroup);
      return get(c, "UPDATE slot_occupancy SET ttl_exempt=0 WHERE session_group=? AND state='running' RETURNING run_id AS runId", sessionGroup) ?? null;
    }),
    pruneSlots: options => write(c => {
      slotOptions(options, ['orphans', 'minAgeSeconds']);
      const { orphans, minAgeSeconds } = options;
      if (!Array.isArray(orphans) || !Number.isSafeInteger(minAgeSeconds) || minAgeSeconds < 0) throw dataError('INVALID_ARGS', 'Invalid slot pruning options');
      for (const row of orphans) {
        slotOptions(row, ['sessionGroup', 'runId', 'phase', 'bootId', 'pid', 'startedAt']);
        requireGroup(row.sessionGroup); slotRun(row.runId);
      }
      if (!baseline().keyPresent) throw dataError('INVALID_ARGS', 'Slot pruning requires an active migrated session scope');
      const current = seconds();
      const deletedHeld = run(c, "DELETE FROM slot_occupancy WHERE state='held' AND held_until<=?", current).changes;
      const deletedOrphans = [];
      for (const { sessionGroup, runId, phase, bootId, pid, startedAt } of orphans) {
        const launch = phase === 'launching';
        const phaseGuard = launch
          ? "phase='launching' AND launcher_boot_id IS ? AND launcher_pid IS ? AND launcher_started_at IS ?"
          : "(phase IS NULL OR phase='settled')";
        if (run(c, `DELETE FROM ${runTable(sessionGroup)} WHERE session_group=? AND run_id=?
          ${running(sessionGroup)} AND created_at<=? AND ${phaseGuard}`, sessionGroup, runId,
          current - minAgeSeconds, ...(launch ? [bootId, pid, startedAt] : [])).changes) {
          deletedOrphans.push({ sessionGroup, runId });
        }
      }
      return { deletedHeld, deletedOrphans };
    }),
    listRunEndings: sessionGroups => {
      if (!Array.isArray(sessionGroups) || sessionGroups.length === 0) throw dataError('INVALID_ARGS', 'sessionGroups must be a nonempty array');
      for (const group of sessionGroups) requireGroup(group);
      return read(c => all(c, `SELECT ${endingColumns} FROM run_endings WHERE session_group IN (${sessionGroups.map(() => '?').join(',')}) ORDER BY session_group COLLATE BINARY`, ...sessionGroups));
    },
    listPendingContinuations: () => read(c => all(c, "SELECT session_group AS sessionGroup,ended_at AS endedAt FROM run_endings WHERE continuation_pending=1 AND session_group<>'origin' ORDER BY ended_at,session_group COLLATE BINARY")),
    clearContinuation: (sessionGroup, options) => write(c => {
      requireGroup(sessionGroup); slotOptions(options, ['runId']);
      const { runId } = options; slotRun(runId);
      const config = baseline();
      if (!config.keyPresent || (config.sessionMode === 'single' && sessionGroup !== 'origin')) throw dataError('INVALID_ARGS', 'Continuations require an active migrated session scope');
      // The start may have been admitted after the Router took the slot.
      run(c, `UPDATE slot_occupancy SET evict_exempt=1 WHERE session_group=? AND run_id=? AND state='running'
        AND EXISTS (SELECT 1 FROM run_endings WHERE session_group=? AND continuation_pending=1 AND evict_exempt=1 AND run_id<>?)`,
        sessionGroup, runId, sessionGroup, runId);
      run(c, `UPDATE slot_occupancy SET ttl_exempt=1 WHERE session_group=? AND run_id=? AND state='running'
        AND EXISTS (SELECT 1 FROM run_endings WHERE session_group=? AND continuation_pending=1 AND ttl_exempt=1 AND run_id<>?)`,
        sessionGroup, runId, sessionGroup, runId);
      return { cleared: run(c, 'UPDATE run_endings SET continuation_pending=0,evict_exempt=0,ttl_exempt=0 WHERE session_group=? AND continuation_pending=1 AND run_id<>?', sessionGroup, runId).changes > 0 };
    }),
    // A requested start reuses the continuation marker, so the Router starts the group like any
    // other continuation. An existing ending keeps its run identity and reason.
    markGroupStart: (sessionGroup, options) => write(c => {
      slotGroup(sessionGroup); slotOptions(options, ['requestId', 'config', 'evictExempt', 'ttlExempt']);
      const { requestId, config, evictExempt = false, ttlExempt = false } = options; slotRun(requestId);
      if (typeof evictExempt !== 'boolean') throw dataError('INVALID_ARGS', 'Invalid eviction exemption');
      if (typeof ttlExempt !== 'boolean') throw dataError('INVALID_ARGS', 'Invalid idle TTL exemption');
      if (baseline().sessionMode !== 'multi') throw dataError('not_multi', 'Group starts require multi mode');
      if (get(c, "SELECT 1 FROM mode_transitions WHERE phase<>'complete'") ||
          get(c, "SELECT 1 FROM drain_fences WHERE session_group='*'")) {
        throw dataError('transition_open', 'A mode transition is in progress');
      }
      if (get(c, 'SELECT 1 FROM drain_fences WHERE session_group=?', sessionGroup)) {
        throw dataError('fence_conflict', 'The group is fenced');
      }
      applyStart(c, sessionGroup, config);
      if (run(c, 'UPDATE run_endings SET continuation_pending=1,evict_exempt=max(?,continuation_pending * evict_exempt),ttl_exempt=max(?,continuation_pending * ttl_exempt) WHERE session_group=?', Number(evictExempt), Number(ttlExempt), sessionGroup).changes) return { marked: true, created: false };
      run(c, "INSERT INTO run_endings(session_group,run_id,reason,ended_at,continuation_pending,evict_exempt,ttl_exempt) VALUES(?,?,'start',?,1,?,?)", sessionGroup, requestId, seconds(), Number(evictExempt), Number(ttlExempt));
      return { marked: true, created: true };
    }),
    clearContinuationsExceptOrigin: () => write(c => ({ cleared: run(c, "UPDATE run_endings SET continuation_pending=0,evict_exempt=0,ttl_exempt=0 WHERE continuation_pending=1 AND session_group<>'origin'").changes })),
    getNextPendingControl: (current = seconds(), { sessionGroups, stopOnly = false } = {}) => {
      let sql = 'session_group IS NULL', args = [];
      if (sessionGroups !== undefined) {
        if (!Array.isArray(sessionGroups)) throw dataError('INVALID_ARGS', 'sessionGroups must be an array');
        sessionGroups.forEach(g => requireGroup(g)); args = sessionGroups;
        sql = args.length ? `session_group IN (${args.map(() => '?').join(',')})` : '0';
        if (stopOnly && args.length === 1 && args[0] === 'origin') sql = `(${sql} OR session_group IS NULL)`;
      }
      return read(c => get(c, `SELECT * FROM control_queue
        WHERE status='pending' AND (available_at IS NULL OR available_at<=?)
          AND ${sql} AND ${unfenced}
          ${stopOnly ? 'AND priority IN (?,?)' : ''}
        ORDER BY priority,created_at,id LIMIT 1`, current, ...args,
        ...(stopOnly ? [STOP_ESCAPE_PRIORITY, STOP_NOTICE_PRIORITY] : [])) ?? null);
    },
    getOriginNeed: (current = seconds(), { sessionMode = 'multi' } = {}) => read(c => {
      if (!['single', 'multi'].includes(sessionMode)) throw dataError('INVALID_ARGS', 'Invalid session mode');
      const ending = get(c, "SELECT ended_at AS endedAt FROM run_endings WHERE session_group='origin' AND continuation_pending=1");
      return {
        inbound: get(c, `SELECT COUNT(*) AS count, MIN(unixepoch(timestamp)) AS oldestAt
          FROM conversations WHERE direction='in' AND status='pending' AND ${sessionMode === 'single' ? "NOT EXISTS(SELECT 1 FROM drain_fences WHERE drain_fences.session_group=conversations.session_group)" : "session_group='origin'"}`),
        controls: get(c, `SELECT COUNT(*) AS count, MIN(MAX(created_at, COALESCE(available_at, created_at))) AS oldestAt
          FROM control_queue WHERE status='pending' AND session_group='origin' AND target_binding IS NULL
            AND (available_at IS NULL OR available_at<=?)`, current),
        continuation: { pending: Boolean(ending), oldestAt: ending?.endedAt ?? null },
      };
    }),
    claimControl: id => write(c => run(c, `UPDATE control_queue SET status='running',updated_at=? WHERE id=? AND status='pending' AND ${unfenced}`, seconds(), id).changes > 0),
    expirePendingControls: value => {
      const t = target(value, { allowKeepOrigin: true });
      return write(c => all(c, `UPDATE control_queue SET status='timeout',last_error='SESSION_ENDED',updated_at=? WHERE status='pending' AND ${t.sql} RETURNING id,session_group,raw_content`, seconds(), ...t.args));
    },
    expireStaleRunningControls: (value, { deliveredBefore }) => {
      if (!Number.isSafeInteger(deliveredBefore)) throw dataError('INVALID_ARGS', 'deliveredBefore must be integer Unix seconds');
      const t = target(value); return write(c => all(c, `UPDATE control_queue SET status='timeout',last_error='SESSION_ENDED',updated_at=? WHERE status='running' AND updated_at<? AND ${t.sql} RETURNING id,session_group,raw_content`, seconds(), deliveredBefore, ...t.args));
    },
    countNonTerminalControls: value => { const t = target(value); return read(c => get(c, `SELECT COALESCE(SUM(status='pending'),0) AS pending,COALESCE(SUM(status='running'),0) AS running FROM control_queue WHERE status IN ('pending','running') AND ${t.sql}`, ...t.args)); },
    listRunningControlsWithoutDeadline: value => {
      const t = target(value);
      return read(c => all(c, `SELECT id FROM control_queue WHERE status='running' AND ack_deadline_at IS NULL AND ${t.sql} ORDER BY id`, ...t.args).map(row => row.id));
    },
    expireControlById: id => write(c => {
      const row = get(c, "UPDATE control_queue SET status='timeout',last_error='MANUAL_EXPIRED',updated_at=? WHERE id=? AND status IN ('pending','running') RETURNING *", seconds(), id);
      if (!row) throw dataError('CONTROL_NOT_ACTIVE', 'Control is absent or terminal');
      return row;
    }),
    failStaleTargetControl: id => write(c => get(c, "UPDATE control_queue SET status='timeout',last_error='STALE_TARGET',updated_at=? WHERE id=? AND status='running' AND target_binding IS NOT NULL RETURNING *", seconds(), id) ?? null),
    setDrainFence: (group, { reason = null, runId = null } = {}) => write(c => {
      const hasRun = typeof runId === 'string' && runId.length > 0;
      const normal = ['ttl','evict','release','upgrade','auth','mode_switch','model_config'];
      const valid = group === '*' ? (reason === null && runId === null) || (reason === 'manual_restart' && hasRun) : !!parseSessionGroup(group) && hasRun && (group === 'origin' ? [...normal.filter(x => x !== 'evict'), 'manual_restart'] : [...normal, 'manual_restart']).includes(reason);
      if (!valid) throw dataError('FENCE_INVALID', 'Invalid fence scope, reason or run');
      run(c, 'INSERT INTO drain_fences(session_group,reason,run_id,created_at) VALUES(?,?,?,?) ON CONFLICT(session_group) DO NOTHING', group, reason, runId, seconds());
    }),
    getDrainFence: group => { requireGroup(group, { global: true }); return read(c => get(c, `SELECT ${fenceColumns} FROM drain_fences WHERE session_group=?`, group) ?? null); },
    listDrainFences: () => read(c => all(c, `SELECT ${fenceColumns} FROM drain_fences ORDER BY session_group COLLATE BINARY`)),
    clearDrainFence: (group, options) => write(c => clear(c, group, options)),
  };
}
