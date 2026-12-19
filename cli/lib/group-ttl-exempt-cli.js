import { parseSessionGroup } from '../../skills/comm-bridge/scripts/c4-session-group.js';

const EXIT_CODES = Object.freeze({ cleared: 0, error: 1, not_running: 6 });
const usage = 'Usage: zylos group ttl-exempt clear --group <group>';

export async function runGroupTtlExemptCli(args, { io = process, db } = {}) {
  const write = result => {
    io.stdout.write(`${JSON.stringify(result)}\n`);
    return EXIT_CODES[result.result];
  };
  const [action, flag, sessionGroup] = args;
  if (args.length !== 3 || action !== 'clear' || flag !== '--group' || sessionGroup.startsWith('--')) {
    return write({ result: 'error', code: 'INVALID_ARGUMENT', message: usage });
  }
  if (sessionGroup === 'origin' || !parseSessionGroup(sessionGroup)) {
    return write({ result: 'error', code: 'INVALID_ARGUMENT', message: 'Choose a session group other than origin' });
  }
  try {
    db ??= await import('../../skills/comm-bridge/scripts/c4-db.js');
    const slot = db.clearSlotTtlExempt(sessionGroup);
    if (!slot) return write({ result: 'not_running', sessionGroup });
    return write({ result: 'cleared', sessionGroup, runId: slot.runId, ttlExempt: false });
  } catch (cause) {
    return write({ result: 'error', code: cause.code ?? 'GROUP_TTL_EXEMPT_CLEAR_FAILED', message: cause.message });
  }
}
