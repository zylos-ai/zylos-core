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
  name, current, latest, code, rollback, rollbackDetail, restoredVersion, ownerAlerted, host = false, pausedTasks = [],
}, {
  execute = promisify(execFile),
  log = console.error,
  owner = message => notifyOwner(message, { readConfig: readZylosConfigOrThrow, reportUnknown: true, log }),
} = {}) {
  const detail = `${field(name)} (${field(current)} → ${field(latest)}, ${field(code)})`;
  const restored = field(restoredVersion);
  const switchInterrupted = code === 'SANDBOX_SWITCH_INTERRUPTED';
  const switchTasksPaused = code === 'SANDBOX_SWITCH_TASKS_PAUSED';
  const switchRollbackFailed = code === 'SANDBOX_SWITCH_ROLLBACK_FAILED';
  const notification = switchInterrupted || switchTasksPaused || switchRollbackFailed ? 'Sandbox switch recovery' : 'Upgrade failure';
  const switchMessage = `Switch to Sandbox was interrupted for ${field(name)}. The component is back in Host mode.`;
  const switchFailure = `Switch to Sandbox failed for ${field(name)}, and returning to Host mode also failed. The component may no longer be running and needs attention.`;
  const messages = switchInterrupted ? {
    en: switchMessage,
    zh: `组件 ${field(name)} 切换到沙箱被中断，已回到 Host 模式。`,
  } : switchTasksPaused ? {
    en: `Switch to Sandbox failed for ${field(name)}.`,
    zh: `组件 ${field(name)} 切换到沙箱失败。`,
  } : switchRollbackFailed ? {
    en: switchFailure,
    zh: `组件 ${field(name)} 切换到沙箱失败，回到 Host 模式也失败。组件可能已停止运行，需要处理。`,
  } : {
    en: `Component upgrade failed for ${detail}.` + (rollback === 'succeeded'
      ? ` Rolled back to ${restored}.` : rollback === 'failed' ? ' Rollback failed.' : ''),
    zh: `组件 ${detail} 升级失败。` + (rollback === 'succeeded'
      ? `已回滚到 ${restored}。` : rollback === 'failed' ? '回滚失败。' : ''),
  };
  const ids = pausedTasks.map(field).filter(id => id !== '?').join(', ');
  const pausedHint = ids
    ? ` Scheduled tasks may still be paused: ${ids}. Use the scheduler's resume <task-id> command to resume them when ready.`
    : '';
  const message = renderProgramNotice({
    en: messages.en + pausedHint,
    zh: messages.zh + (ids ? ` 定时任务可能仍处于暂停状态：${ids}。确认可以恢复后，使用 scheduler 的 resume <task-id> 命令。` : ''),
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
      log(`${notification} notification to owner failed for ${field(name)}`);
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
    (switchInterrupted || switchTasksPaused ? messages.en : switchRollbackFailed ? switchFailure : `Component upgrade failed for ${detail}. ${outcome}`) + pausedHint,
    ownerStatus, ownerCovered ? 'Do not repeat this notice to the owner unless asked.' : 'Tell the owner about this failure.',
    switchInterrupted || switchTasksPaused || switchRollbackFailed ? 'Inspect sandbox state with zylos sandbox status.'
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

export { field as formatUpgradeField };
