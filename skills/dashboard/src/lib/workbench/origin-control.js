import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';

function envelope(text) {
  try { const value = JSON.parse(String(text ?? '').trim()); return typeof value?.ok === 'boolean' ? value : null; }
  catch { return null; }
}

// What the API says is fixed English chosen here, never text from the child: its error message carries the command
// line (with the whole instruction), install paths and stacks. The code is kept when it looks like one.
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
function commandFailure(error) {
  if (error?.killed && error?.signal === 'SIGTERM') return 'Send command timed out';
  if (Number.isInteger(error?.code)) return `Send command failed (exit ${error.code})`;
  if (typeof error?.signal === 'string' && error.signal) return `Send command stopped (${error.signal})`;
  return 'Send command could not start';
}

/**
 * Hand a fixed instruction to Origin as one control. A configured session mode addresses the `origin` group;
 * instances without the session_mode key keep the legacy empty target. A queued control is the whole result: nothing
 * waits for, or reports, what the agent then does. Failures answer with an error code and the caller's fixed
 * `rejected` sentence; the child's own message and stderr go to `log` (the service log) only, prefixed by `logLabel`.
 */
export function createOriginControl({ zylosDir, readMode, execute = promisify(execFile), env = process.env,
  log = message => console.error(message) }) {
  const childEnv = { ...env, ZYLOS_DIR: zylosDir };
  delete childEnv.ZYLOS_SESSION_GROUP;
  return async function sendToOrigin(content, { rejected, logLabel }) {
    const sessionGroup = ['single', 'multi'].includes(await readMode()) ? 'origin' : null;
    const script = path.join(zylosDir, '.claude', 'skills', 'comm-bridge', 'scripts', 'c4-control.js');
    const argv = [script, 'enqueue', '--content', content, '--no-ack-suffix',
      ...(sessionGroup ? ['--group', sessionGroup] : []), '--json'];
    const failed = (answer, raw) => {
      log(`[dashboard] ${logLabel} was not queued (${answer.error.code}): ${raw}`);
      return { ok: false, ...answer, sessionGroup };
    };
    const unknown = (message, raw) => failed({ unknown: true, error: { code: 'RESULT_UNKNOWN', message } }, raw);
    let stdout, error;
    try { ({ stdout } = await execute(process.execPath, argv, { env: childEnv, timeout: 15000, maxBuffer: 1024 * 1024 })); }
    catch (thrown) { error = thrown; stdout = thrown?.stdout; }
    const reply = envelope(stdout);
    const raw = [reply?.error?.message, error?.message, error?.stderr, reply ? '' : stdout].filter(Boolean).join('\n');
    if (reply && !reply.ok) {
      const code = CODE.test(reply.error?.code ?? '') ? reply.error.code : 'ENQUEUE_REJECTED';
      return failed({ error: { code, message: rejected } }, raw);
    }
    if (!reply) return unknown(error ? commandFailure(error) : 'Core returned no result envelope', raw);
    if (!Number.isSafeInteger(reply.data?.id)) return unknown('Core returned no control identifier', raw || String(stdout));
    return { ok: true, controlId: reply.data.id, sessionGroup };
  };
}
