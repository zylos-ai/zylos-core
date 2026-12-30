import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { alertCommand } from '../alert.js';
import { OWNER_NOTICE_SEND_UNKNOWN } from '../../../skills/comm-bridge/scripts/c4-owner-alert.js';

test('zylos alert dispatch rejects missing, invalid and extra arguments and an empty message', () => {
  const cli = fileURLToPath(new URL('../../zylos.js', import.meta.url));
  for (const args of [[], ['--audience', 'external'], ['--audience', 'ops', 'channel:room'], ['--audience', 'ops']]) {
    const result = spawnSync(process.execPath, [cli, 'alert', ...args], { input: ' \n', encoding: 'utf8' });
    assert.equal(result.status, 64, result.stderr);
    assert.match(result.stderr, /Usage: zylos alert/);
  }
});

test('usage errors never invoke the sender', async () => {
  for (const args of [[], ['--audience', 'external'], ['--audience', 'ops']]) {
    assert.equal(await alertCommand(args, {
      notify: () => assert.fail('unexpected send'),
      readInput: async () => '\n',
      error: () => {},
    }), 64);
  }
});

for (const audience of ['user', 'ops']) {
  test(`explicit ${audience} is forwarded with trimmed text and unknown-delivery reporting`, async () => {
    const attempts = [];
    const readConfig = () => ({ alert_target: 'fixture:owner' });
    const code = await alertCommand(['--audience', audience], {
      readInput: async () => '\n alerts \n',
      notify: async (...args) => { attempts.push(args); return true; },
      readConfig,
    });
    assert.equal(code, 0);
    assert.deepEqual(attempts, [['alerts', { audience, reportUnknown: true, readConfig }]]);
  });
}

test('alert exit status distinguishes a definite failure and unconfirmed delivery', async () => {
  const errors = [];
  const options = { readInput: async () => 'one alert', error: message => errors.push(message) };
  const args = ['--audience', 'ops'];
  assert.equal(await alertCommand(args, { ...options, notify: async () => false }), 1);
  assert.match(errors.shift(), /Alert delivery failed|告警发送失败/);
  assert.equal(await alertCommand(args, { ...options, notify: async () => {
    throw Object.assign(new Error('timeout'), { code: OWNER_NOTICE_SEND_UNKNOWN });
  } }), 2);
  assert.match(errors.shift(), /Do not resend|请勿重发/);
  assert.deepEqual(errors, []);
});
