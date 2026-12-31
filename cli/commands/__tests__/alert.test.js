import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { alertCommand } from '../alert.js';
import { notifyOwner, OWNER_NOTICE_SEND_UNKNOWN } from '../../../skills/comm-bridge/scripts/c4-owner-alert.js';

const invalidInputs = [
  { args: [], input: ' \n' },
  { args: ['--audience', 'ops'], input: 'one alert' },
  { args: ['--audience', 'user'], input: 'one alert' },
  { args: ['message'], input: 'one alert' },
];

test('zylos alert rejects arguments and empty input through the CLI', () => {
  const cli = fileURLToPath(new URL('../../zylos.js', import.meta.url));
  for (const { args, input } of invalidInputs) {
    const result = spawnSync(process.execPath, [cli, 'alert', ...args], { input, encoding: 'utf8' });
    assert.equal(result.status, 64, result.stderr);
    assert.match(result.stderr, /Usage: zylos alert/);
  }

  for (const flag of ['--help', '-h']) {
    const result = spawnSync(process.execPath, [cli, 'alert', flag], { input: '', encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage: zylos alert \(read message from stdin\)/);
  }
});

test('usage errors never invoke the sender', async () => {
  for (const { args, input } of invalidInputs) {
    let sends = 0;
    assert.equal(await alertCommand(args, {
      notify: () => { sends += 1; },
      readInput: async () => input,
      error: () => {},
    }), 64);
    assert.equal(sends, 0);
  }
});

test('zylos alert uses user routing even when operational alerts are disabled', async () => {
  const origin = { channel: 'dashboard', endpoint: 'origin' };
  const target = { channel: 'fixture', endpoint: 'owner' };
  for (const [outcome, expectedCode, expectedDestinations, expectedError] of [
    ['sent', 0, [target]],
    ['fallback', 0, [target, origin]],
    ['failed', 1, [target, origin], /Alert delivery failed|告警发送失败/],
    ['unknown', 2, [target], /Do not resend|请勿重发/],
  ]) {
    const deliveries = [];
    const errors = [];
    const status = await alertCommand([], {
      readInput: async () => '  test \n',
      readConfig: () => ({ alert_target: 'fixture:owner', ops_alerts: false }),
      error: message => errors.push(message),
      notify: (message, options) => notifyOwner(message, {
        ...options,
        log() {},
        sendAlert: async (destination, content) => {
          deliveries.push({ destination, content });
          if (outcome === 'unknown') {
            throw Object.assign(new Error('timeout'), { code: OWNER_NOTICE_SEND_UNKNOWN });
          }
          return outcome === 'sent' || outcome === 'fallback' && destination.channel === 'dashboard';
        },
      }),
    });
    assert.equal(status, expectedCode, outcome);
    assert.deepEqual(deliveries, expectedDestinations.map(destination => ({ destination, content: 'test' })), outcome);
    if (expectedError) {
      assert.equal(errors.length, 1, outcome);
      assert.match(errors[0], expectedError, outcome);
    } else {
      assert.deepEqual(errors, [], outcome);
    }
  }
});
