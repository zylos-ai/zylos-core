import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { parseSessionGroup } from '../../skills/comm-bridge/scripts/c4-session-group.js';

export const DEFAULT_START_TIMEOUT_SECONDS = 60;
export const MAX_START_TIMEOUT_SECONDS = 600;
const POLL_MS = 250;

// Each result has its own exit code; stdout always carries one JSON line.
export const START_EXIT_CODES = Object.freeze({ started: 0, error: 1, already_running: 3, no_capacity: 4, timeout: 5 });

export function parseGroupStartArgs(args) {
  const options = { evictExempt: false, timeoutSeconds: DEFAULT_START_TIMEOUT_SECONDS };
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (seen.has(flag)) throw new Error(`Duplicate option ${flag}`);
    seen.add(flag);
    if (flag === '--evict-exempt') { options.evictExempt = true; continue; }
    const value = args[i + 1];
    if (!['--group', '--timeout'].includes(flag) || value === undefined || value.startsWith('--')) {
      throw new Error('Usage: zylos group start --group <group> [--evict-exempt] [--timeout <seconds>]');
    }
    i++;
    if (flag === '--group') options.sessionGroup = value;
    else {
      if (!/^[1-9][0-9]*$/.test(value) || Number(value) > MAX_START_TIMEOUT_SECONDS) {
        throw new Error(`--timeout must be a whole number of seconds from 1 to ${MAX_START_TIMEOUT_SECONDS}`);
      }
      options.timeoutSeconds = Number(value);
    }
  }
  if (!options.sessionGroup) throw new Error('--group is required');
  if (options.sessionGroup === 'origin' || !parseSessionGroup(options.sessionGroup)) throw new Error('Choose a session group other than origin');
  return options;
}

/** Ask the supervisor to start a group without a message, then wait for the new run to become ready. */
export async function runGroupStartCli(args, { io = process, submit, db, now = Date.now, sleep = delay } = {}) {
  const write = result => {
    io.stdout.write(`${JSON.stringify(result)}\n`);
    return START_EXIT_CODES[result.result];
  };
  let options;
  try { options = parseGroupStartArgs(args); }
  catch (cause) { return write({ result: 'error', code: 'INVALID_ARGUMENT', message: cause.message }); }
  const { sessionGroup, evictExempt, timeoutSeconds } = options;
  const deadlineAt = now() + timeoutSeconds * 1000;
  submit ??= (await import('./am-sock-client.js')).submit;
  db ??= await import('../../skills/comm-bridge/scripts/c4-db.js');
  const markExempt = runId => evictExempt ? db.markSlotEvictExempt(sessionGroup, { runId }).marked : false;
  try {
    const request = { version: 1, type: 'start_group', requestId: `start-${randomUUID()}`, sessionGroup };
    const response = await submit(request, { deadlineAt });
    if (response.kind !== 'accepted') {
      const code = response.reply?.reason ?? response.reply?.code ?? response.kind;
      return write({ result: 'error', sessionGroup, code,
        message: response.sent && !response.reply ? 'The supervisor did not answer; the group may still start' : 'The supervisor did not accept the start request' });
    }
    const { result, runId } = response.reply;
    if (result === 'already_running') return write({ result, sessionGroup, runId, evictExempt: markExempt(runId) });
    if (result === 'no_capacity') return write({ result, sessionGroup });
    // Accepted: the Router starts the group from its pending-start mark. A started run clears
    // that mark once it is observed ready.
    for (;;) {
      const slot = db.listSlotOccupancy().find(row => row.sessionGroup === sessionGroup && row.state === 'running');
      if (slot && !db.listPendingContinuations().some(row => row.sessionGroup === sessionGroup)) {
        return write({ result: 'started', sessionGroup, runId: slot.runId, evictExempt: markExempt(slot.runId) });
      }
      const remaining = deadlineAt - now();
      if (remaining <= 0) return write({ result: 'timeout', sessionGroup, timeoutSeconds });
      await sleep(Math.min(POLL_MS, remaining));
    }
  } catch (cause) {
    return write({ result: 'error', sessionGroup, code: cause.code ?? 'GROUP_START_FAILED', message: cause.message });
  }
}
