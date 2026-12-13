import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readZylosConfigOrThrow } from './config.js';
import { notifyOwner, OWNER_NOTICE_SEND_UNKNOWN } from '../../skills/comm-bridge/scripts/c4-owner-alert.js';
import { systemSendEnvironment } from '../../skills/comm-bridge/scripts/c4-system-send-env.js';
import { renderProgramNotice } from '../../skills/comm-bridge/scripts/notice-language.js';

const receive = fileURLToPath(new URL('../../skills/comm-bridge/scripts/c4-receive.js', import.meta.url));
const field = value => typeof value === 'string' && /^[\w.+-]{1,128}$/.test(value) && !/[a-f0-9]{64}/i.test(value)
  ? value : '?';

export async function notifyComponentUpgradeFailure({
  name, current, latest, code, rollback, rollbackDetail, restoredVersion, ownerAlerted, host = false,
}, {
  execute = promisify(execFile),
  log = console.error,
  owner = message => notifyOwner(message, { readConfig: readZylosConfigOrThrow, reportUnknown: true, log }),
} = {}) {
  const detail = `${field(name)} (${field(current)} → ${field(latest)}, ${field(code)})`;
  const restored = field(restoredVersion);
  const message = renderProgramNotice({
    en: `Component upgrade failed for ${detail}.` + (rollback === 'succeeded'
      ? ` Rolled back to ${restored}.` : rollback === 'failed' ? ' Rollback failed.' : ''),
    zh: `组件 ${detail} 升级失败。` + (rollback === 'succeeded'
      ? `已回滚到 ${restored}。` : rollback === 'failed' ? '回滚失败。' : ''),
  });
  let ownerStatus = 'The existing owner alert was triggered. Delivery is unconfirmed.';
  let ownerCovered = ownerAlerted;
  if (!ownerAlerted) {
    try {
      ownerCovered = Boolean(await owner(message));
      if (ownerCovered) ownerStatus = 'The owner was notified.';
    } catch (error) {
      ownerCovered = error?.code === OWNER_NOTICE_SEND_UNKNOWN;
    }
    if (!ownerCovered) {
      ownerStatus = 'Owner notification failed.';
      log(`Upgrade failure notification to owner failed for ${field(name)}`);
    }
  }
  let outcome = 'No rollback was reported.';
  if (rollback === 'succeeded') outcome = `Rolled back to ${restored}.`;
  if (rollback === 'failed') {
    outcome = 'Rollback failed.';
    if (rollbackDetail === 'hook_failed') outcome += ' The rollback hook failed but files were restored.';
    if (rollbackDetail === 'pending') outcome += ' Recovery is pending.';
  }
  const prompt = [
    `Component upgrade failed for ${detail}. ${outcome}`,
    ownerStatus, ownerCovered ? 'Do not repeat this notice to the owner unless asked.' : 'Tell the owner about this failure.',
    host ? `Inspect the installed version with zylos info ${field(name)}.`
      : `Inspect details with zylos sandbox upgrade-status ${field(name)}.`,
  ].join('\n');
  try {
    const { stdout } = await execute(process.execPath, [
      receive, '--no-reply', '--priority', '2', '--json', '--content', prompt,
    ], { env: systemSendEnvironment(), timeout: 30000 });
    if (JSON.parse(stdout)?.action === 'queued') return;
  } catch {
    // Receiver errors can include command arguments and private delivery details.
  }
  log(`Upgrade failure notification to Agent failed for ${field(name)}`);
}

export { field as formatUpgradeField };
