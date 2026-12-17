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
  return `[System note] The user stopped your current work in this conversation at ${parts.hour}:${parts.minute} (${offset}). ` +
    'If you were handling a request, stop it, do not resume it, and stop any background tasks you started for it; no reply is needed. ' +
    'Only that one task is stopped: to-dos you promised to do at a later time, scheduled tasks and other conversations continue as planned. Handle new messages normally.';
}

export function loadQueueCancellationStore(zylosDir) {
  return import(pathToFileURL(path.join(zylosDir, '.claude', 'skills', 'comm-bridge', 'scripts', 'c4-db.js')).href);
}

async function sendReceipts(zylosDir, cancelled, requestId) {
  const module = path.join(zylosDir, '.claude', 'skills', 'comm-bridge', 'scripts', 'c4-status-notice.js');
  const { sendQueueCancellationReceipts } = await import(pathToFileURL(module).href);
  await sendQueueCancellationReceipts(cancelled, requestId);
}

async function prepareEscape(store, targetGroup, body) {
  if (!body.runId) return { interrupt: { status: 'skipped', reason: 'no_target', controlId: null } };
  try {
    const targetBinding = await store.buildTargetBinding({
      sessionGroup: targetGroup, expectedRunId: body.runId, expectedSessionId: body.sessionId,
    });
    return { targetBinding };
  } catch (error) {
    return { interrupt: {
      status: 'rejected', reason: error.code ?? 'RESULT_UNKNOWN', controlId: null,
      currentRunId: error.runId ?? null,
    } };
  }
}

export async function prepareCurrentInterrupt(store, targetGroup, body) {
  try {
    const current = await store.observeCurrentInterruptTarget(targetGroup);
    return { targetBinding: current.targetBinding, deduplicate: true, sendNotice: current.busy,
      runId: current.runId, sessionId: current.sessionId };
  } catch (error) {
    if (error.code === 'TARGET_NOT_RUNNING' && !body.runId) {
      return { interrupt: { status: 'skipped', reason: 'no_target', controlId: null } };
    }
    return { interrupt: { status: 'rejected', reason: error.code ?? 'RESULT_UNKNOWN',
      controlId: null, currentRunId: error.runId ?? null } };
  }
}

function stopResponse(group, saved) {
  const { escapeData, ...result } = saved;
  if (!escapeData) return { ...result, ok: true };
  const first = { ok: true, data: escapeData, controlId: escapeData.id, control: 'escape',
    submission: 'submitted', rejectionCode: null, currentRunId: null };
  if (group === 'origin') first.targetChanged = false;
  const { ok, ...fields } = first;
  return { ...fields, steps: [first], ...result, ok,
    ...(group === 'origin' ? { messageKey: 'result.interrupt_submitted', messageParams: { code: 'unknown' } } : {}) };
}

export async function stopAll(store, group, body, { targetGroup, onInterrupt, now, zylosDir,
  prepareInterrupt = prepareEscape,
  sendCancellationReceipts = (cancelled, requestId) => sendReceipts(zylosDir, cancelled, requestId) }) {
  const requestId = body.requestId.toLowerCase();
  const previous = store.getQueueCancellationReplay(group, requestId);
  if (previous) return stopResponse(group, previous);

  const { runId = body.runId, sessionId = body.sessionId ?? null, ...escape } = await prepareInterrupt(store, targetGroup, body);
  const saved = store.cancelQueued(group, { requestId, notice: body.notice ?? defaultStopNotice(now()), ...escape });
  if (!saved.cancel.replayed) {
    if (group !== 'origin' && saved.interrupt.status === 'queued') {
      try { onInterrupt({ sessionGroup: group, runId, sessionId,
        controlId: saved.interrupt.controlId, at: now() }); } catch { /* Recording cannot change the result. */ }
    }
    if (saved.cancel.count > 0) {
      void Promise.resolve().then(() => sendCancellationReceipts(saved.cancel.cancelled, requestId))
        .catch(error => console.error('Could not send queue cancellation receipts:', error.message));
    }
  }
  return stopResponse(group, saved);
}
