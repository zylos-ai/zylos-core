import assert from 'node:assert/strict';
import { test } from 'node:test';
import { notifyComponentUpgradeSuccess } from '../upgrade-success.js';
import { notifyComponentUpgradeFailure } from '../upgrade-failure.js';
import { OPS_NOTICE_OFF, OWNER_NOTICE_SEND_UNKNOWN } from '../../../skills/comm-bridge/scripts/c4-owner-alert.js';

const upgrade = { name: 'fixture', current: '1.0.0', latest: '1.1.0', code: 'UPGRADE_FAILED', rollback: 'succeeded' };
const scenarios = [
  { name: 'disabled', owner: async () => OPS_NOTICE_OFF, text: /Operational notifications are disabled\. The owner was not notified\. Do not notify the owner separately unless asked\./ },
  { name: 'sent', owner: async () => true, text: /Core sent the operational alert\. Do not resend it\./ },
  { name: 'failed', owner: async () => false, text: /The operational alert could not be delivered\. Do not resend it\./ },
  { name: 'unconfirmed', owner: async () => {
    throw Object.assign(new Error('timeout'), { code: OWNER_NOTICE_SEND_UNKNOWN });
  }, text: /Operational alert delivery is unconfirmed\. Do not resend it\./ },
];
for (const notify of [notifyComponentUpgradeSuccess, notifyComponentUpgradeFailure]) {
  for (const { name, owner, text } of scenarios) {
    test(`${notify.name} tells the agent how to handle a ${name} alert`, async () => {
      const prompts = [];
      await notify(upgrade, {
        owner,
        log() {},
        execute: async (_file, args) => {
          prompts.push(args.at(-1));
          return { stdout: '{"action":"queued"}' };
        },
      });
      assert.equal(prompts.length, 1);
      assert.match(prompts[0], text);
      assert.match(prompts[0], /If you find that a feature the owner is using is affected, use zylos alert and explain the impact in plain language/);
      assert.doesNotMatch(prompts[0], /--audience/);
    });
  }
}
