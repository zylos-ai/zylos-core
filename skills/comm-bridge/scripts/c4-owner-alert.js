import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { systemSendEnvironment } from './c4-system-send-env.js';

const sendScript = fileURLToPath(new URL('./c4-send.js', import.meta.url));
export const OPS_NOTICE_OFF = 'OPS_NOTICE_OFF';
export const OWNER_NOTICE_SEND_UNKNOWN = 'OWNER_NOTICE_SEND_UNKNOWN';

export function sendOwnerAlert(target, message, { env = process.env, signal, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    let timedOut = false;
    const child = execFile(process.execPath, [sendScript, target.channel, target.endpoint], {
      env: systemSendEnvironment(env, { notice: true }), signal, maxBuffer: 1024 * 1024,
    }, error => {
      clearTimeout(deadline);
      if (timedOut) {
        return reject(Object.assign(new Error('Owner notice timed out', { cause: error }), {
          code: OWNER_NOTICE_SEND_UNKNOWN,
        }));
      }
      if (error) reject(error);
      else resolve(true);
    });
    const deadline = setTimeout(() => {
      timedOut = true;
      // A channel subprocess can keep these pipes open after c4-send exits.
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.kill('SIGTERM');
    }, timeout);
    // A child closing stdin can race with its exit or timeout. Let execFile report the outcome.
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE') reject(error);
    });
    child.stdin.end(message + '\n');
  });
}

export async function notifyOwner(message, { readConfig, sendAlert = sendOwnerAlert, log, reportUnknown, audience } = {}) {
  const [{ SupervisorServerHealth }, { parseServerAlertTarget }] = await Promise.all([
    import('../../activity-monitor/scripts/supervisor-server-health.js'),
    import('../../activity-monitor/scripts/supervisor-server-observation.js'),
  ]);
  const guard = new SupervisorServerHealth({
    readAlertTarget: () => parseServerAlertTarget(readConfig()?.alert_target),
    readOpsToTarget: () => readConfig()?.ops_alerts_to_target === true,
    sendAlert,
    log: log ?? (entry => { if (typeof entry === 'string') console.error(entry); }),
  });
  return guard.notify(message, { reportUnknown, audience });
}
