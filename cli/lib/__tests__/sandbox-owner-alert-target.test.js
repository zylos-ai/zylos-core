import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mock, test } from 'node:test';
import { ZYLOS_DIR } from '../config.js';

// Owner alerts are sent by running c4-send.js; record the target instead.
const actual = await import('node:child_process');
const sends = [];
mock.module('node:child_process', { namedExports: { ...actual, execFile: (file, args, options, callback) => {
  sends.push(args.slice(1));
  setImmediate(() => callback(null));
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

test('the sandbox runner logs the skipped alert without sending', { timeout: 5_000 }, async t => {
  useAlertTarget('telegram:owner-chat');
  const skipped = new Promise(resolve => {
    t.mock.method(console, 'error', message => {
      if (typeof message === 'string' && message.startsWith('Operational alert skipped')) resolve();
    });
  });
  await assert.rejects(runComponentSandbox({ root: ZYLOS_DIR, name: 'demo', id: 'demo-run', staging: 'demo-staging', command: 'true' }, {
    probe: () => ({ ok: false, code: 'SANDBOX_UNSUPPORTED', stderr: 'sandbox unsupported' }),
  }), /sandbox unsupported/);
  await skipped;
  assert.deepEqual(sends, []);
});

test('the upgrade transaction default alert is skipped by default', { timeout: 5_000 }, async t => {
  useAlertTarget('telegram:owner-chat');
  const directory = path.join(ZYLOS_DIR, 'sandbox', 'upgrades');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'demo.json'), '{}');
  const skipped = new Promise(resolve => {
    t.mock.method(console, 'error', message => {
      if (typeof message === 'string' && message.startsWith('Operational alert skipped')) resolve();
    });
  });
  // Recovery starts alert processing asynchronously.
  await recoverComponentUpgrades(ZYLOS_DIR, { admission: () => { throw new Error('admission unavailable'); } });
  await skipped;
  assert.deepEqual(sends, []);
});
