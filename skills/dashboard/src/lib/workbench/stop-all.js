import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readJsonBody } from '../http.js';
import { SANDBOX_GROUP_CONTROL_LIMIT } from '../../../public/js/wb/sandbox-profile.js';

const invalid = (message, code = 'INVALID_ARGUMENT') => Object.assign(new Error(message), { code, statusCode: 400 });
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const stopFields = ['cancelQueued', 'requestId', 'notice'];

export function validateInterruptBody(body, { sandbox = false } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('A target object is required');
  if (sandbox && Object.keys(body).some(key => !['runId', 'sessionId', ...stopFields].includes(key))) {
    throw invalid('Unknown interrupt option');
  }
  if (Object.hasOwn(body, 'cancelQueued') && typeof body.cancelQueued !== 'boolean') throw invalid('cancelQueued must be a boolean');
  const stop = body.cancelQueued === true;
  if (Object.hasOwn(body, 'notice')) {
    const notice = typeof body.notice === 'string' ? body.notice.trim() : '';
    if (!stop || !notice || [...notice].length > 500 || /[<>\p{Cc}\p{Zl}\p{Zp}]/u.test(body.notice)) {
      throw invalid('notice requires cancelQueued and must contain 1 to 500 characters on one line without angle brackets or control characters', 'INVALID_NOTICE');
    }
  }
  if (stop && (typeof body.requestId !== 'string' || !uuid.test(body.requestId))) throw invalid('requestId must be a UUID');
  if (Object.hasOwn(body, 'runId') &&
      (typeof body.runId !== 'string' || !body.runId.trim())) throw invalid('Invalid run target');
  if (Object.hasOwn(body, 'sessionId') && (sandbox || body.sessionId !== null) &&
      (typeof body.sessionId !== 'string' || !body.sessionId.trim())) throw invalid('Invalid session target');
}

export async function readSandboxControlBody(req, action) {
  const invalidTarget = () => invalid('Expected a runId and an optional sessionId');
  const body = await readJsonBody(req, SANDBOX_GROUP_CONTROL_LIMIT).catch(error => {
    throw error.status === 400 ? invalidTarget() : error;
  });
  if (action === 'interrupt') validateInterruptBody(body, { sandbox: true });
  else if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(field => field !== 'runId' && field !== 'sessionId') ||
      typeof body.runId !== 'string' || !body.runId.trim() ||
      (Object.hasOwn(body, 'sessionId') && (typeof body.sessionId !== 'string' || !body.sessionId.trim()))) {
    throw invalidTarget();
  }
  return body;
}

export function defaultStopNotice(at) {
  const format = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset',
  });
  const parts = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, value]));
  const offset = parts.timeZoneName.slice(3).replace('−', '-') || '+00:00';
  return `[System note] The user stopped your current work in this conversation at ${parts.hour}:${parts.minute} (${offset}). ` +
    'If you were handling a request, stop it, do not resume it, and stop any background tasks you started for it; do not send the user a reply about this. ' +
    'Only that one task is stopped: to-dos you promised to do at a later time, scheduled tasks and other conversations continue as planned. Handle new messages normally.';
}

export function loadQueueCancellationStore(zylosDir) {
  return import(pathToFileURL(path.join(zylosDir, '.claude', 'skills', 'comm-bridge', 'scripts', 'c4-db.js')).href);
}

async function prepareCurrentInterrupt(store, targetGroup, body) {
  try {
    const current = await store.observeCurrentInterruptTarget(targetGroup);
    return { targetBinding: current.targetBinding, deduplicate: true, sendNotice: Boolean(current.sessionId),
      runId: current.runId, sessionId: current.sessionId };
  } catch (error) {
    if (error.code === 'TARGET_NOT_RUNNING' && body.cancelQueued && !body.runId) {
      return { interrupt: { status: 'skipped', reason: 'no_target', controlId: null } };
    }
    return { rejectionMessage: error.message || 'Could not observe the current session',
      interrupt: { status: 'rejected', reason: error.code ?? 'RESULT_UNKNOWN',
      controlId: null, currentRunId: error.runId ?? null } };
  }
}

function interruptResponse(group, saved) {
  const { escapeData, rejectionMessage, interrupt, ...fieldsSaved } = saved;
  const result = fieldsSaved.cancel ? { ...fieldsSaved, interrupt } : fieldsSaved;
  if (interrupt?.status === 'skipped' || (!escapeData && !rejectionMessage)) {
    return { ...result, ok: Boolean(result.cancel) };
  }
  const rejection = escapeData ? null : interrupt;
  const first = { ok: !rejection, ...(escapeData ? { data: escapeData } : {
    error: { code: rejection.reason, message: rejectionMessage },
  }), controlId: escapeData?.id ?? null, control: 'escape',
    submission: rejection ? 'rejected' : 'submitted', rejectionCode: rejection?.reason ?? null,
    currentRunId: rejection?.currentRunId ?? null };
  if (group === 'origin') first.targetChanged = Boolean(rejection && rejection.reason.startsWith('TARGET_'));
  const { ok, error, ...fields } = first;
  return { ...fields, steps: [first], ...result, ok: ok || Boolean(result.cancel),
    ...(!result.cancel && error ? { error } : {}),
    ...(group === 'origin' ? { messageKey: ok ? 'result.interrupt_submitted' : 'result.control_rejected',
      messageParams: { code: first.rejectionCode ?? 'unknown' } } : {}) };
}

export async function interruptSession(store, group, body, { targetGroup, onInterrupt = () => {}, now = Date.now }) {
  const requestId = body.cancelQueued ? body.requestId.toLowerCase() : null;
  if (requestId) {
    const previous = store.getQueueCancellationReplay(group, requestId);
    if (previous) return interruptResponse(group, previous);
  }
  const { runId, sessionId, ...escape } = await prepareCurrentInterrupt(store, targetGroup, body);
  const notice = body.notice?.trim() ?? defaultStopNotice(now());
  let saved;
  if (requestId) {
    saved = store.cancelQueued(group, { requestId, notice, ...escape });
  } else if (escape.targetBinding) {
    const escapeData = store.queueBoundInterrupt(group, { ...escape, notice: escape.sendNotice ? notice : undefined });
    saved = { escapeData, interrupt: { status: 'queued', reason: null, controlId: escapeData.id } };
  } else {
    saved = escape;
  }
  if (!saved.cancel?.replayed && saved.interrupt.status === 'queued') {
    try { onInterrupt({ sessionGroup: group, runId, sessionId,
      controlId: saved.interrupt.controlId, at: now() }); } catch { /* Recording cannot change the result. */ }
  }
  return interruptResponse(group, saved);
}
