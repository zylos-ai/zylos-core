import { parseSessionGroup } from '../../skills/comm-bridge/scripts/c4-session-group.js';
import { DEFAULT_START_TIMEOUT_SECONDS, submitGroupStart, waitForGroupStart } from './group-start.js';

export { DEFAULT_START_TIMEOUT_SECONDS };
export const MAX_START_TIMEOUT_SECONDS = 600;

// Each result has its own exit code; stdout always carries one JSON line.
export const START_EXIT_CODES = Object.freeze({ started: 0, error: 1, already_running: 3, no_capacity: 4, timeout: 5 });

export function parseGroupStartArgs(args) {
  const options = { evictExempt: false, ttlExempt: false, timeoutSeconds: DEFAULT_START_TIMEOUT_SECONDS };
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (seen.has(flag)) throw new Error(`Duplicate option ${flag}`);
    seen.add(flag);
    if (flag === '--evict-exempt') { options.evictExempt = true; continue; }
    if (flag === '--ttl-exempt') { options.ttlExempt = true; continue; }
    const value = args[i + 1];
    if (!['--group', '--timeout', '--runtime', '--model', '--effort', '--credential'].includes(flag) || value === undefined || value.startsWith('--')) {
      throw new Error('Usage: zylos group start --group <group> [--runtime <runtime>] [--model <model> --effort <effort>] [--credential <id>] [--evict-exempt] [--ttl-exempt] [--timeout <seconds>]');
    }
    i++;
    if (flag === '--group') options.sessionGroup = value;
    else if (flag !== '--timeout') options[flag.slice(2)] = value;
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
export async function runGroupStartCli(args, { io = process, submit, db, now = Date.now, sleep } = {}) {
  const write = result => {
    io.stdout.write(`${JSON.stringify(result)}\n`);
    return START_EXIT_CODES[result.result];
  };
  let options;
  try { options = parseGroupStartArgs(args); }
  catch (cause) { return write({ result: 'error', code: 'INVALID_ARGUMENT', message: cause.message }); }
  const { sessionGroup, evictExempt, ttlExempt, timeoutSeconds } = options;
  const deadlineAt = now() + timeoutSeconds * 1000;
  submit ??= (await import('./am-sock-client.js')).submit;
  db ??= await import('../../skills/comm-bridge/scripts/c4-db.js');
  try {
    const response = await submitGroupStart(options, { submit, deadlineAt });
    if (response.kind !== 'accepted') {
      const code = response.reply?.reason ?? response.reply?.code ?? response.kind;
      return write({ result: 'error', sessionGroup, code,
        message: response.sent && !response.reply ? 'The supervisor did not answer; the group may still start' : 'The supervisor did not accept the start request' });
    }
    const { result, runId } = response.reply;
    if (result === 'already_running') return write({ result, sessionGroup, runId, evictExempt: evictExempt && response.reply.evictExempt === true,
      ttlExempt: ttlExempt && response.reply.ttlExempt === true });
    if (result === 'no_capacity') return write({ result, sessionGroup });
    const readyRun = await waitForGroupStart(db, sessionGroup, { deadlineAt, now, sleep });
    if (readyRun) return write({ result: 'started', sessionGroup, runId: readyRun.runId, evictExempt: evictExempt && readyRun.evictExempt === true,
      ttlExempt: ttlExempt && readyRun.ttlExempt === true });
    return write({ result: 'timeout', sessionGroup, timeoutSeconds });
  } catch (cause) {
    return write({ result: 'error', sessionGroup, code: cause.code ?? 'GROUP_START_FAILED', message: cause.message });
  }
}
