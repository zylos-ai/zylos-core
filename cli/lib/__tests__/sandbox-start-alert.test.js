import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runComponentSandbox } from '../sandbox/runner.js';
import * as db from '../../../skills/comm-bridge/scripts/c4-db.js';
import { SupervisorServerHealth } from '../../../skills/activity-monitor/scripts/supervisor-server-health.js';

const root = process.env.ZYLOS_DIR; // Set by scripts/run-node-tests.js before any imports.
const reason = 'SANDBOX_UNSUPPORTED';
const message = (name, stderr = 'test failure', code = reason) =>
  'Component sandbox for ' + name + ' failed [' + code + ']: ' + stderr;
const key = (name, text = message(name)) => 'sandbox_start:' + JSON.stringify([name, text]);
const originalError = { code: reason, message: 'test failure' };
let run = 0;

function rows() {
  try { return db.getStatusNoticeCooldowns(); }
  finally { db.close(); }
}

function seed(cooldownKey, options = {}) {
  try {
    db.reserveStatusNoticeCooldown({
      cooldownKey, channel: 'dashboard', endpoint: 'origin',
      statusType: 'unavailable', reason, ttl: 86400, ...options,
    });
  } finally { db.close(); }
}

function failStartup(name, alert, { stderr = 'test failure', options, ...dependencies } = {}) {
  return runComponentSandbox({ root, name, id: 'failure-' + ++run, ...options }, {
    alert, probe: () => ({ ok: false, code: reason, stderr }), ...dependencies,
  });
}

test('only confirmed delivery starts a 24-hour cooldown for the exact failure', async t => {
  const logs = t.mock.method(console, 'error', () => {});
  const sent = [];
  const alert = async text => {
    assert.equal(rows().some(row => row.cooldown_key === key('repeated', text)), false);
    sent.push(text);
    return true;
  };
  await assert.rejects(failStartup('repeated', alert), originalError);
  await assert.rejects(failStartup('repeated', alert), originalError);
  assert.deepEqual(sent, [message('repeated')]);
  assert.ok(logs.mock.calls.some(call =>
    call.arguments[0] === 'Sandbox start alert suppressed (already reported): ' + message('repeated')));
  const row = rows().find(row => row.cooldown_key === key('repeated'));
  assert.equal(row.expires_at - row.last_notified_at, 86400);

  await assert.rejects(failStartup('repeated', alert, { stderr: 'different failure' }), {
    code: reason, message: 'different failure',
  });
  assert.deepEqual(sent, [message('repeated'), message('repeated', 'different failure')]);
});

test('an alert can be sent again at the exact expiry second', async t => {
  const now = 1800000000;
  t.mock.method(Date, 'now', () => now * 1000);
  seed(key('expired'), { now: now - 86400 });
  assert.equal(rows().find(row => row.cooldown_key === key('expired')).expires_at, now);
  const alert = t.mock.fn(() => true);
  await assert.rejects(failStartup('expired', alert), originalError);
  assert.equal(alert.mock.callCount(), 1);
  assert.equal(rows().find(row => row.cooldown_key === key('expired')).expires_at, now + 86400);
});

for (const [outcome, send] of [
  ['throws', () => { throw new Error('test delivery error'); }],
  ['returns false', () => false],
  ['returns undefined', () => undefined],
]) {
  test('a subsequent failure retries when delivery ' + outcome, async t => {
    t.mock.method(console, 'error', () => {});
    const name = 'unconfirmed-' + outcome.replaceAll(' ', '-');
    await assert.rejects(failStartup(name, send), originalError);
    assert.equal(rows().some(row => row.cooldown_key === key(name)), false);
    const retry = t.mock.fn(() => true);
    await assert.rejects(failStartup(name, retry), originalError);
    assert.equal(retry.mock.callCount(), 1);
    assert.ok(rows().some(row => row.cooldown_key === key(name)));
  });
}

test('system sends bypass cooldowns and owner delivery', async t => {
  const previous = process.env.ZYLOS_SYSTEM_SEND;
  process.env.ZYLOS_SYSTEM_SEND = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.ZYLOS_SYSTEM_SEND;
    else process.env.ZYLOS_SYSTEM_SEND = previous;
  });
  const startAlerts = { reported: t.mock.fn(), record: t.mock.fn(), clear: t.mock.fn() };
  const notify = t.mock.method(SupervisorServerHealth.prototype, 'notify', () => true);
  await assert.rejects(failStartup('system-send', undefined, { startAlerts }), originalError);
  for (const callback of Object.values(startAlerts)) assert.equal(callback.mock.callCount(), 0);
  assert.equal(notify.mock.callCount(), 0);
});

for (const operation of ['reported', 'record']) {
  test('cooldown ' + operation + ' errors preserve delivery and the original startup error', async t => {
    const logs = t.mock.method(console, 'error', () => {});
    const alert = t.mock.fn(() => true);
    const startAlerts = { reported: t.mock.fn(), record: t.mock.fn(), clear: t.mock.fn() };
    startAlerts[operation] = t.mock.fn(() => { throw new Error('test database error'); });
    await assert.rejects(failStartup('db-error', alert, { startAlerts }), originalError);
    assert.equal(alert.mock.callCount(), 1);
    assert.equal(startAlerts[operation].mock.callCount(), 1);
    assert.ok(logs.mock.calls.some(call => call.arguments.includes('test database error')));
  });
}

test('the Core database maintenance gate still allows a delivery attempt', async t => {
  const dir = path.join(root, '.zylos/upgrade');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const marker = path.join(dir, 'active.json');
  fs.writeFileSync(marker, '{}', { mode: 0o600 });
  t.after(() => fs.unlinkSync(marker));
  assert.throws(db.getDb, /Core databases unavailable: stable maintenance entry missing/);
  const logs = t.mock.method(console, 'error', () => {});
  const alert = t.mock.fn(() => true);
  await assert.rejects(failStartup('maintenance', alert), originalError);
  assert.equal(alert.mock.callCount(), 1);
  assert.ok(logs.mock.calls.some(call => call.arguments[0] === 'Could not check sandbox start alert cooldown:'));
});

test('staging failures do not establish a cooldown for the regular service', async () => {
  const sent = [];
  const alert = text => { sent.push(text); return true; };
  await assert.rejects(failStartup('staged', alert, { options: { staging: 'staged-install' } }), originalError);
  assert.equal(rows().some(row => row.cooldown_key === key('staged')), false);
  await assert.rejects(failStartup('staged', alert), originalError);
  assert.deepEqual(sent, [message('staged'), message('staged')]);
});

test('hook startup failure leaves existing cooldowns alone and sends no alert', async t => {
  seed(key('hook-failure'));
  const before = rows();
  const alert = t.mock.fn();
  await assert.rejects(failStartup('hook-failure', alert, { options: { hook: { entry: 'hook.js' } } }), originalError);
  assert.equal(alert.mock.callCount(), 0);
  assert.deepEqual(rows(), before);
});

test('helper and staging failures still alert when a matching cooldown exists', async t => {
  seed(key('temporary'));
  const before = rows();
  const alert = t.mock.fn(() => true);
  await assert.rejects(failStartup('temporary', alert, { options: { role: 'helper' } }), originalError);
  await assert.rejects(failStartup('temporary', alert, { options: { staging: 'temporary-install' } }), originalError);
  assert.deepEqual(alert.mock.calls.map(call => call.arguments), [[message('temporary')], [message('temporary')]]);
  assert.deepEqual(rows(), before);
});

test('C4 deletes only rows with the exact requested prefix', () => {
  const prefix = 'test_prefix:a_b:';
  const remove = [prefix + 'one', prefix + 'two'];
  const keep = ['test_prefix:axb:one', 'test_prefix:a_bb:one', 'other:' + prefix];
  for (const value of [...remove, ...keep]) seed(value);
  const before = rows();
  try { db.clearStatusNoticeCooldownsByPrefix(prefix); }
  finally { db.close(); }
  assert.deepEqual(rows(), before.filter(row => !remove.includes(row.cooldown_key)));
});

const fixture = fileURLToPath(new URL('./fixtures/sandbox-start-alert-runner.mjs', import.meta.url));
const linuxOnly = { skip: process.platform !== 'linux' };

async function handshake(t, name, mode = 'service') {
  // The runtime reserves /dev, which may contain the test runner's SQLite root.
  const instance = fs.realpathSync(fs.mkdtempSync('/tmp/sandbox-alert-'));
  t.after(() => fs.rmSync(instance, { recursive: true, force: true }));
  const child = spawn(process.execPath, [fixture, instance, name, 'handshake-' + ++run, mode], {
    detached: true, env: { ...process.env, ZYLOS_SYSTEM_SEND: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  let output = '', errors = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 8000);
  const [code, signal] = await once(child, 'close').finally(() => clearTimeout(timeout));
  assert.equal(signal, null, errors);
  assert.equal(code, 0, errors);
  return { ...JSON.parse(output), errors };
}

test('successful handshakes clear only that component and allow another alert', linuxOnly, async t => {
  const remove = [key('a'), key('a', message('a', 'other failure')), key('a_b')];
  const keep = [key('ab'), key('axb'), 'delivery_failure:sandbox-start-test'];
  for (const value of [...remove, ...keep]) seed(value);
  const before = rows();
  for (const name of ['a', 'a_b']) {
    const result = await handshake(t, name);
    assert.equal(result.exitCode, 2, result.failure || result.errors);
    assert.deepEqual(result.sent, []);
  }
  assert.deepEqual(rows(), before.filter(row => !remove.includes(row.cooldown_key)));
  const alert = t.mock.fn(() => true);
  await assert.rejects(failStartup('a', alert), originalError);
  assert.equal(alert.mock.callCount(), 1);
});

test('SIGTERM during cleanup reaches the child through the stop pipe', linuxOnly, async t => {
  const result = await handshake(t, 'stop-during-clear', 'stop');
  assert.equal(result.exitCode, 23, result.failure || result.errors);
  assert.deepEqual(result.sent, []);
});

test('a cleanup error preserves the sandbox exit code', linuxOnly, async t => {
  const result = await handshake(t, 'clear-failure', 'clear-error');
  assert.equal(result.exitCode, 2, result.failure || result.errors);
  assert.deepEqual(result.sent, []);
  assert.match(result.errors, /Could not clear sandbox start alert cooldowns: test cleanup failure/);
});

for (const mode of ['staging', 'helper', 'hook', 'upgrade', 'upgrade-failure', 'feed-error']) {
  test(mode + ' leaves existing cooldowns untouched', linuxOnly, async t => {
    const name = 'kept-' + mode;
    seed(key(name));
    if (mode === 'feed-error') seed(key(name, message(name, 'test feed failure', 'SANDBOX_START_FAILED')));
    const before = rows();
    const result = await handshake(t, name, mode);
    if (mode === 'feed-error') {
      assert.equal(result.failure, 'test feed failure');
      assert.deepEqual(result.sent, []);
    } else if (mode === 'upgrade-failure') {
      assert.equal(result.failure, originalError.message);
      assert.deepEqual(result.sent, [message(name)]);
    } else {
      assert.equal(result.exitCode, 2, result.failure || result.errors);
      assert.deepEqual(result.sent, []);
    }
    assert.deepEqual(rows(), before);
  });
}

function installNoticeComponent(t, name, type) {
  const dir = path.join(root, '.claude/skills', name);
  fs.mkdirSync(dir, { recursive: true });
  if (type) fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ntype: ${type}\n---\n`);
  const registry = path.join(root, '.zylos/components.json');
  fs.mkdirSync(path.dirname(registry), { recursive: true });
  fs.writeFileSync(registry, JSON.stringify({ [name]: { skillDir: dir } }));
  t.after(() => fs.unlinkSync(registry));
}

test('channel sandbox startup failures use user alert delivery by default', async t => {
  const name = 'channel-default-audience';
  installNoticeComponent(t, name, 'communication');
  const notify = t.mock.method(SupervisorServerHealth.prototype, 'notify', () => true);
  await assert.rejects(failStartup(name, () => false), originalError);
  assert.equal(notify.mock.callCount(), 1);
  const [, options] = notify.mock.calls[0].arguments;
  assert.equal(options?.audience, 'user');
  assert.equal(options?.reportUnknown, true);
});

test('a channel startup notice uses its own cooldown, which a successful start clears', linuxOnly, async t => {
  const name = 'test-channel';
  installNoticeComponent(t, name, 'communication');
  const sent = [];
  const userAlert = text => { sent.push(text); return true; };
  const ops = [];
  const alert = text => { ops.push(text); return true; };
  await assert.rejects(failStartup(name, alert, { userAlert }), originalError);
  await assert.rejects(failStartup(name, alert, { userAlert, stderr: 'new error' }), { code: reason, message: 'new error' });
  assert.deepEqual(ops, [message(name), message(name, 'new error')]);
  const notice = 'test-channel 组件没能启动，通过它收发的消息暂时不可用。\n' +
    'The test-channel component could not start. Sending and receiving messages through it is temporarily unavailable.';
  assert.deepEqual(sent, [notice]);
  assert.ok(rows().some(row => row.cooldown_key === key(name, null)));
  const restarted = await handshake(t, name, 'channel-failure');
  assert.equal(restarted.failure, 'channel-failure');
  assert.deepEqual(restarted.sent, [message(name, 'channel-failure')]);
  const result = await handshake(t, name);
  assert.equal(result.exitCode, 2, result.failure || result.errors);
  assert.equal(rows().some(row => row.cooldown_key === key(name, null)), false);
  await assert.rejects(failStartup(name, alert, { userAlert }), originalError);
  assert.deepEqual(sent, [notice, notice]);
});

for (const [label, result, expected] of [
  ['unknown', () => { throw Object.assign(new Error('delivery uncertain'), { code: 'OWNER_NOTICE_SEND_UNKNOWN' }); }, 1],
  ['definitely failed', () => false, 2],
]) {
  test(`channel cooldown reflects ${label} user alert delivery`, async t => {
    const name = 'channel-' + expected;
    installNoticeComponent(t, name, 'communication');
    const userAlert = t.mock.fn(result);
    for (const stderr of ['test failure', 'other error']) {
      await assert.rejects(failStartup(name, () => false, { userAlert, stderr }), { code: reason, message: stderr });
    }
    assert.equal(userAlert.mock.callCount(), expected);
    assert.equal(rows().some(row => row.cooldown_key === key(name, null)), expected === 1);
  });
}

test('regular startup is the only role that can emit a channel notice', async t => {
  const name = 'channel-temporary';
  installNoticeComponent(t, name, 'communication');
  const userAlert = t.mock.fn();
  for (const options of [{ role: 'helper' }, { staging: 'install' }, { hook: { entry: 'hook.js' } }]) {
    await assert.rejects(failStartup(name, () => false, { userAlert, options }), originalError);
  }
  const previous = process.env.ZYLOS_SYSTEM_SEND;
  process.env.ZYLOS_SYSTEM_SEND = '1';
  try { await assert.rejects(failStartup(name, undefined, { userAlert }), originalError); }
  finally {
    if (previous === undefined) delete process.env.ZYLOS_SYSTEM_SEND;
    else process.env.ZYLOS_SYSTEM_SEND = previous;
  }
  assert.equal(userAlert.mock.callCount(), 0);
});

test('cancelling a regular channel startup skips the channel notice', linuxOnly, async t => {
  const name = 'channel-cancelled';
  const result = await handshake(t, name, 'channel-cancelled');
  assert.equal(result.failure, 'channel-cancelled');
  assert.deepEqual(result.sent, [message(name, 'channel-cancelled')]);
});

for (const type of ['service', undefined]) {
  test(`channel notice skips ${type ?? 'missing SKILL.md'}`, async t => {
    const name = 'channel-without-type';
    installNoticeComponent(t, name, type);
    const userAlert = t.mock.fn();
    await assert.rejects(failStartup(name, () => false, { userAlert }), originalError);
    assert.equal(userAlert.mock.callCount(), 0);
  });
}

for (const operation of ['reported', 'record']) {
  test(`channel cooldown ${operation} failure preserves original startup error`, async t => {
    const name = 'channel-db-' + operation;
    installNoticeComponent(t, name, 'communication');
    t.mock.method(console, 'error', () => {});
    const userAlert = t.mock.fn(() => true);
    const startAlerts = { reported: () => false, record: () => null };
    startAlerts[operation] = (component, text) => {
      assert.equal(component, name);
      if (text === null) throw new Error('test database error');
      return false;
    };
    await assert.rejects(failStartup(name, () => false, { userAlert, startAlerts }), originalError);
    assert.equal(userAlert.mock.callCount(), operation === 'reported' ? 0 : 1);
  });
}
