import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_SCRIPT_TIMEOUT_SECONDS = 600;
const OUTPUT_BYTES = 4096;
const KILL_GRACE_MS = 1000;
const MAX_TIMER_MS = 2 ** 31 - 1;
const ZYLOS_DIR = process.env.ZYLOS_DIR || path.join(os.homedir(), 'zylos');

/** Run a shell command in its own process group and retain a bounded output tail. */
export function runScript(command, timeoutSeconds, {
  signal, spawnChild = spawn, killGroup = process.kill,
} = {}) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve({ interrupted: true });
    const child = spawnChild('/bin/sh', ['-c', command], {
      cwd: ZYLOS_DIR, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let tail = Buffer.alloc(0);
    let timeout;
    let escalation;
    let interrupted = false;
    let timedOut = false;
    let launchError;

    const capture = chunk => {
      tail = chunk.length >= OUTPUT_BYTES
        ? Buffer.from(chunk.subarray(-OUTPUT_BYTES))
        : Buffer.concat([tail.subarray(Math.max(0, tail.length + chunk.length - OUTPUT_BYTES)), chunk]);
    };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    child.once('error', error => { launchError = error; });
    child.once('close', (code, exitSignal) => {
      // The shell can exit on TERM before descendants do. Keep the escalation.
      if (!escalation) finish({ code, exitSignal, launchError });
    });

    const finish = result => {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', stop);
      resolve({ ...result, interrupted, timedOut, output: tail.toString('utf8') });
    };
    const sendSignal = name => {
      if (!child.pid) return;
      try {
        killGroup(-child.pid, name);
      } catch (error) {
        if (error.code !== 'ESRCH') console.error(`[Scheduler] Could not signal script process group: ${error.message}`);
      }
    };
    const terminate = () => {
      if (escalation) return;
      clearTimeout(timeout);
      sendSignal('SIGTERM');
      escalation = setTimeout(() => {
        sendSignal('SIGKILL');
        // A descendant outside the group may still hold a pipe open.
        child.stdout.destroy();
        child.stderr.destroy();
        finish({});
      }, KILL_GRACE_MS);
    };
    const stop = () => {
      interrupted = true;
      terminate();
    };
    const armTimeout = remaining => {
      const delay = Math.min(remaining, MAX_TIMER_MS);
      timeout = setTimeout(() => {
        if (remaining > delay) return armTimeout(remaining - delay);
        timedOut = true;
        terminate();
      }, delay);
    };
    signal?.addEventListener('abort', stop, { once: true });
    armTimeout(timeoutSeconds * 1000);
  });
}
