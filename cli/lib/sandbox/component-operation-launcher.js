import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { systemSendEnvironment } from '../../../skills/comm-bridge/scripts/c4-system-send-env.js';

const launcher = fileURLToPath(import.meta.url);
const worker = fileURLToPath(new URL('./component-operation-worker.js', import.meta.url));

function launch(root, entry, name, opId, signal) {
  return spawn(process.execPath, [entry, name, opId], {
    cwd: root,
    env: systemSendEnvironment({ ...process.env, ZYLOS_DIR: root }),
    detached: true,
    stdio: 'ignore',
    signal,
  });
}

export async function launchComponentOperationWorker(root, name, opId, signal) {
  const [code] = await once(launch(root, launcher, name, opId, signal), 'exit');
  if (code !== 0) throw new Error('Component operation worker could not start');
}

async function detachComponentOperationWorker(root, name, opId) {
  const child = launch(root, worker, name, opId);
  await once(child, 'spawn');
  // Let the launcher exit so the worker leaves Dashboard's PM2 process tree.
  child.unref();
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { await detachComponentOperationWorker(process.env.ZYLOS_DIR, process.argv[2], process.argv[3]); }
  catch { process.exitCode = 1; }
}
