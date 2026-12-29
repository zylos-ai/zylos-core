import { cp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { upgradeComponent } from '../../cli/commands/component.js';
import { registerSourceResolver } from '../../cli/lib/download.js';
import { notifyHostUpgradeApproval, runHostUpgradeWorker } from '../../cli/lib/sandbox/host-upgrade-worker.js';
import { notifyComponentUpgradeFailure } from '../../cli/lib/upgrade-failure.js';
import { OWNER_NOTICE_SEND_UNKNOWN } from '../../skills/comm-bridge/scripts/c4-owner-alert.js';
import { notifyComponentUpgradeSuccess } from '../../cli/lib/upgrade-success.js';

const args = process.argv.slice(2);
if (args[0] === '--worker-fixture') {
  const { revokeDuringDownload, upgrade, failSuccessNotice, unknownSuccessNotice, failApprovalPrompt } = JSON.parse(args[1]);
  if (revokeDuringDownload) {
    registerSourceResolver('local-dir', {
      async acquire(source, destination) {
        await cp(source.path, destination, { recursive: true });
        const file = join(process.env.ZYLOS_DIR, 'sandbox/profiles/components/example.json');
        const profile = JSON.parse(await readFile(file, 'utf8'));
        await writeFile(file, JSON.stringify({ ...profile, autoUpgrade: false }));
        return { success: true, extractedDir: destination };
      },
    });
  }
  const notices = [];
  const result = await runHostUpgradeWorker('example', {
    upgrade: upgrade ? async () => upgrade : undefined,
    notifyApproval: data => notifyHostUpgradeApproval(data, {
      owner: async message => { notices.push(['approval owner', message]); return true; },
      execute: async (command, args) => {
        notices.push(['approval agent', args]);
        if (failApprovalPrompt) throw new Error('receiver failed');
        return { stdout: '{"action":"queued"}' };
      },
    }),
    notifySuccess: data => notifyComponentUpgradeSuccess(data, {
      owner: async message => {
        notices.push(['success owner', message]);
        if (unknownSuccessNotice) throw Object.assign(new Error('owner delivery unknown'), { code: OWNER_NOTICE_SEND_UNKNOWN });
        if (failSuccessNotice) throw new Error('owner delivery failed');
        return true;
      },
      execute: async (command, args) => {
        notices.push(['success agent', args]);
        return { stdout: '{"action":"queued"}' };
      },
      log: message => notices.push(['log', message]),
    }),
    notify: data => notifyComponentUpgradeFailure(data, {
      owner: async message => { notices.push(['owner', message]); return true; },
      execute: async (command, args) => {
        notices.push(['agent', args.at(-1)]);
        return { stdout: '{"action":"queued"}' };
      },
    }),
  });
  console.log(JSON.stringify({ result, notices }));
} else {
  await upgradeComponent(args);
}
