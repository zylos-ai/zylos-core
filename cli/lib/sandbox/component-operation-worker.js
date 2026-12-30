import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { notifyComponentUpgradeFailure } from '../upgrade-failure.js';
import { readRecord } from './component-operation.js';
import { executeSandboxSwitch } from './switch-to-sandbox.js';

function logWorkerFailure(root, message) {
  // The detached worker has no stderr consumer.
  try {
    fs.appendFileSync(path.join(root, 'activity-monitor', 'activity.log'), `[${new Date().toISOString()}] ${message}\n`);
  } catch { /* best effort */ }
}

export async function runComponentOperationWorker(root, name, opId, {
  execute = executeSandboxSwitch,
  notify = notifyComponentUpgradeFailure,
  log = message => logWorkerFailure(root, message),
} = {}) {
  try {
    const operation = readRecord(root, name);
    if (operation?.opId !== opId || operation.kind !== 'switch' || operation.phase !== 'pending') return;
    const { approval, decline } = operation.request;
    return await execute(root, name, approval, decline, { initiator: 'dashboard', opId, log });
  } catch (error) {
    if (error.rollback === 'failed' || error.pausedTasks?.length) {
      const code = error.rollback === 'failed' ? 'SANDBOX_SWITCH_ROLLBACK_FAILED' : 'SANDBOX_SWITCH_TASKS_PAUSED';
      try {
        await notify({
          name, code, rollback: error.rollback,
          ...(error.pausedTasks?.length && { pausedTasks: error.pausedTasks }),
        }, { log });
      }
      catch { log('Sandbox switch rollback failure notification failed'); }
    }
    throw error;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const root = process.env.ZYLOS_DIR;
  try { await runComponentOperationWorker(root, process.argv[2], process.argv[3]); }
  catch {
    logWorkerFailure(root, 'Sandbox switch worker failed');
    process.exitCode = 1;
  }
}
