import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { alertCommand } from '../alert.js';
import { notifyOwner, OPS_NOTICE_OFF, OWNER_NOTICE_SEND_UNKNOWN } from '../../../skills/comm-bridge/scripts/c4-owner-alert.js';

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

test('notifyOwner routing follows the full sequence for each requested audience', async () => {
  const origin = { channel: 'dashboard', endpoint: 'origin' };
  const target = { channel: 'fixture', endpoint: 'owner' };
  for (const [audience, enabled, sent, expectedCode, expected] of [
    ['ops', false, true, 3, []],
    ['ops', true, true, 0, [target]],
    ['user', false, true, 0, [target]],
    ['user', false, 'fallback', 0, [target, origin]],
    ['user', false, false, 1, [target, origin]],
    ['user', false, 'unknown', 2, [target]],
  ]) {
    const actual = [], errors = [];
    const status = await alertCommand(['--audience', audience], {
      readInput: async () => 'test',
      readConfig: () => ({ alert_target: 'fixture:owner', ops_alerts_to_target: enabled }),
      error: message => errors.push(message),
      notify: (message, options) => notifyOwner(message, { ...options, sendAlert: async destination => {
        actual.push(destination);
        if (sent === 'unknown') throw Object.assign(new Error('timeout'), { code: OWNER_NOTICE_SEND_UNKNOWN });
        return sent === 'fallback' ? destination.channel === 'dashboard' : sent;
      } }),
    });
    assert.equal(status, expectedCode, audience);
    assert.deepEqual(actual, expected, audience);
    if (expectedCode === 3) assert.deepEqual(errors, [OPS_NOTICE_OFF]);
  }
});
