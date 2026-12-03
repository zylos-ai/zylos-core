import { parseSessionGroup } from '../../skills/comm-bridge/scripts/c4-session-group.js';

const EXIT_CODES = Object.freeze({ cleared: 0, error: 1, not_running: 6 });
const usage = 'Usage: zylos group evict-exempt clear --group <group>';

export async function runGroupEvictExemptCli(args, { io = process } = {}) {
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
    const { clearSlotEvictExempt } = await import('../../skills/comm-bridge/scripts/c4-db.js');
    const slot = clearSlotEvictExempt(sessionGroup);
    if (!slot) return write({ result: 'not_running', sessionGroup });
    return write({ result: 'cleared', sessionGroup, runId: slot.runId, evictExempt: false });
  } catch (cause) {
    return write({ result: 'error', code: cause.code ?? 'GROUP_EVICT_EXEMPT_CLEAR_FAILED', message: cause.message });
  }
}
