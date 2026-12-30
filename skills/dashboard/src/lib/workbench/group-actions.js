import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout } from 'node:timers/promises';
import crypto from 'node:crypto';
import path from 'node:path';
import { loadCoreModule as defaultLoadCoreModule } from '../core-modules.js';
import { handleCoreAction as defaultHandleCoreAction } from '../core-actions.js';
import { parseSessionGroup } from '../../../../comm-bridge/scripts/c4-session-group.js';
import { interruptSession, loadQueueCancellationStore, validateInterruptBody } from './stop-all.js';

function parse(text) {
  try {
    const value = JSON.parse(text);
    return typeof value?.ok === 'boolean' ? value : null;
  } catch { return null; }
}
const invalid = (code, message, statusCode = 400) => Object.assign(new Error(message), { code, statusCode });
const startFields = new Set(['runtime', 'model', 'effort', 'credential', 'evictExempt']);

function validateStartBody(body) {
  if (Object.keys(body).some(key => !startFields.has(key)) ||
      ['runtime', 'model', 'effort'].some(key => Object.hasOwn(body, key) && typeof body[key] !== 'string') ||
      (Object.hasOwn(body, 'credential') && (typeof body.credential !== 'string' || !body.credential.trim())) ||
      (Object.hasOwn(body, 'evictExempt') && typeof body.evictExempt !== 'boolean')) {
    throw invalid('INVALID_ARGUMENT', 'Invalid group start options');
  }
}

// A start that names a credential answers only with these codes and this wording; anything else is
// GROUP_START_FAILED. The list follows Core's start replies and is checked again against Core's final contract.
export const CREDENTIAL_START_ERRORS = Object.freeze({
  CREDENTIAL_NOT_FOUND: 'The selected credential no longer exists',
  CREDENTIAL_RUNTIME_MISMATCH: 'The selected credential belongs to a different engine',
  CREDENTIAL_OVERRIDDEN: "The engine's own settings on this machine override the selected credential",
  CREDENTIAL_UNAVAILABLE: 'Credential storage could not be read',
  START_ADMISSION_CLOSED: 'Session groups cannot be started right now',
  INSTANCE_ROOT_MISMATCH: 'Core instance root does not match this Dashboard',
  UPGRADE_IN_PROGRESS: 'A Core upgrade is in progress; try again after it finishes',
  UPGRADE_STATE_UNREADABLE: 'The Core upgrade state could not be read',
  INVALID_ARGS: 'Core did not accept the start options',
  CONFIG_UNREADABLE: 'The configuration could not be read',
  IDENTITY_UNAVAILABLE: 'The session group could not be identified',
  RESULT_UNKNOWN: 'The result of the start is unknown',
  GROUP_START_FAILED: 'The session group could not be started',
  // Transport results of the start request, kept as they are so the status and the unknown result stay what a start
  // without a credential reports.
  connect_failed: 'The start request could not reach the activity monitor',
  deadline_exceeded: 'The start request timed out; its result is unknown',
  timeout: 'The start request timed out; its result is unknown',
  no_reply: 'The start request got no reply; its result is unknown',
  invalid_reply: 'The start request got an unreadable reply; its result is unknown',
});
// The reasons the supervisor gives when it refuses a start (supervisor-lifecycle.js requestStart): codes only, so they
// pass as they are, which keeps the status a start without a credential gets.
const START_REJECTIONS = new Set(['SESSION_GROUP_INVALID', 'INVALID_ARGS', 'RUNTIME_UNSUPPORTED', 'MODEL_PAIR_REQUIRED',
  'MODEL_CONFIG_INVALID', 'CONFIG_UNREADABLE', 'start_config_conflict', 'not_multi', 'transition_open', 'fence_conflict',
  'DB_BUSY', 'DB_WRITE_FAILED', 'identity_unavailable', 'capacity_unavailable', 'requests_unreadable', 'CREDENTIAL_NOT_FOUND',
  'CREDENTIAL_RUNTIME_MISMATCH', 'CREDENTIAL_OVERRIDDEN', 'CREDENTIAL_UNAVAILABLE']);
// The codes the supervisor's entry answers with before it takes a request (supervisor-admission.js): they also pass as
// they are.
const ENTRY_CODES = new Set(['entry_not_open', 'invalid_request']);
const START_RESULTS = new Set(['accepted', 'already_running', 'no_capacity', 'rejected']);
const SUBMISSIONS = new Set(['rejected', 'not_submitted', 'unknown']);

/** The start result when the request named a credential: the existing shape, rebuilt from known fields only. */
export function projectCredentialStart(result) {
  const requestId = typeof result?.requestId === 'string' ? result.requestId : null;
  // What the supervisor decided: started, already running (with its run and exemption marks), queued for capacity.
  const outcome = {
    ...(START_RESULTS.has(result?.result) ? { result: result.result } : {}),
    ...(typeof result?.runId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(result.runId) ? { runId: result.runId } : {}),
    ...(typeof result?.evictExempt === 'boolean' ? { evictExempt: result.evictExempt } : {}),
    ...(typeof result?.ttlExempt === 'boolean' ? { ttlExempt: result.ttlExempt } : {}),
  };
  if (result?.ok === true && result.submission === 'accepted') return { ok: true, submission: 'accepted', requestId, ...outcome };
  const raw = result?.error;
  const reason = result?.submission === 'rejected' && START_REJECTIONS.has(result.reason) ? result.reason : null;
  const entry = result?.submission === 'rejected' && ENTRY_CODES.has(result.code) ? result.code : null;
  const code = typeof raw === 'string' ? raw : raw?.code ?? reason ?? entry;
  const known = typeof code === 'string' && (Object.hasOwn(CREDENTIAL_START_ERRORS, code) || START_REJECTIONS.has(code) ||
    ENTRY_CODES.has(code)) ? code : 'GROUP_START_FAILED';
  const error = { code: known, message: CREDENTIAL_START_ERRORS[known] ?? 'Core refused the start' };
  if (raw && typeof raw === 'object') {
    // `persisted` is a flag or the configuration keys already saved; `waiting` a flag or the sessions an upgrade waits for.
    if ([true, false, null].includes(raw.persisted) || (Array.isArray(raw.persisted) && raw.persisted.length <= 8 &&
        raw.persisted.every(key => typeof key === 'string' && /^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(key)))) {
      error.persisted = Array.isArray(raw.persisted) ? [...raw.persisted] : raw.persisted;
    }
    if (typeof raw.phase === 'string' && /^[a-z_]{1,32}$/.test(raw.phase)) error.phase = raw.phase;
    if (typeof raw.waiting === 'boolean' || (Number.isSafeInteger(raw.waiting) && raw.waiting >= 0)) error.waiting = raw.waiting;
  }
  return { ok: false, submission: SUBMISSIONS.has(result?.submission) ? result.submission : 'unknown',
    unknown: result?.unknown === true, requestId, ...outcome, ...(reason ? { reason } : {}), error };
}

const uncertain = message => ({ ok: false, unknown: true, error: { code: 'RESULT_UNKNOWN', message } });

/** Submit a snapshot-bound operation once; admission remains owned by Core. */
export function createGroupActions({ zylosDir, config = { zylosDir },
  loadCoreModule = defaultLoadCoreModule, handleCoreAction = defaultHandleCoreAction,
  execute = promisify(execFile), env = process.env, now = Date.now,
  sleep = setTimeout, uuid = crypto.randomUUID, onInterrupt = () => {},
  loadCancellationStore = loadQueueCancellationStore } = {}) {
  const childEnv = { ...env, ZYLOS_DIR: zylosDir };
  delete childEnv.ZYLOS_SESSION_GROUP;
  async function control(content, target) {
    const script = path.join(zylosDir, '.claude', 'skills', 'comm-bridge', 'scripts', 'c4-control.js');
    const argv = [script, 'enqueue', '--content', content, '--priority', '0', '--bypass-state',
      '--no-ack-suffix', '--group', target.sessionGroup, '--target-run', target.runId,
      ...(target.sessionId ? ['--expected-session', target.sessionId] : []), '--json'];
    let reply;
    try {
      const { stdout } = await execute(process.execPath, argv,
        { env: childEnv, timeout: 15000, maxBuffer: 1024 * 1024 });
      reply = parse(stdout) ?? uncertain('Core returned no result envelope');
    } catch (error) {
      reply = parse(error.stdout) ?? uncertain(error.message ?? 'Core command failed');
    }
    if (reply.ok && !Number.isSafeInteger(reply.data?.id)) reply = uncertain('Core returned no control identifier');
    return { ...reply, controlId: reply.data?.id ?? null,
      submission: reply.ok ? 'submitted' : reply.unknown ? 'unknown' : 'rejected',
      rejectionCode: reply.error?.code ?? null,
      currentRunId: reply.error?.runId ?? null };
  }
  async function groupAction(key, action, body = {}) {
    const result = await runGroupAction(key, action, body);
    const namesCredential = action === 'start' && body && typeof body === 'object' && Object.hasOwn(body, 'credential');
    return namesCredential ? projectCredentialStart(result) : result;
  }
  async function runGroupAction(key, action, body = {}) {
    if (!['interrupt', 'chop-chop', 'restart', 'start', 'stop'].includes(action)) throw invalid('UNKNOWN_ACTION', 'Unknown group action');
    if (!parseSessionGroup(key)) throw invalid('SESSION_GROUP_INVALID', 'Invalid session group');
    if (key === 'origin') {
      if (action === 'start' || action === 'stop') throw invalid('SESSION_GROUP_INVALID', 'Choose a session group other than origin');
      return handleCoreAction(action === 'restart' ? 'restart-session' : action, body, config);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('INVALID_ARGUMENT', 'A target object is required');
    if (action === 'start') validateStartBody(body);
    if (action === 'stop' && Object.entries(body).some(([key, value]) => key !== 'interrupt' || typeof value !== 'boolean')) {
      throw invalid('INVALID_ARGUMENT', 'Invalid group stop options');
    }
    if (body.sessionId !== undefined && body.sessionId !== null &&
        (typeof body.sessionId !== 'string' || !body.sessionId)) throw invalid('INVALID_ARGUMENT', 'Invalid session target');
    const coreConfig = await loadCoreModule('config.js');
    if (coreConfig.readSessionMode().mode !== 'multi') throw invalid('not_multi', 'Group actions require multi mode', 409);
    if (['start', 'stop', 'restart'].includes(action)) {
      if (coreConfig.ZYLOS_DIR && path.resolve(coreConfig.ZYLOS_DIR) !== path.resolve(zylosDir)) {
        return { ok: false, submission: 'not_submitted',
          error: { code: 'INSTANCE_ROOT_MISMATCH', message: 'Core instance root does not match this Dashboard' } };
      }
    }
    if (action === 'start' || action === 'stop') {
      const { submit } = await loadCoreModule('am-sock-client.js');
      const submitAction = action === 'start'
        ? (await loadCoreModule('group-start.js')).submitGroupStart
        : (await loadCoreModule('group-stop.js')).submitGroupStop;
      const socketPath = path.join(zylosDir, 'activity-monitor', 'am.sock');
      try {
        const { kind, sent, reply, requestId } = await submitAction({ ...body, sessionGroup: key }, {
          submit, deadlineAt: now() + 10000, socketPath, uuid, zylosDir,
        });
        if (kind === 'accepted' || kind === 'rejected') {
          return { ...reply, ok: kind === 'accepted', requestId, submission: kind };
        }
        return { ok: false, requestId, submission: sent ? 'unknown' : 'not_submitted', unknown: Boolean(sent), error: kind };
      } catch (error) {
        return { ok: false, submission: 'not_submitted',
          error: { code: error.code ?? (action === 'start' ? 'GROUP_START_FAILED' : 'GROUP_STOP_FAILED'), message: error.message, ...(error.persisted !== undefined && { persisted: error.persisted }),
            ...(error.phase !== undefined && { phase: error.phase }), ...(error.waiting !== undefined && { waiting: error.waiting }) } };
      }
    }
    if (typeof body.runId !== 'string' || !body.runId) throw invalid('TARGET_REQUIRED', 'Refresh and confirm the current group run');
    const target = { sessionGroup: key, runId: body.runId, sessionId: body.sessionId ?? null };
    if (action === 'chop-chop') {
      const { nudgeSession } = await loadCoreModule('session-nudge.js');
      return nudgeSession({ enqueue: content => control(content, target), delay: sleep });
    }
    const { submit, lookupRestartRequest } = await loadCoreModule('am-sock-client.js');
    const requestId = uuid(), deadlineAt = now() + 10000;
    const request = { version: 1, type: 'manual_restart', requestId, sessionGroup: key,
      expectedRunId: target.runId, ...(target.sessionId ? { expectedSessionId: target.sessionId } : {}) };
    let result;
    try { result = await submit(request, { deadlineAt, socketPath: path.join(zylosDir, 'activity-monitor', 'am.sock') }); }
    catch (error) { return { ...uncertain(error.message ?? 'Supervisor reply unavailable'), requestId, submission: 'unknown' }; }
    if (result.kind === 'accepted' || result.kind === 'rejected') {
      return { ...result.reply, ok: result.kind === 'accepted', requestId, submission: result.kind };
    }
    const notSubmitted = result.kind === 'connect_failed' || (result.kind === 'deadline_exceeded' && !result.sent);
    let completion = 'unknown';
    if (!notSubmitted) {
      try { completion = await lookupRestartRequest(requestId, { deadlineAt }); }
      catch { completion = 'unknown'; }
    }
    if (completion === 'deadline_exceeded') completion = 'unknown';
    return { ok: false, requestId, submission: notSubmitted ? 'not_submitted' : 'unknown',
      completion, unknown: !notSubmitted, error: result.kind };
  }
  return async (key, action, body = {}) => {
    if (action !== 'interrupt' || key === 'origin' && (!body || typeof body !== 'object' || Array.isArray(body))) {
      return groupAction(key, action, body);
    }
    validateInterruptBody(body);
    if (!parseSessionGroup(key)) throw invalid('SESSION_GROUP_INVALID', 'Invalid session group');
    const { readSessionMode } = await loadCoreModule('config.js');
    const { mode, keyPresent } = readSessionMode();
    if (key !== 'origin' && mode !== 'multi') throw invalid('not_multi', 'Group actions require multi mode', 409);
    if (key === 'origin' && body.sessionGroup !== undefined && body.sessionGroup !== (mode === 'multi' ? 'origin' : null)) {
      throw invalid('TARGET_SCOPE_MISMATCH', 'Refresh the Origin target before submitting');
    }
    const store = await loadCancellationStore(zylosDir);
    try {
      return await interruptSession(store, key, body, {
        targetGroup: key === 'origin' && !keyPresent ? null : key,
        onInterrupt, now,
      });
    }
    catch (error) {
      if (error.code === 'INVALID_ARGUMENT') throw invalid(error.code, error.message);
      if (error.code === 'SESSION_GROUP_NOT_FOUND') throw invalid(error.code, error.message, 404);
      if (error.code === 'not_multi') throw invalid(error.code, error.message, 409);
      throw error;
    }
  };
}
