import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_SCRIPT_TIMEOUT_SECONDS = 600;
const OUTPUT_BYTES = 4096;
const KILL_GRACE_MS = 1000;
const ZYLOS_DIR = process.env.ZYLOS_DIR || path.join(os.homedir(), 'zylos');

/** Run a shell command in its own process group and retain a bounded output tail. */
export function runScript(command, timeoutSeconds, {
  taskId, signal, ownedSchedule = false, spawnChild = spawn, killGroup = process.kill,
} = {}) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve({ interrupted: true });
    const child = spawnChild('/bin/sh', ['-c', command], {
      cwd: ZYLOS_DIR, detached: true, stdio: ['ignore', 'pipe', 'pipe', ...(ownedSchedule ? ['pipe'] : [])],
      env: { ...process.env, ZYLOS_DIR, ZYLOS_SCHEDULER_TASK_ID: taskId, ZYLOS_SCHEDULE_RESULT: ownedSchedule ? '1' : undefined },
    });
    let tail = Buffer.alloc(0);
    let timeout;
    let escalation;
    let interrupted = false;
    let timedOut = false;
    let launchError;
    let scheduleResult = '';
    child.stdio?.[3]?.setEncoding('utf8').on('data', chunk => {
      if (scheduleResult.length <= 64) scheduleResult += chunk;
    });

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
      resolve({ ...result, ...(ownedSchedule && { scheduleResult: scheduleResult.trim() }), interrupted, timedOut, output: tail.toString('utf8') });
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
    signal?.addEventListener('abort', stop, { once: true });
    timeout = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutSeconds * 1000);
  });
}
