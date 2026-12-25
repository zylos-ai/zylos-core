import { setTimeout as delay } from 'node:timers/promises';
import { parseSessionGroup } from '../../skills/comm-bridge/scripts/c4-session-group.js';
import { submitGroupStop } from './group-stop.js';

const DEFAULT_TIMEOUT_SECONDS = 300;
const MAX_TIMEOUT_SECONDS = 600;
const POLL_MS = 250;

export const STOP_EXIT_CODES = Object.freeze({ stopped: 0, error: 1, timeout: 5, not_running: 6 });

const rejectionMessages = {
  not_multi: 'Group stop requires multi-session mode',
  transition_open: 'A mode transition or global drain is in progress',
  not_ready: 'The group run is not ready',
  other_fence: 'The group is being drained or its run changed during the stop request',
  manual_restart_pending: 'A manual restart is pending for this group',
  requests_unreadable: 'The supervisor could not read pending restart requests',
  entry_not_open: 'The supervisor is not accepting requests',
  invalid_request: 'The supervisor did not recognize the stop request. Restart the supervisor if Core was just upgraded',
};

export function parseGroupStopArgs(args) {
  const options = { interrupt: false, timeoutSeconds: DEFAULT_TIMEOUT_SECONDS };
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (seen.has(flag)) throw new Error(`Duplicate option ${flag}`);
    seen.add(flag);
    if (flag === '--interrupt') {
      options.interrupt = true;
      continue;
    }
    const value = args[++i];
    if (!['--group', '--timeout'].includes(flag) || value === undefined || value.startsWith('--')) {
      throw new Error('Usage: zylos group stop --group <group> [--interrupt] [--timeout <seconds>]');
    }
    if (flag === '--group') options.sessionGroup = value;
    else {
      if (!/^[1-9][0-9]*$/.test(value) || Number(value) > MAX_TIMEOUT_SECONDS) {
        throw new Error(`--timeout must be a whole number of seconds from 1 to ${MAX_TIMEOUT_SECONDS}`);
      }
      options.timeoutSeconds = Number(value);
    }
  }
  if (!options.sessionGroup) throw new Error('--group is required');
  if (!parseSessionGroup(options.sessionGroup)) throw new Error('Invalid session group');
  if (options.sessionGroup === 'origin') {
    throw Object.assign(new Error('Choose a session group other than origin'), { code: 'origin_forbidden' });
  }
  return options;
}

export async function runGroupStopCli(args, { io = process, submit, db, now = Date.now, sleep = delay } = {}) {
  const write = result => {
    io.stdout.write(`${JSON.stringify(result)}\n`);
    return STOP_EXIT_CODES[result.result];
  };
  let options;
  try { options = parseGroupStopArgs(args); }
  catch (cause) { return write({ result: 'error', code: cause.code ?? 'INVALID_ARGUMENT', message: cause.message }); }

  const { sessionGroup, timeoutSeconds } = options;
  const deadlineAt = now() + timeoutSeconds * 1000;
  try {
    submit ??= (await import('./am-sock-client.js')).submit;
    const response = await submitGroupStop(options, { submit, deadlineAt });
    if (response.kind !== 'accepted') {
      const code = response.reply?.reason ?? response.reply?.code ?? response.kind;
      const message = response.sent && !response.reply
        ? 'No valid supervisor reply was received. The group may still stop'
        : rejectionMessages[code] ?? 'The supervisor did not accept the stop request';
      return write({ result: 'error', sessionGroup, code, message });
    }
    const { result, runId } = response.reply;
    if (result === 'not_running') return write({ result, sessionGroup });
    db ??= await import('../../skills/comm-bridge/scripts/c4-db.js');

    for (;;) {
      const [ending] = db.listRunEndings([sessionGroup]);
      if (ending?.runId === runId && !db.listSlotOccupancy().some(slot =>
        slot.sessionGroup === sessionGroup && slot.runId === runId && slot.state === 'running')) {
        return write({ result: 'stopped', sessionGroup, runId });
      }
      const remaining = deadlineAt - now();
      if (remaining <= 0) break;
      await sleep(Math.min(POLL_MS, remaining));
    }
    return write({ result: 'timeout', sessionGroup, timeoutSeconds,
      message: 'The original run was not confirmed to have exited before the deadline. The stop request may still be waiting or may have been cancelled. You can retry with --interrupt' });
  } catch (cause) {
    return write({ result: 'error', sessionGroup, code: cause.code ?? 'GROUP_STOP_FAILED', message: cause.message });
  }
}
