import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readZylosConfigOrThrow } from './config.js';
import { formatUpgradeField } from './upgrade-failure.js';
import { notifyOwner, OWNER_NOTICE_SEND_UNKNOWN } from '../../skills/comm-bridge/scripts/c4-owner-alert.js';
import { systemSendEnvironment } from '../../skills/comm-bridge/scripts/c4-system-send-env.js';
import { renderProgramNotice } from '../../skills/comm-bridge/scripts/notice-language.js';

const receive = fileURLToPath(new URL('../../skills/comm-bridge/scripts/c4-receive.js', import.meta.url));

export async function notifyComponentUpgradeSuccess({ name, current, latest, commandEntryError }, {
  execute = promisify(execFile),
  log = console.error,
  owner = message => notifyOwner(message, { readConfig: readZylosConfigOrThrow, reportUnknown: true, log }),
} = {}) {
  const component = formatUpgradeField(name);
  const transition = `${formatUpgradeField(current)} → ${formatUpgradeField(latest)}`;
  const entryDetails = commandEntryError ? ' ' + commandEntryError.message : '';
  const english = `Component ${component} was automatically upgraded from ${transition}.` + entryDetails;
  const message = renderProgramNotice({
    en: english,
    zh: `组件 ${component} 已自动升级 ${transition}。` + (commandEntryError
      ? `命令入口未能更新${commandEntryError.commands?.length ? '（' + commandEntryError.commands.join('、') + '）' : ''}。运行 zylos doctor 可检查入口。下次组件操作会重新生成入口。`
      : ''),
  });
  const ownerFailure = 'Owner notification failed. Tell the owner about this upgrade.';
  let ownerStatus = ownerFailure;
  try {
    if (await owner(message)) {
      ownerStatus = 'The owner was notified. Do not repeat this notice unless asked.';
    }
  } catch (error) {
    if (error?.code === OWNER_NOTICE_SEND_UNKNOWN) {
      ownerStatus = 'Owner notification delivery is unconfirmed. Do not repeat this notice to the owner unless asked.';
    }
  }
  if (ownerStatus === ownerFailure) log(`Upgrade success notification to owner failed for ${component}`);
  const prompt = `${english} ${ownerStatus}`;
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
