import { assertNoUpgrade } from './upgrade-block.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export const DEFAULT_START_TIMEOUT_SECONDS = 60;
const POLL_MS = 250;

export async function submitGroupStart({ sessionGroup, runtime, model, effort, credential, evictExempt, ttlExempt }, {
  submit, deadlineAt, socketPath, uuid = randomUUID, zylosDir,
}) {
  if (runtime !== undefined || model !== undefined || effort !== undefined || credential !== undefined) assertNoUpgrade({ zylosDir });
  const request = { version: 1, type: 'start_group', requestId: `start-${uuid()}`, sessionGroup };
  for (const [key, value] of Object.entries({ runtime, model, effort, credential, evictExempt, ttlExempt })) {
    if (value !== undefined) request[key] = value;
  }
  return { requestId: request.requestId, ...await submit(request, { deadlineAt, ...(socketPath ? { socketPath } : {}) }) };
}

export async function waitForGroupStart(db, sessionGroup, { deadlineAt, now = Date.now, sleep = delay } = {}) {
  for (;;) {
    const slot = db.listSlotOccupancy().find(row => row.sessionGroup === sessionGroup && row.state === 'running');
    if (slot && !db.listPendingContinuations().some(row => row.sessionGroup === sessionGroup)) return slot;
    const remaining = deadlineAt - now();
    if (remaining <= 0) return null;
    await sleep(Math.min(POLL_MS, remaining));
  }
}
