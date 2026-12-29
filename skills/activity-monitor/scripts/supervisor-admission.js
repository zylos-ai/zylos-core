import { loadCoreModule } from './core-modules.js';
const { assertSessionGroup } = await loadCoreModule('session-group-paths.js');
import { RestartRequestStore, validRequestId } from './restart-request-store.js';
import { MANUAL_WAKE_PROMPT } from './origin-prompts.js';

const nonempty = value => typeof value === 'string' && value.length > 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function validGroup(group) { try { assertSessionGroup(group); return true; } catch { return false; } }
export function validSupervisorRequest(request) {
  if (!object(request) || request.version !== 1 || !validRequestId(request.requestId)) return false;
  switch (request.type) {
    case 'delete_group': return validGroup(request.sessionGroup) && nonempty(request.actor) && request.actor.length <= 512
      && Number.isSafeInteger(request.cutoffId) && request.cutoffId >= 0
      && (!Object.hasOwn(request, 'interrupt') || typeof request.interrupt === 'boolean')
      && (!Object.hasOwn(request, 'operationId') || validRequestId(request.operationId))
      && (!Object.hasOwn(request, 'preview') || object(request.preview) &&
        Object.keys(request.preview).every(key => ['messages','attachments','files'].includes(key)) &&
        Object.values(request.preview).every(value => Number.isSafeInteger(value) && value >= 0));
    case 'restart_all': return request.reason === 'upgrade';
    case 'manual_restart': return (!Object.hasOwn(request, 'expectedRunId') || nonempty(request.expectedRunId))
      && (!Object.hasOwn(request, 'expectedSessionId') || typeof request.expectedSessionId === 'string')
      && (!Object.hasOwn(request, 'sessionGroup') || validGroup(request.sessionGroup));
    case 'request_release': return validGroup(request.sessionGroup) && nonempty(request.expectedRunId);
    case 'stop_group': return validGroup(request.sessionGroup) && request.sessionGroup !== 'origin'
      && (!Object.hasOwn(request, 'interrupt') || typeof request.interrupt === 'boolean');
    case 'start_group':
      return validGroup(request.sessionGroup) && request.sessionGroup !== 'origin'
        && ['runtime', 'model', 'effort', 'credential'].every(key => !Object.hasOwn(request, key) || typeof request[key] === 'string')
        && ['evictExempt', 'ttlExempt'].every(key => !Object.hasOwn(request, key) || typeof request[key] === 'boolean');
    case 'defer_reclaim': return validGroup(request.sessionGroup) && nonempty(request.expectedRunId)
      && nonempty(request.reason) && request.reason.trim().length > 0;
    case 'mode_switch': return ['single', 'multi'].includes(request.target);
    case 'start_attempt': return true; // The runtime owner validates its complete request in the runtime queue.
    default: return false;
  }
}

/** One queue is shared with lifecycle mutations; external waits must stay outside it. */
export class SupervisorAdmission {
  constructor({ store = new RestartRequestStore(), db, readMode, listRuns, readRun,
    requestRelease, interruptRelease, deferReclaim, startGroup, modeSwitch, startAttempt, deletionInterrupts = new Map(), diagnostic = () => {}, now = Date.now } = {}) {
    Object.assign(this, { store, db, readMode, listRuns, readRun, requestRelease, interruptRelease, deferReclaim, startGroup, modeSwitch, startAttempt, deletionInterrupts, diagnostic, now });
    this.open = false; this.tail = Promise.resolve();
  }
  serialize(operation) {
    const result = this.tail.then(operation);
    this.tail = result.catch(() => {});
    return result;
  }
  restore() { const requests = this.store.read(); return { requests, manual: requests.find(row => row.reason === 'manual_restart') ?? null }; }
  openEntry() { this.open = true; }
  closeEntry() { this.open = false; }
  readRequests() { return this.store.read(); }
  async handle(request) {
    const envelope = { version: 1, type: request?.type, requestId: request?.type === 'start_attempt' && typeof request.requestId !== 'string' ? null : request?.requestId ?? null };
    const reply = result => ({ ...envelope, ...result });
    if (!validSupervisorRequest(request)) return reply({ ok: false, code: 'invalid_request' });
    if (!this.open) {
      if (request.type === 'start_attempt') throw Object.assign(new Error('Runtime admission is not ready'), { code: 'START_ADMISSION_CLOSED' });
      return reply({ ok: false, code: 'entry_not_open' });
    }
    if (request.type === 'start_attempt') return this.startAttempt(request);
    return this.serialize(async () => {
      if (!this.open) return reply({ ok: false, code: 'entry_not_open' });
      try {
        // Mode switching has its own ordered checks; F9 is consulted only after
        // open transition, configuration, noop and legacy-session checks.
        if (request.type === 'mode_switch') {
          return reply(await this.modeSwitch(request));
        }
        if (request.type === 'defer_reclaim') {
          return reply(await this.deferReclaim(request));
        }
        if (request.type === 'request_release' || request.type === 'stop_group') return reply(await this.release(request));
        if (request.type === 'start_group') return reply(await this.startGroup(request));
        const rows = this.store.read();
        switch (request.type) {
          case 'delete_group': return reply(await this.deleteGroup(request, rows));
          case 'restart_all': return reply(await this.restart(request, rows));
          case 'manual_restart': return reply(await this.manual(request, rows));
          default: return reply({ ok: false, code: 'invalid_request' });
        }
      } catch (error) {
        if (request.type === 'delete_group' && ['DELETION_PREVIEW_STALE', 'DELETION_OWNERSHIP_MISMATCH', 'DRAFT_BECAME_ACTIVE'].includes(error.code)) return reply({ ok: false, result: 'rejected', reason: error.code });
        if (error.code !== 'requests_unreadable') throw error;
        return reply(['manual_restart', 'delete_group', 'defer_reclaim', 'request_release', 'start_group', 'stop_group'].includes(request.type)
          ? { ok: false, result: 'rejected', reason: error.code } : { ok: false, code: error.code });
      }
    });
  }
  async restart(request, rows) {
    const existing = rows.find(row => row.requestId === request.requestId);
    if (existing) return existing.reason === 'upgrade' ? { ok: true, result: 'already_accepted', runCount: existing.runIds.length } : { ok: false, code: 'request_conflict' };
    if (rows.some(row => row.reason === 'manual_restart')) return { ok: false, code: 'manual_restart_pending' };
    const runs = await this.listRuns();
    if (!Array.isArray(runs) || runs.some(run => !nonempty(run?.runId))) {
      throw Object.assign(new Error('Cannot snapshot all live run identities'), { code: 'IDENTITY_UNAVAILABLE' });
    }
    const runIds = [...new Set(runs.map(run => run.runId))];
    if (!runIds.length) {
      await this.diagnostic({ event: 'restart_done', requestId: request.requestId });
      return { ok: true, result: 'done_empty', runCount: 0 };
    }
    this.store.write([...rows, { requestId: request.requestId, reason: 'upgrade', acceptedAt: this.now(), runIds }]);
    return { ok: true, result: 'accepted', runCount: runIds.length };
  }
  async deleteGroup(request, rows) {
    const reject = reason => ({ ok: false, result: 'rejected', reason });
    if (request.sessionGroup === 'origin') return reject('origin_forbidden');
    const operationId = request.operationId ?? request.requestId;
    const existing = await this.db.getGroupDeletionAudit(operationId);
    if (existing?.sessionGroup === request.sessionGroup && existing.status === 'done') return { ok: true, result: 'already_completed', operationId, runId: existing.runId };
    if ((await this.readMode()).mode !== 'multi') return reject('not_multi');
    if (await this.db.getModeTransition() || await this.db.getDrainFence('*')) return reject('transition_open');
    const active = await this.db.getActiveDeletion(request.sessionGroup);
    if (active && (active.operationId !== operationId || active.cutoffId !== request.cutoffId)) return reject('DELETION_OWNERSHIP_MISMATCH');
    if (!active && await this.db.getDrainFence(request.sessionGroup)) return reject('fence_conflict');
    const run = active ? { runId: active.runId } : await this.readRun(request.sessionGroup);
    if (!active && run !== null && (!nonempty(run?.runId) || !run.ready)) return reject('identity_unavailable');
    let deletion;
    try {
      deletion = active ?? await this.db.beginGroupDeletion(request.sessionGroup, { operationId, actor: request.actor,
        runId: run?.runId ?? null, preview: request.preview, cutoffId: request.cutoffId });
    } catch (error) {
      if (error.code === 'SESSION_STARTING') return reject('identity_unavailable');
      throw error;
    }
    // The lifecycle owner removes only this group's queued manual/upgrade intent.
    // Its fence already excludes new admission before the intent is changed.
    const remaining = rows.flatMap(row => {
      if (row.reason === 'manual_restart') return row.mode === 'multi' && row.sessionGroup === request.sessionGroup ? [] : [row];
      if (row.reason === 'upgrade' && run?.runId && row.runIds.includes(run.runId)) {
        const runIds = row.runIds.filter(id => id !== run.runId);
        return runIds.length ? [{ ...row, runIds }] : [];
      }
      return [row];
    });
    if (remaining.length !== rows.length || remaining.some((row, index) => row !== rows[index])) this.store.write(remaining);
    if (request.interrupt === true) {
      this.deletionInterrupts.set(deletion.operationId, { sessionGroup: deletion.sessionGroup, runId: deletion.runId ?? deletion.operationId });
    }
    return { ok: true, result: active ? 'already_accepted' : 'accepted', operationId: deletion.operationId, runId: deletion.runId };
  }
  async manual(request, rows) {
    const rejected = reason => ({ ok: false, result: 'rejected', reason });
    const existing = rows.find(row => row.requestId === request.requestId);
    if (existing) return existing.reason === 'manual_restart'
        && existing.expectedRunId === request.expectedRunId
        && (existing.sessionGroup ?? 'origin') === (request.sessionGroup ?? 'origin')
      ? { ok: true, result: 'already_accepted' } : rejected('request_conflict');
    if (await this.db.getModeTransition()) return rejected('transition_open');
    if (rows.some(row => row.reason === 'upgrade')) return rejected('restart_all_pending');
    const configuration = await this.readMode();
    const mode = configuration.mode ?? 'single';
    const legacy = configuration.legacy === true;
    if (Object.hasOwn(request, 'sessionGroup') && (legacy || (mode === 'single' && request.sessionGroup !== 'origin'))) {
      return rejected('not_multi');
    }
    const group = request.sessionGroup ?? 'origin';
    if (await this.db.getDrainFence(group) || await this.db.getDrainFence('*')) return rejected('fence_conflict');
    if (rows.some(row => row.reason === 'manual_restart' && (row.sessionGroup ?? 'origin') === group)) return rejected('manual_restart_pending');
    const run = await this.readRun(group);
    // null means both the process and tmux absence were positively observed.
    if (!request.expectedRunId && run !== null) return rejected('target_required');
    if (run === null) {
      if (!legacy && group === 'origin' && !request.expectedRunId) {
        try { await this.db.insertControl(MANUAL_WAKE_PROMPT, { sessionGroup: 'origin', priority: 2, appendAckSuffix: false }); }
        catch { return rejected('wake_failed'); }
      }
      return { ok: true, result: 'already_stopped' };
    }
    if (nonempty(run?.runId) && run.runId !== request.expectedRunId) return { ok: false, result: 'stale_target', currentRunId: run.runId };
    if (!nonempty(run?.runId)) return rejected('identity_unavailable');
    if (legacy || !run.ready) return rejected('not_ready');
    if (request.expectedSessionId !== undefined && request.expectedSessionId !== run.sessionId) return rejected('identity_unavailable');
    const row = { requestId: request.requestId, reason: 'manual_restart', acceptedAt: this.now(), runIds: [run.runId],
      mode, expectedRunId: run.runId };
    if (Object.hasOwn(request, 'sessionGroup')) row.sessionGroup = group;
    this.store.write([...rows, row]);
    return { ok: true, result: 'accepted' };
  }
  async release(request) {
    const reject = reason => ({ ok: false, result: 'rejected', reason });
    if ((await this.readMode()).mode !== 'multi') return reject('not_multi');
    if (await this.db.getModeTransition() || await this.db.getDrainFence('*')) return reject('transition_open');
    const run = await this.readRun(request.sessionGroup);
    const external = request.type === 'stop_group';
    if (external && !run) return { ok: true, result: 'not_running' };
    if (!external && run?.runId !== request.expectedRunId) return reject('run_changed');
    if (!run.ready || !nonempty(run.runId)) return reject('not_ready');
    const fence = await this.db.getDrainFence(request.sessionGroup);
    if (fence && (fence.reason !== 'release' || fence.runId !== run.runId)) return reject('other_fence');
    const rows = this.store.read();
    if (rows.some(row => row.reason === 'manual_restart' &&
      (row.mode === 'single' ? 'origin' : row.sessionGroup ?? 'origin') === request.sessionGroup)) return reject('manual_restart_pending');
    const scene = { ...run, sessionGroup: request.sessionGroup };
    let result;
    if (external && request.interrupt) result = await this.interruptRelease(scene, fence);
    else if (fence) result = { ok: true, result: 'already_accepted' };
    else result = await this.requestRelease(scene, { external });
    return external && result.ok ? { ...result, runId: run.runId } : result;
  }

}
