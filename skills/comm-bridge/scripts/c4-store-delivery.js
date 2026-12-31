import { dataError, requireGroup } from './c4-session-group.js';
import { messageForFailureReceipt } from './failure-receipt-template.js';
import { MAX_RETRIES } from './c4-config.js';
const pastCutoff = `id > max(
  coalesce((SELECT cutoff_id FROM queue_cancel_cutoffs WHERE session_group=conversations.session_group),0),
  coalesce((SELECT global_cutoff_id FROM queue_cancel_cutoffs WHERE session_group='origin'),0)
)`;

const scheduledTaskPrefix = '[Scheduled Task: ';
export const scheduledTaskContentSql = `substr(content, 1, ${scheduledTaskPrefix.length}) = '${scheduledTaskPrefix}'`;

const systemChannels = new Set(['system', 'void', 'control', 'scheduler']);
function cancelledType(channel) {
  if (channel === 'internal') return 'internal';
  return systemChannels.has(channel) ? 'system' : 'external';
}

export function deliveryFunctions({ read, write, snapshot, get, all, run, seconds, insert, knownGroup, baseline, queueBoundInterruptInTransaction }) {
  const unfenced = "NOT EXISTS(SELECT 1 FROM drain_fences WHERE session_group=conversations.session_group OR session_group='*')";
  const deliveryFence = mode => `${unfenced}${mode === 'single' ? " AND NOT EXISTS(SELECT 1 FROM drain_fences WHERE session_group='origin')" : ''}`;
  function groups(values) {
    if (values === undefined) return { sql: '', args: [] };
    if (!Array.isArray(values)) throw dataError('INVALID_ARGS', 'sessionGroups must be an array');
    values.forEach(value => requireGroup(value));
    return { sql: values.length ? ` AND session_group IN (${values.map(() => '?').join(',')})` : ' AND 0', args: values };
  }
  function enqueueReceipt(c, id, reason, message) {
    const row = get(c, 'SELECT id,channel,endpoint_id,session_group,delivery_action FROM conversations WHERE id=?', id);
    if (!row || row.channel !== 'internal' || !row.endpoint_id || row.delivery_action === 'failure_receipt') return;
    // The original sender is immutable routing metadata, never parsed from content.
    requireGroup(row.endpoint_id);
    return insert(c, 'in', 'internal', row.session_group,
      message ?? messageForFailureReceipt({ ...row, reason }), row.endpoint_id,
      { deliveryAction: 'failure_receipt' });
  }
  function replay(c, group, requestId) {
    const row = get(c, 'SELECT session_group,result FROM queue_cancel_requests WHERE request_id=? AND created_at>=?', requestId, seconds() - 86400);
    if (!row) return null;
    if (row.session_group !== group) throw dataError('INVALID_ARGUMENT', 'requestId is already bound to another session group');
    const result = JSON.parse(row.result);
    return { ...result, cancel: { ...result.cancel, replayed: true,
      cancelled: result.cancel.cancelled.map(row => ({ ...row, type: row.type ?? cancelledType(row.channel) })),
    } };
  }
  // An interrupted delivery may already have pasted the control.
  function expireOrphanControls(c, scope = '', args = []) {
    return all(c, `UPDATE control_queue
      SET status='timeout', last_error='ORPHAN_EXPIRED', updated_at=?
      WHERE status='running' AND ack_deadline_at IS NULL ${scope}
      RETURNING id, session_group`, seconds(), ...args);
  }
  return {
    cancelQueued: (group, { requestId, notice, interrupt, targetBinding, deduplicate, sendNotice, rejectionMessage }) => write(c => {
      knownGroup(c, group);
      const previous = replay(c, group, requestId);
      if (previous) return previous;
      const { sessionMode } = baseline();
      if (group !== 'origin' && sessionMode !== 'multi') throw dataError('not_multi', 'Group actions require multi mode');
      const global = group === 'origin' && sessionMode === 'single';
      const scope = global ? '' : ' AND session_group=?';
      const args = global ? [] : [group];
      const { cutoffId } = get(c, `SELECT max(coalesce(max(id),0),
        coalesce((SELECT cutoff_id FROM queue_cancel_cutoffs WHERE session_group=?),0))
        AS cutoffId FROM conversations WHERE direction='in'${scope}`, group, ...args);
      run(c, `INSERT INTO queue_cancel_cutoffs(session_group,cutoff_id,global_cutoff_id)
        VALUES(?,?,?) ON CONFLICT(session_group) DO UPDATE SET cutoff_id=excluded.cutoff_id,
        global_cutoff_id=max(global_cutoff_id,excluded.global_cutoff_id)`, group, cutoffId, global ? cutoffId : 0);
      const cancelled = all(c, `UPDATE conversations SET status='cancelled'
        WHERE direction='in' AND status='pending' AND id<=?${scope}
        RETURNING id,channel,endpoint_id AS endpoint`, cutoffId, ...args).sort((a, b) => a.id - b.id)
        .map(row => ({ ...row, type: cancelledType(row.channel) }));
      run(c, 'UPDATE run_endings SET continuation_pending=0,evict_exempt=0 WHERE session_group=? AND continuation_pending=1', group);
      run(c, `UPDATE control_queue SET status='timeout',last_error='QUEUE_CANCELLED',updated_at=?
        WHERE status='pending' AND raw_content='Continue' AND content='Continue' AND priority=0
          AND require_idle=1 AND bypass_state=0 AND available_at IS NOT NULL AND ack_deadline_at IS NULL
          AND json_extract(target_binding,'$.expectedSessionId') IS NOT NULL${scope}`, seconds(), ...args);
      for (const row of cancelled) enqueueReceipt(c, row.id, 'queue_cancelled');
      let escapeData;
      if (targetBinding) {
        escapeData = queueBoundInterruptInTransaction(c, group, {
          targetBinding, deduplicate, notice: sendNotice ? notice : undefined,
        });
        interrupt = { status: 'queued', reason: null, controlId: escapeData.id };
      }
      const result = { cancel: { cutoffId, count: cancelled.length, cancelled, replayed: false }, interrupt, ...(escapeData ? { escapeData } : {}),
        ...(rejectionMessage ? { rejectionMessage } : {}) };
      run(c, 'DELETE FROM queue_cancel_requests WHERE created_at<?', seconds() - 86400);
      run(c, 'INSERT INTO queue_cancel_requests(request_id,session_group,created_at,result) VALUES(?,?,?,?)',
        requestId, group, seconds(), JSON.stringify(result));
      return result;
    }),
    cancelDeletionQueued: (group, { operationId }) => write(c => {
      const deletion = get(c, 'SELECT status,cutoff_id FROM group_deletion_audit WHERE operation_id=? AND session_group=?', operationId, group);
      if (deletion?.status === 'done') return;
      const fence = get(c, "SELECT 1 FROM drain_fences WHERE session_group=? AND reason='delete' AND operation_id=?", group, operationId);
      if (deletion?.status !== 'started' || !fence) throw dataError('DELETION_OWNERSHIP_MISMATCH', 'Deletion ownership does not match');
      const cancelled = all(c, `UPDATE conversations SET status='cancelled'
        WHERE session_group=? AND direction='in' AND status='pending' AND id<=?
        RETURNING id`, group, deletion.cutoff_id);
      for (const row of cancelled) enqueueReceipt(c, row.id, 'queue_cancelled');
    }),
    getQueueCancellationReplay: (group, requestId) => snapshot(c => {
      knownGroup(c, group);
      return replay(c, group, requestId);
    }),
    enqueueFailureReceipt: (id, message) => write(c => enqueueReceipt(c, id, null, message)),
    getNextPending: ({ sessionGroups, sessionMode } = {}) => { const filter = groups(sessionGroups); return read(c => get(c, `SELECT * FROM conversations WHERE direction='in' AND status='pending' AND ${deliveryFence(sessionMode)} AND ${pastCutoff}${filter.sql} ORDER BY priority,id LIMIT 1`, ...filter.args) ?? null); },
    claimConversation: (id, { sessionMode } = {}) => write(c => run(c, `UPDATE conversations SET status='running' WHERE id=? AND direction='in' AND status='pending' AND ${deliveryFence(sessionMode)} AND ${pastCutoff}`, id).changes > 0),
    requeueConversation: id => write(c => {
      const row = get(c, `UPDATE conversations SET status=CASE WHEN ${pastCutoff} THEN 'pending' ELSE 'cancelled' END
        WHERE id=? AND direction='in' AND status='running' RETURNING status`, id);
      if (row?.status === 'cancelled') enqueueReceipt(c, id, 'queue_cancelled');
      return row?.status === 'pending';
    }),
    markDelivered: (id, { sessionId, sessionGroup } = {}) => write(c => {
      if (sessionGroup !== undefined && sessionGroup !== 'origin') throw dataError('INVALID_ARGS', 'Delivery recording group must be origin');
      const row = get(c, `UPDATE conversations SET status='delivered',session_id=?${sessionGroup === 'origin' ? ",session_group='origin'" : ''} WHERE id=? AND direction='in' AND status='running' RETURNING session_group`, sessionId ?? null, id);
      const changed = !!row;
      if (changed && sessionGroup === 'origin') run(c, "INSERT INTO group_heads(session_group,head_id) VALUES('origin',?) ON CONFLICT(session_group) DO UPDATE SET head_id=max(head_id,excluded.head_id)", id);
      return changed;
    }),
    failDelivery: (id, { maxRetries = MAX_RETRIES, reason = 'delivery_failed' } = {}) => write(c => {
      if (!Number.isSafeInteger(maxRetries) || maxRetries < 1) throw dataError('INVALID_ARGS', 'maxRetries must be positive');
      if (!['delivery_failed', 'launch_failed', 'ready_timeout', 'delivery_unverified'].includes(reason)) throw dataError('INVALID_ARGS', 'Invalid delivery failure reason');
      const row = get(c, `UPDATE conversations SET retry_count=retry_count+1,
        status=CASE WHEN NOT (${pastCutoff}) THEN 'cancelled' WHEN retry_count+1>=? THEN 'failed' ELSE 'pending' END,
        delivery_action=CASE WHEN ${pastCutoff} AND retry_count+1>=? AND COALESCE(delivery_action,'')<>'failure_receipt' THEN ? ELSE delivery_action END
        WHERE id=? AND direction='in' AND status='running' RETURNING status,retry_count AS retryCount`, maxRetries, maxRetries, reason, id);
      if (row?.status === 'failed') enqueueReceipt(c, id, reason);
      if (row?.status === 'cancelled') enqueueReceipt(c, id, 'queue_cancelled');
      if (row) return { changed: true, ...row };
      return { changed: false, status: null, retryCount: null, ...get(c, 'SELECT status,retry_count AS retryCount FROM conversations WHERE id=?', id) };
    }),
    recoverOrphanRunning: () => write(c => {
      const result = { requeued: { ids: [], count: 0 }, retryExhausted: { ids: [], count: 0 } };
      const rows = all(c, `UPDATE conversations SET
        status=CASE WHEN NOT (${pastCutoff}) THEN 'cancelled' WHEN retry_count+1>=? THEN 'failed' ELSE 'pending' END,
        delivery_action=CASE WHEN ${pastCutoff} AND COALESCE(delivery_action,'')<>'failure_receipt' AND retry_count+1>=? THEN 'orphan_retry_exhausted' ELSE delivery_action END,
        retry_count=retry_count+1
        WHERE direction='in' AND status='running' RETURNING id,status,delivery_action`, MAX_RETRIES, MAX_RETRIES);
      for (const row of rows.sort((a,b) => a.id-b.id)) {
        if (row.status === 'cancelled') {
          enqueueReceipt(c, row.id, 'queue_cancelled');
          continue;
        }
        const key = row.status === 'pending' ? 'requeued' : 'retryExhausted';
        result[key].ids.push(row.id); result[key].count++;
        if (row.status === 'failed') enqueueReceipt(c, row.id, row.delivery_action);
      }
      const controlIds = expireOrphanControls(c).map(row => row.id).sort((a, b) => a - b);
      return { ...result, controlsExpired: { ids: controlIds, count: controlIds.length } };
    }),
    expireOrphanGroupControls: inFlight => write(c => expireOrphanControls(c,
      'AND session_group IS NOT NULL AND id NOT IN (SELECT value FROM json_each(?))',
      [JSON.stringify([...inFlight])])),
    listGroupQueues: ({ sessionGroups } = {}) => snapshot(c => {
      const filter = groups(sessionGroups);
      const queues = new Map();
      const entry = sessionGroup => {
        if (!queues.has(sessionGroup)) queues.set(sessionGroup, { sessionGroup, pending: { count: 0, oldestAt: null, head: null }, running: { count: 0 }, fence: null });
        return queues.get(sessionGroup);
      };
      for (const row of all(c, `SELECT session_group,status,priority,id,timestamp FROM conversations WHERE direction='in' AND status IN ('pending','running') AND session_group<>''${filter.sql}`, ...filter.args)) {
        const group = entry(row.session_group);
        if (row.status === 'running') { group.running.count++; continue; }
        const pending = group.pending;
        pending.count++;
        const timestamp = Date.parse(row.timestamp.includes('T') ? row.timestamp : row.timestamp.replace(' ', 'T') + 'Z');
        pending.oldestAt = pending.oldestAt === null ? timestamp : Math.min(pending.oldestAt, timestamp);
        if (!pending.head || row.priority < pending.head.priority || (row.priority === pending.head.priority && row.id < pending.head.id)) pending.head = { id: row.id, priority: row.priority };
      }
      let globalFence = null;
      for (const fence of all(c, `SELECT session_group AS sessionGroup,reason,run_id AS runId,created_at AS createdAt FROM drain_fences WHERE 1${filter.sql}`, ...filter.args)) {
        if (fence.sessionGroup === '*') globalFence = fence;
        else entry(fence.sessionGroup).fence = fence;
      }
      return { groups: [...queues.values()].sort((a, b) => Buffer.compare(Buffer.from(a.sessionGroup), Buffer.from(b.sessionGroup))), globalFence };
    }),
    listPendingSessionGroups: () => read(c => all(c, `WITH pending AS (SELECT session_group,id,priority,ROW_NUMBER() OVER(PARTITION BY session_group ORDER BY priority,id) AS rn,COUNT(*) OVER(PARTITION BY session_group) AS count FROM conversations WHERE direction='in' AND status='pending' AND session_group<>'' AND ${unfenced} AND ${pastCutoff}) SELECT session_group AS sessionGroup,id AS headId,priority AS headPriority,count FROM pending WHERE rn=1 ORDER BY priority,id`)),
    countRunningConversations: group => { requireGroup(group); return read(c => get(c, "SELECT count(*) AS n FROM conversations WHERE session_group=? AND direction='in' AND status='running'", group).n); },
    countGlobalRunningConversations: () => read(c => get(c, "SELECT count(*) AS n FROM conversations WHERE direction='in' AND status='running'").n),
    hasOutboundAfter: (group, id) => { requireGroup(group); return read(c => !!get(c, "SELECT 1 FROM conversations WHERE session_group=? AND id>? AND direction='out' LIMIT 1", group, id)); },
    hasDeliveredOutboundTo: (channel, endpoint, sinceSeconds) => read(c => !!get(c, `
      SELECT 1 FROM conversations
      WHERE direction='out' AND channel=? AND endpoint_id=? AND status='delivered'
        AND delivery_action IS NOT 'system_notice' AND timestamp>=datetime(?,'unixepoch')
      LIMIT 1
    `, channel, endpoint, sinceSeconds)),
    listOldPendingInboundGroups: (cutoff, { externalOnly = false } = {}) => read(c => all(c, `
      SELECT session_group AS sessionGroup, MIN(unixepoch(timestamp)) AS oldestAt${externalOnly ? ', COUNT(*) AS count' : ''}
      FROM conversations
      WHERE direction='in' AND status='pending'${externalOnly ? `
        AND endpoint_id IS NOT NULL AND trim(endpoint_id) <> ''
        AND channel NOT IN ('internal','system','control','scheduler','void')
        AND NOT (${scheduledTaskContentSql})
        AND ${pastCutoff} AND unixepoch(timestamp) <= ?
      ` : ''}
      GROUP BY session_group
      ${externalOnly ? '' : 'HAVING oldestAt <= ?'}
    `, cutoff)),
    getLastActivity: group => { requireGroup(group); return read(c => { const head = get(c, 'SELECT head_id FROM group_heads WHERE session_group=?', group); return head ? get(c, 'SELECT id,timestamp AS ts FROM conversations WHERE id=?', head.head_id) ?? null : null; }); },
    markStatusNoticeSuppressed: (id, { sessionGroup, channel, endpointId, health, reason }) => write(c => {
      health = health || 'unavailable'; reason = reason || health;
      return run(c, `UPDATE conversations SET content=content||?,delivery_action='suppressed' WHERE id=? AND direction='in' AND status='failed' AND COALESCE(delivery_action,'') NOT IN ('auth_rejected','pending_expired','suppressed') AND session_group=? AND channel=? AND endpoint_id IS ?`, `\n\n[C4] Status notification suppressed by cooldown while health=${health} reason=${reason}.`, id, sessionGroup, channel, endpointId ?? null).changes > 0;
    }),
  };
}
