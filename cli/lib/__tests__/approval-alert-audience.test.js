import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';

const sends = [];
const childProcess = await import('node:child_process');
mock.module('node:child_process', {
  namedExports: {
    ...childProcess,
    execFile(_file, [script, ...destination], _options, done) {
      assert.equal(path.basename(script), 'c4-send.js');
      sends.push(destination);
      setImmediate(() => done(null));
      return { stdin: { on() {}, end() {} } };
    },
  },
});

const { notifyHostUpgradeApproval } = await import('../sandbox/host-upgrade-worker.js');
const { notifyComponentUpgradeApproval } = await import('../sandbox/component-upgrades.js');
const { notifySettingsRequest } = await import('../../../skills/dashboard/src/lib/settings-request-notice.js');

test('approval notices use the configured user destination only if queuing fails', async t => {
  const root = process.env.ZYLOS_DIR;
  const liveHome = os.userInfo().homedir;
  assert.ok(root && root !== liveHome && !root.startsWith(liveHome + path.sep));
  const testRoot = fs.realpathSync(root);
  assert.ok(testRoot !== liveHome && !testRoot.startsWith(liveHome + path.sep));
  const configPath = path.join(testRoot, '.zylos', 'config.json');
  const config = { alert_target: 'telegram:owner' };
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(config));
  const preview = { name: 'sample', current: '1.0.0', latest: '2.0.0', items: [], opId: 'fixture',
    approval: { reasons: ['permissions_added'], items: [] } };
  const record = { component: 'sample', key: 'tz', value: 'UTC', requestId: 'fixture' };

  for (const [name, notify] of [
    ['host upgrade', execute => notifyHostUpgradeApproval(preview, { execute })],
    ['sandbox upgrade', execute => notifyComponentUpgradeApproval(preview, { execute })],
    ['instance settings', enqueue => notifySettingsRequest(record, { enqueue, readConfig: () => config })],
  ]) {
    await t.test(name, async () => {
      sends.length = 0;
      await notify(async () => ({ stdout: '{"action":"queued"}' }));
      assert.deepEqual(sends, []);
      await notify(async () => { throw new Error('Queue unavailable'); });
      assert.deepEqual(sends, [['telegram', 'owner']]);
    });
  }
});
