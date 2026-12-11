import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mock, test } from 'node:test';
import { ZYLOS_DIR } from '../config.js';

// Owner alerts are sent by running c4-send.js; record the target instead.
const actual = await import('node:child_process');
const sends = [];
let delivered = null;
mock.module('node:child_process', { namedExports: { ...actual, execFile: (file, args, options, callback) => {
  sends.push(args.slice(1));
  setImmediate(() => { callback(null); delivered?.(); });
  return { stdin: { on() {}, end() {} } };
} } });
const { runComponentSandbox } = await import('../sandbox/runner.js');
const { recoverComponentUpgrades } = await import('../sandbox/upgrade-transaction.js');

function useAlertTarget(value) {
  fs.mkdirSync(path.join(ZYLOS_DIR, '.zylos'), { recursive: true });
  fs.writeFileSync(path.join(ZYLOS_DIR, '.zylos', 'config.json'), JSON.stringify({ alert_target: value }));
  delete process.env.ZYLOS_SYSTEM_SEND;
  sends.length = 0;
}

test('the sandbox runner default alert goes to the configured alert_target', async () => {
  useAlertTarget('telegram:owner-chat');
  await assert.rejects(runComponentSandbox({ root: ZYLOS_DIR, name: 'demo', id: 'demo-run', staging: 'demo-staging', command: 'true' }, {
    probe: () => ({ ok: false, code: 'SANDBOX_UNSUPPORTED', stderr: 'sandbox unsupported' }),
  }), /sandbox unsupported/);
  assert.deepEqual(sends, [['telegram', 'owner-chat']]);
});

test('the upgrade transaction default alert goes to the configured alert_target', { timeout: 10_000 }, async () => {
  useAlertTarget('telegram:owner-chat');
  const directory = path.join(ZYLOS_DIR, 'sandbox', 'upgrades');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'demo.json'), '{}');
  const sent = new Promise(resolve => { delivered = resolve; });
  // The default alert does not wait for delivery; wait for the send itself.
  await recoverComponentUpgrades(ZYLOS_DIR, { admission: () => { throw new Error('admission unavailable'); } });
  await sent;
  delivered = null;
  assert.deepEqual(sends, [['telegram', 'owner-chat']]);
});
