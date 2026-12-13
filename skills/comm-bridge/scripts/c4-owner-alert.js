import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { systemSendEnvironment } from './c4-system-send-env.js';

const sendScript = fileURLToPath(new URL('./c4-send.js', import.meta.url));
export const OWNER_NOTICE_SEND_UNKNOWN = 'OWNER_NOTICE_SEND_UNKNOWN';

export function sendOwnerAlert(target, message, { env = process.env, signal, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = execFile(process.execPath, [sendScript, target.channel, target.endpoint], {
      env: systemSendEnvironment(env, { notice: true }), signal, timeout, maxBuffer: 1024 * 1024,
    }, error => {
      if (!error) return resolve(true);
      // execFile marks its own timeout kill. Other termination errors retain their original code.
      if (error.killed && error.signal === 'SIGTERM' && error.code === null) {
        return reject(Object.assign(new Error('Owner notice timed out', { cause: error }), {
          code: OWNER_NOTICE_SEND_UNKNOWN,
        }));
      }
      reject(error);
    });
    // A child closing stdin can race with its exit or timeout. Let execFile report the outcome.
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE') reject(error);
    });
    child.stdin.end(message + '\n');
  });
}

export async function notifyOwner(message, { readConfig, sendAlert = sendOwnerAlert, log, reportUnknown } = {}) {
  const [{ SupervisorServerHealth }, { parseServerAlertTarget }] = await Promise.all([
    import('../../activity-monitor/scripts/supervisor-server-health.js'),
    import('../../activity-monitor/scripts/supervisor-server-observation.js'),
  ]);
  const guard = new SupervisorServerHealth({
    readAlertTarget: () => parseServerAlertTarget(readConfig()?.alert_target),
    sendAlert,
    log,
  });
  return guard.notify(message, { reportUnknown });
}
