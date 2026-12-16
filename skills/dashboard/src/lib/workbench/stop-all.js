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
  if ((sandbox && !stop || Object.hasOwn(body, 'runId') && stop) &&
      (typeof body.runId !== 'string' || !body.runId.trim())) throw invalid('Invalid run target');
  if ((sandbox && Object.hasOwn(body, 'sessionId') || stop && body.sessionId != null) &&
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
  return `[System note] The owner stopped all of your earlier replies in this conversation at ${parts.hour}:${parts.minute} (${offset}). ` +
    'Do not continue the interrupted task or any earlier unanswered message; if background tasks you started are still running, stop them. ' +
    'Handle new messages normally from this one on; if a new message explicitly asks you to continue earlier work, follow it.';
}

export function loadQueueCancellationStore(zylosDir) {
  return import(pathToFileURL(path.join(zylosDir, '.claude', 'skills', 'comm-bridge', 'scripts', 'c4-db.js')).href);
}

export async function stopAll(store, group, body, submitEscape, now) {
  const requestId = body.requestId.toLowerCase();
  const initial = body.runId
    ? { status: 'unknown', reason: 'RESULT_UNKNOWN', controlId: null }
    : { status: 'skipped', reason: 'no_target', controlId: null };
  const saved = store.cancelQueued(group, { requestId, notice: body.notice ?? defaultStopNotice(now()), interrupt: initial });
  if (saved.cancel.replayed || !body.runId) return { ...saved, ok: true };

  // The cancellation is committed before Escape. A replay during submission
  // reads the durable unknown result and never submits a second key.
  let legacy;
  try { legacy = await submitEscape(); } catch { return { ...saved, ok: true }; }
  const interrupt = legacy.ok
    ? { status: 'queued', reason: null, controlId: legacy.controlId }
    : legacy.unknown || legacy.submission === 'unknown' ? initial : {
      status: 'rejected', reason: legacy.rejectionCode ?? legacy.error?.code ?? legacy.error ?? 'RESULT_UNKNOWN',
      controlId: null, currentRunId: legacy.currentRunId ?? null,
    };
  const { ok, error, ...fields } = legacy;
  const result = { ...fields, ...saved, interrupt };
  try { store.recordQueueCancellationInterrupt(group, requestId, result); }
  catch { return { ...saved, ok: true }; }
  return { ...result, ok: true };
}
