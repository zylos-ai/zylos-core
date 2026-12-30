import net from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { supervisorDiagnosticPath } from './session-group-paths.js';
import { EventLogReader } from './event-log.js';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { ZYLOS_DIR, readSessionMode } from './config.js';

const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const nonempty = x => typeof x === 'string' && x.length > 0;
const integer = Number.isSafeInteger;
const oneOf = (x, values) => values.includes(x);
const absent = (x, keys) => keys.every(k => !Object.hasOwn(x, k));
const publicCodes = ['invalid_request', 'entry_not_open'];
const releaseReasons = ['not_multi', 'transition_open', 'run_changed', 'not_ready', 'other_fence', 'manual_restart_pending', 'requests_unreadable'];
const startReasons = ['not_multi', 'transition_open', 'fence_conflict', 'identity_unavailable', 'capacity_unavailable',
  'requests_unreadable', 'SESSION_GROUP_INVALID', 'INVALID_ARGS', 'RUNTIME_UNSUPPORTED', 'MODEL_PAIR_REQUIRED',
  'MODEL_CONFIG_INVALID', 'CONFIG_UNREADABLE', 'start_config_conflict', 'DB_BUSY', 'DB_WRITE_FAILED'];
const manualReasons = ['target_required', 'not_multi', 'transition_open', 'restart_all_pending', 'fence_conflict', 'manual_restart_pending', 'identity_unavailable', 'not_ready', 'requests_unreadable', 'request_conflict', 'wake_failed'];

/** Validate the first reply line, including branch relationships rather than types alone. */
export function validateReply(request, reply) {
  if (!object(reply)) return false;
  if (reply.ok === false && reply.code === 'invalid_request'
      && !Object.hasOwn(reply, 'type') && !Object.hasOwn(reply, 'requestId')) return true;
  if (reply.version !== 1 || reply.type !== request.type || reply.requestId !== request.requestId || typeof reply.ok !== 'boolean') return false;
  if (request.type === 'start_attempt') {
    if (reply.ok) {
      if (reply.result === 'not_restricted') return absent(reply, ['reason', 'code', 'notBefore']);
      return reply.result === 'registered' && oneOf(reply.reason, ['user_message', 'recovery_due'])
        && absent(reply, ['code', 'notBefore']);
    }
    if (!absent(reply, ['result', 'reason'])) return false;
    if (oneOf(reply.code, ['rate_limit_cooldown', 'probe_cache', 'attempt_backoff', 'down_retry_interval'])) return integer(reply.notBefore) && reply.notBefore >= 1e12;
    return oneOf(reply.code, ['invalid_request', 'auth_blocked', 'scene_present', 'probe_inflight', 'health_write_failed']) && absent(reply, ['notBefore']);
  }
  if (!reply.ok && publicCodes.includes(reply.code)) return true;
  switch (request.type) {
    case 'delete_group':
      return reply.ok ? oneOf(reply.result, ['accepted', 'already_accepted', 'already_completed']) && nonempty(reply.operationId) && (reply.runId === null || nonempty(reply.runId))
        : reply.result === 'rejected' && oneOf(reply.reason, ['origin_forbidden', 'not_multi', 'transition_open', 'fence_conflict', 'identity_unavailable', 'requests_unreadable', 'DELETION_PREVIEW_STALE', 'DELETION_OWNERSHIP_MISMATCH', 'DRAFT_BECAME_ACTIVE']);
    case 'restart_all':
      return reply.ok
        ? oneOf(reply.result, ['accepted', 'already_accepted', 'done_empty']) && integer(reply.runCount)
          && (reply.result === 'done_empty' ? reply.runCount === 0 : reply.runCount >= 1)
        : oneOf(reply.code, ['manual_restart_pending', 'requests_unreadable', 'request_conflict']);
    case 'request_release':
      return reply.ok ? oneOf(reply.result, ['accepted', 'already_accepted'])
        : reply.result === 'rejected' && oneOf(reply.reason, releaseReasons);
    case 'stop_group':
      return reply.ok
        ? reply.result === 'not_running' && absent(reply, ['runId'])
          || oneOf(reply.result, ['accepted', 'already_accepted']) && nonempty(reply.runId)
        : reply.result === 'rejected' && oneOf(reply.reason, releaseReasons);
    case 'defer_reclaim':
      return reply.ok ? reply.result === 'accepted'
        : reply.result === 'rejected' && oneOf(reply.reason, ['no_preparation', 'run_changed', 'reclaim_started', 'preparation_expired', 'restart_pending', 'requests_unreadable']);
    case 'start_group':
      return reply.ok ? (reply.result === 'already_running' ? nonempty(reply.runId) && ['evictExempt', 'ttlExempt'].every(key => !Object.hasOwn(reply, key) || typeof reply[key] === 'boolean') : oneOf(reply.result, ['accepted', 'no_capacity']) && absent(reply, ['runId']))
        : reply.result === 'rejected' && oneOf(reply.reason, startReasons);
    case 'manual_restart':
      return reply.ok ? oneOf(reply.result, ['accepted', 'already_accepted', 'already_stopped'])
        : (reply.result === 'stale_target' && nonempty(reply.currentRunId)) || (reply.result === 'rejected' && oneOf(reply.reason, manualReasons));
    case 'mode_switch':
      return reply.ok ? reply.result === 'noop' || (reply.result === 'accepted' && nonempty(reply.runId))
        : (reply.code === 'transition_open' && nonempty(reply.runId) && oneOf(reply.target, ['single', 'multi']))
          || oneOf(reply.code, ['config_unreadable', 'legacy_session_present', 'global_memory_pending', 'manual_restart_pending', 'requests_unreadable', 'deletion_in_progress']);
    default: return false;
  }
}

/** A connected failure is always uncertain, even if write completion was not observed. */
export function submit(request, { deadlineAt, replyMaxMs = 10000, connectRetryEveryMs,
  socketPath = path.join(ZYLOS_DIR, 'activity-monitor', 'am.sock'),
  connect = options => net.createConnection(options), now = (() => { const wall = Date.now(); const mono = performance.now(); return () => wall + performance.now() - mono; })(),
} = {}) {
  if (!object(request) || !oneOf(request.type, ['start_attempt', 'restart_all', 'request_release', 'defer_reclaim', 'manual_restart', 'mode_switch', 'delete_group', 'start_group', 'stop_group'])) throw new TypeError('Unsupported supervisor request');
  if (request.type === 'delete_group' && Object.hasOwn(request, 'interrupt') && typeof request.interrupt !== 'boolean') throw new TypeError('Invalid deletion interrupt option');
  if (request.type === 'stop_group' && Object.hasOwn(request, 'interrupt') && typeof request.interrupt !== 'boolean') throw new TypeError('Invalid stop interrupt option');
  if (!Number.isFinite(replyMaxMs) || replyMaxMs <= 0 || (deadlineAt !== undefined && !integer(deadlineAt))
      || (connectRetryEveryMs !== undefined && (!Number.isFinite(connectRetryEveryMs) || connectRetryEveryMs <= 0))) throw new TypeError('Invalid supervisor deadline');
  const deadline = deadlineAt ?? now() + replyMaxMs;
  const line = `${JSON.stringify(request)}\n`;
  return new Promise(resolve => {
    let socket, timer, retryTimer, done = false, sent = false, lastErrno, buffer = '';
    const finish = (kind, reply) => {
      if (done) return;
      done = true; clearTimeout(timer); clearTimeout(retryTimer); socket?.destroy();
      resolve({ kind, ...(reply ? { reply } : {}), sent });
    };
    const arm = (at, kind) => { clearTimeout(timer); timer = setTimeout(() => finish(kind), Math.max(0, at - now())); };
    const failedConnect = error => {
      if (done) return;
      if (sent) return finish('no_reply');
      if (error?.code) lastErrno = error.code;
      socket?.destroy();
      if (connectRetryEveryMs === undefined || now() + connectRetryEveryMs >= deadline) return finish(lastErrno ? 'connect_failed' : 'deadline_exceeded');
      retryTimer = setTimeout(attempt, connectRetryEveryMs);
    };
    const attempt = () => {
      if (done) return;
      if (now() >= deadline) return finish(lastErrno ? 'connect_failed' : 'deadline_exceeded');
      try { socket = connect({ path: socketPath }); } catch (error) { failedConnect(error); return; }
      const current = socket; const decoder = new StringDecoder('utf8'); let connectFailed = false;
      const failOnce = error => { if (connectFailed) return; connectFailed = true; failedConnect(error); };
      current.once('connect', () => {
        if (done || current !== socket) return;
        sent = true;
        try {
          current.write(line, error => {
            if (done) return;
            if (error) return finish('no_reply');
            const replyDeadline = now() + replyMaxMs;
            arm(Math.min(deadline, replyDeadline), replyDeadline <= deadline ? 'timeout' : 'deadline_exceeded');
          });
        } catch { finish('no_reply'); }
      });
      current.on('data', chunk => {
        if (done || current !== socket) return;
        buffer += decoder.write(chunk);
        const end = buffer.indexOf('\n');
        if (end < 0) return;
        let reply;
        try { reply = JSON.parse(buffer.slice(0, end)); } catch { return finish('invalid_reply'); }
        if (!validateReply(request, reply)) return finish('invalid_reply');
        finish(reply.ok ? 'accepted' : 'rejected', reply);
      });
      current.once('error', error => { if (current === socket) failOnce(error); });
      current.once('end', () => { if (current === socket && !done) sent ? finish('no_reply') : failOnce(); });
      current.once('close', hadError => { if (current === socket && !done && !hadError) sent ? finish('no_reply') : failOnce(); });
    };
    if (now() >= deadline) return finish('deadline_exceeded');
    timer = setTimeout(() => finish(!sent && lastErrno ? 'connect_failed' : 'deadline_exceeded'), Math.max(0, deadline - now()));
    attempt();
  });
}

/** A best-effort hint: acknowledgment confirms receipt, never recovery or admission. */
export function notifyAuthCompleted(runtime, {
  credential, socketPath = path.join(ZYLOS_DIR, 'activity-monitor', 'am.sock'), timeoutMs = 5000,
  connect = options => net.createConnection(options), now = Date.now,
} = {}) {
  return new Promise(resolve => {
    let socket, timer, settled = false, buffer = '';
    const requestId = `auth-${process.pid}-${now()}`;
    const finish = notified => {
      if (settled) return;
      settled = true; clearTimeout(timer); socket?.destroy(); resolve(notified);
    };
    try {
      timer = setTimeout(() => finish(false), timeoutMs);
      socket = connect({ path: socketPath });
      const decoder = new StringDecoder('utf8');
      socket.once('connect', () => {
        if (settled) return;
        try { socket.write(JSON.stringify({ version: 1, type: 'auth_completed', requestId, runtime, ...(credential !== undefined && { credential }) }) + '\n', error => { if (error) finish(false); }); }
        catch { finish(false); }
      });
      socket.on('data', chunk => {
        if (settled) return;
        buffer += decoder.write(chunk);
        const end = buffer.indexOf('\n');
        if (end < 0) return;
        try {
          const reply = JSON.parse(buffer.slice(0, end));
          finish(reply?.version === 1 && reply.type === 'ack' && reply.requestId === requestId);
        } catch { finish(false); }
      });
      socket.once('error', () => finish(false));
      socket.once('end', () => finish(false));
      socket.once('close', () => finish(false));
    } catch { finish(false); }
  });
}

export async function lookupRestartRequest(requestId, { deadlineAt, now = Date.now, readRequests, readCompleted, sessionGroup } = {}) {
  if (now() >= deadlineAt) return 'deadline_exceeded';
  if (!readRequests) {
    const { RestartRequestStore } = await import('../../skills/activity-monitor/scripts/restart-request-store.js');
    readRequests = () => new RestartRequestStore().read();
  }
  if (now() >= deadlineAt) return 'deadline_exceeded';
  if ((await readRequests()).some(row => row.requestId === requestId && (sessionGroup === undefined ||
      row.reason === 'manual_restart' && (row.sessionGroup ?? 'origin') === (sessionGroup ?? 'origin')))) return 'accepted';
  if (now() >= deadlineAt) return 'deadline_exceeded';
  if (!readCompleted) readCompleted = id => {
    const reader = new EventLogReader(supervisorDiagnosticPath());
    try { return reader.read().some(row => row.requestId === id && ['restart_done', 'manual_restart_done'].includes(row.event) && (sessionGroup === undefined ||
        row.event === 'manual_restart_done' && ((row.session_group ?? 'origin') === (sessionGroup ?? 'origin') || (sessionGroup ?? 'origin') === 'origin' && row.session_group === '*'))); }
    finally { reader.close(); }
  };
  return await readCompleted(requestId) ? 'done' : 'unknown';
}

export async function lookupModeSwitch(target, { deadlineAt, now = Date.now, getModeTransition, readMode = readSessionMode } = {}) {
  if (now() >= deadlineAt) return 'deadline_exceeded';
  if (!getModeTransition) {
    ({ getModeTransition } = await import('../../skills/comm-bridge/scripts/c4-db.js'));
  }
  if (now() >= deadlineAt) return 'deadline_exceeded';
  const transition = await getModeTransition(); // The shared DB reader uses its ordinary lock budget.
  if (transition && transition.target_mode === target) return 'accepted';
  if (now() >= deadlineAt) return 'deadline_exceeded';
  return (await readMode()).mode === target ? 'done' : 'unknown';
}
