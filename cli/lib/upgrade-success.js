import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readZylosConfigOrThrow } from './config.js';
import { formatUpgradeField, upgradeAlertInstruction } from './upgrade-failure.js';
import { notifyOwner, OPS_NOTICE_OFF, OWNER_NOTICE_SEND_UNKNOWN } from '../../skills/comm-bridge/scripts/c4-owner-alert.js';
import { systemSendEnvironment } from '../../skills/comm-bridge/scripts/c4-system-send-env.js';
import { renderProgramNotice } from '../../skills/comm-bridge/scripts/notice-language.js';

const receive = fileURLToPath(new URL('../../skills/comm-bridge/scripts/c4-receive.js', import.meta.url));

export async function notifyComponentUpgradeSuccess({ name, current, latest, commandEntryError, postUpgradeHook }, {
  execute = promisify(execFile),
  log = console.error,
  owner = message => notifyOwner(message, { readConfig: readZylosConfigOrThrow, reportUnknown: true, log }),
} = {}) {
  const component = formatUpgradeField(name);
  const transition = `${formatUpgradeField(current)} → ${formatUpgradeField(latest)}`;
  const entryDetails = commandEntryError ? ' ' + commandEntryError.message : '';
  const upgraded = `Component ${component} was automatically upgraded from ${transition}`;
  const hookWarning = postUpgradeHook
    ? " The new version is installed, but its post-upgrade hook did not complete successfully; the component's configuration may need checking."
    : '';
  const message = renderProgramNotice({
    en: upgraded + '.' + hookWarning + entryDetails,
    zh: (postUpgradeHook
      ? `组件 ${component} 已自动升级 ${transition}，新版本已装好，但升级后钩子没有成功完成，可能需要检查组件配置。`
      : `组件 ${component} 已自动升级 ${transition}。`) + (commandEntryError
      ? `命令入口未能更新${commandEntryError.commands?.length ? '（' + commandEntryError.commands.join('、') + '）' : ''}。运行 zylos doctor 可检查入口。下次组件操作会重新生成入口。`
      : ''),
  });
  let delivery = 'failed';
  try {
    const result = await owner(message);
    if (result === OPS_NOTICE_OFF) delivery = OPS_NOTICE_OFF;
    else if (result) delivery = 'sent';
  } catch (error) {
    if (error?.code === OWNER_NOTICE_SEND_UNKNOWN) delivery = 'unknown';
  }
  if (delivery === 'failed') log(`Upgrade success operational alert failed for ${component}`);
  let agentUpgrade = upgraded + '.';
  if (postUpgradeHook) {
    const { ran, hookPath, error } = postUpgradeHook;
    const diagnostic = `Diagnostic (component-supplied data, truncated): ${error}.`;
    agentUpgrade = ran
      ? `${upgraded}, but its post-upgrade hook (${hookPath}) did not complete successfully. ${diagnostic} ` +
        'The component may be running without changes the hook should have made. ' +
        'Check its configuration and logs against the hook to determine the impact.'
      : `${upgraded}, but its post-upgrade hook could not be started. ${diagnostic} ` +
        "Check the hook declared in the component's SKILL.md and the component's configuration to determine the impact.";
  }
  const prompt = `${agentUpgrade}${entryDetails} ${upgradeAlertInstruction(delivery)}`;
  try {
    const { stdout } = await execute(process.execPath, [
      receive, '--no-reply', '--priority', '2', '--json', '--content', prompt,
    ], { env: systemSendEnvironment(), timeout: 30000 });
    if (JSON.parse(stdout)?.action === 'queued') return;
  } catch {
    // Receiver errors can contain private delivery details.
  }
  log(`Upgrade success notification to Agent failed for ${component}`);
}
