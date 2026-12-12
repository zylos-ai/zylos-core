import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readZylosConfigOrThrow } from './config.js';
import { notifyOwner } from '../../skills/comm-bridge/scripts/c4-owner-alert.js';
import { systemSendEnvironment } from '../../skills/comm-bridge/scripts/c4-system-send-env.js';
import { renderProgramNotice } from '../../skills/comm-bridge/scripts/notice-language.js';

const receive = fileURLToPath(new URL('../../skills/comm-bridge/scripts/c4-receive.js', import.meta.url));
const field = value => typeof value === 'string' && /^[\w.+-]{1,128}$/.test(value) && !/[a-f0-9]{64}/i.test(value)
  ? value : '?';

export async function notifyComponentUpgradeFailure({
  name, current, latest, code, rollback, restoredVersion, ownerAlerted,
}, {
  execute = promisify(execFile),
  log = console.error,
  owner = message => notifyOwner(message, { readConfig: readZylosConfigOrThrow, log }),
} = {}) {
  const detail = `${field(name)} (${field(current)} → ${field(latest)}, ${field(code)})`;
  const restored = field(restoredVersion);
  const message = renderProgramNotice({
    en: `Component upgrade failed for ${detail}.` + (rollback === 'succeeded'
      ? ` Rolled back to ${restored}.` : rollback === 'failed' ? ' Rollback failed.' : ''),
    zh: `组件 ${detail} 升级失败。` + (rollback === 'succeeded'
      ? `已回滚到 ${restored}。` : rollback === 'failed' ? '回滚失败。' : ''),
  });
  async function deliver(target, send) {
    try {
      if (await send()) return;
    } catch {
      // Receiver errors can include command arguments and private delivery details.
    }
    log(`Upgrade failure notification to ${target} failed for ${field(name)}`);
  }
  await Promise.all([
    !ownerAlerted && deliver('owner', () => owner(message)),
    deliver('Agent', async () => {
      const { stdout } = await execute(process.execPath, [
        receive, '--no-reply', '--priority', '2', '--json', '--content', message,
      ], { env: systemSendEnvironment(), timeout: 30000 });
      return JSON.parse(stdout)?.action === 'queued';
    }),
  ]);
}
