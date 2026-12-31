import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readZylosConfigOrThrow } from './config.js';
import { notifyOwner, OPS_NOTICE_OFF, OWNER_NOTICE_SEND_UNKNOWN } from '../../skills/comm-bridge/scripts/c4-owner-alert.js';
import { systemSendEnvironment } from '../../skills/comm-bridge/scripts/c4-system-send-env.js';
import { renderProgramNotice } from '../../skills/comm-bridge/scripts/notice-language.js';

export const OPERATIONAL_NOTICE_OFF_TEXT = 'Operational notifications are disabled. The owner was not notified. Do not notify the owner separately unless asked.';

const receive = fileURLToPath(new URL('../../skills/comm-bridge/scripts/c4-receive.js', import.meta.url));
const field = value => typeof value === 'string' && /^[\w.+-]{1,128}$/.test(value) && !/[a-f0-9]{64}/i.test(value)
  ? value : '?';

export async function notifyComponentUpgradeFailure({
  name, current, latest, code, rollback, rollbackDetail, restoredVersion, ownerAlerted, host = false,
}, {
  execute = promisify(execFile),
  log = console.error,
  readOpsToTarget = () => readZylosConfigOrThrow()?.ops_alerts_to_target,
  owner = message => notifyOwner(message, { readConfig: readZylosConfigOrThrow, reportUnknown: true, log }),
} = {}) {
  const detail = `${field(name)} (${field(current)} → ${field(latest)}, ${field(code)})`;
  const restored = field(restoredVersion);
  const switchInterrupted = code === 'SANDBOX_SWITCH_INTERRUPTED';
  const switchRollbackFailed = code === 'SANDBOX_SWITCH_ROLLBACK_FAILED';
  const notification = switchInterrupted || switchRollbackFailed ? 'Sandbox switch recovery' : 'Upgrade failure';
  const switchMessage = `Switch to Sandbox was interrupted for ${field(name)}. The component is back in Host mode.`;
  const switchFailure = `Switch to Sandbox failed for ${field(name)}, and returning to Host mode also failed. The component may no longer be running and needs attention.`;
  const message = renderProgramNotice(switchInterrupted ? {
    en: switchMessage,
    zh: `组件 ${field(name)} 切换到沙箱被中断，已回到 Host 模式。`,
  } : switchRollbackFailed ? {
    en: switchFailure,
    zh: `组件 ${field(name)} 切换到沙箱失败，回到 Host 模式也失败。组件可能已停止运行，需要处理。`,
  } : {
    en: `Component upgrade failed for ${detail}.` + (rollback === 'succeeded'
      ? ` Rolled back to ${restored}.` : rollback === 'failed' ? ' Rollback failed.' : ''),
    zh: `组件 ${detail} 升级失败。` + (rollback === 'succeeded'
      ? `已回滚到 ${restored}。` : rollback === 'failed' ? '回滚失败。' : ''),
  });
  let delivery = 'failed';
  if (ownerAlerted) {
    let enabled = false;
    try { enabled = (await readOpsToTarget()) === true; }
    catch { /* Operational notifications remain off if configuration cannot be read. */ }
    delivery = enabled ? 'unknown' : OPS_NOTICE_OFF;
  } else {
    try {
      const result = await owner(message);
      if (result === OPS_NOTICE_OFF) delivery = OPS_NOTICE_OFF;
      else if (result) delivery = 'sent';
    } catch (error) {
      if (error?.code === OWNER_NOTICE_SEND_UNKNOWN) delivery = 'unknown';
    }
    if (delivery === 'failed') log(`${notification} operational alert failed for ${field(name)}`);
  }
  let outcome = 'No rollback was reported.';
  if (rollback === 'succeeded') outcome = `Rolled back to ${restored}.`;
  if (rollback === 'failed') {
    outcome = 'Rollback failed.';
    if (rollbackDetail === 'hook_failed') outcome += ' The rollback hook failed but files were restored.';
    if (rollbackDetail === 'pending') outcome += ' Recovery is pending.';
  }
  const prompt = [
    switchInterrupted ? switchMessage : switchRollbackFailed ? switchFailure : `Component upgrade failed for ${detail}. ${outcome}`,
    upgradeAlertInstruction(delivery),
    switchInterrupted || switchRollbackFailed ? 'Inspect sandbox state with zylos sandbox status.'
      : host ? `Inspect the installed version with zylos info ${field(name)}.`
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
  log(`${notification} notification to Agent failed for ${field(name)}`);
}

export function upgradeAlertInstruction(delivery) {
  const status = {
    [OPS_NOTICE_OFF]: OPERATIONAL_NOTICE_OFF_TEXT,
    sent: 'Core sent the operational alert. Do not resend it.',
    unknown: 'Operational alert delivery is unconfirmed. Do not resend it.',
    failed: 'The operational alert failed. Use zylos alert --audience ops to report it.',
  }[delivery];
  return status + ' If you find that a feature the owner is using is affected, use zylos alert --audience user and explain the impact in plain language.';
}

export { field as formatUpgradeField };
