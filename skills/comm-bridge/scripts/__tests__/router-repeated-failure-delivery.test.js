import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import * as database from '../c4-db.js';
import { createDispatcher } from '../router/factory.js';
import { routerFixture, deferred, flush } from './helpers/router-fixture.js';

// Run only with isolated HOME/ZYLOS_DIR/PM2_HOME, short TMPDIR, private tmux
// socket paths and test databases; never use live resources. All external I/O
// in this file is injected; setup reads back and asserts the isolation paths.

after(() => database.close());

const originTarget = { channel: 'dashboard', endpoint: 'origin' };
const defaultMessage = count => `[Zylos] 对话「a」连续 ${count} 次没能重启。最后一次的原因：启动报错（START_FAILED）。系统会继续重试。\n[Zylos] Conversation "a" could not restart: ${count} attempts failed in a row. Last failure: launch error (START_FAILED). It keeps retrying.`;

async function setup(t, { readConfig = () => ({ state: 'ok', config: {} }), send = async () => true, inbound = false } = {}) {
  const f = routerFixture(t);
  const paths = Object.fromEntries(['HOME','ZYLOS_DIR','PM2_HOME','TMPDIR','TMUX_TMPDIR'].map(key => [key, process.env[key]]));
  const realHome = os.userInfo().homedir;
  for (const value of Object.values(paths)) assert.ok(value && value !== realHome && !value.startsWith(realHome + '/'));
  assert.ok(paths.ZYLOS_DIR.startsWith(paths.HOME + '/'));
  assert.ok(paths.PM2_HOME.startsWith(paths.HOME + '/'));
  assert.equal(f.filename, ':memory:');
  t.diagnostic(JSON.stringify({ paths, database: f.filename, externalIO: 'injected' }));
  f.put('origin');
  const row = f.add('a');
  if (!inbound) {
    f.sqlite.prepare("UPDATE conversations SET status='delivered' WHERE id=?").run(row.id);
    f.db.recordRunEnd('a', { runId: 'previous', reason: 'unexpected' });
  }
  const sends = [], logs = [];
  const adapter = f.deps.session;
  const dependencies = { ...f.deps,
    readZylosConfigStrict: readConfig,
    diagnostics: { diagnostic: f.deps.diagnostic, maintain() {} },
    log: message => logs.push(message),
    sendAlert: async (target, message) => { sends.push({ target, message }); return send(target, message, sends.length); },
    session: { ...adapter, launch: async input => {
      f.calls.push(['launch', input]);
      throw Object.assign(Error('private launch diagnostic must not appear in a notice'), { code: 'START_FAILED' });
    } },
  };
  delete dependencies.alert;
  const { poolSize, ...options } = f.options;
  const dispatcher = createDispatcher(dependencies, { ...options, delivery: { periodicEnabled: false } });
  t.after(async () => { await dispatcher.stop(); });
  async function rounds(n = 3) {
    for (let i = 0; i < n; i++) { dispatcher.tick(); await dispatcher.idle(); await flush(); }
  }
  await dispatcher.initialize();
  await rounds(2);
  async function failAfter(ms) { f.advance(ms); await rounds(); }
  async function fiveFailures() {
    for (const delay of [5000, 10000, 20000, 40000, 60000]) await failAfter(delay);
    assert.equal(f.calls.filter(call => call[0] === 'launch').length, 5);
    assert.equal(f.db.listRunEndings(['a'])[0].continuationPending, 1);
    assert.equal(f.db.listPendingContinuations().some(row => row.sessionGroup === 'a'), true);
    assert.equal(f.sqlite.prepare('SELECT count(*) n FROM control_queue').get().n, 0);
    for (let i = 0; i < 100 && sends.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(sends.length > 0, 'lazy notification path starts');
    await flush();
  }
  return { ...f, dispatcher, sends, logs, rounds, failAfter, fiveFailures, message: row };
}

test('queued launch errors send the bilingual restart notice on the second failure only', async t => {
  const target = { channel: 'telegram', endpoint: 'owner' };
  const f = await setup(t, { inbound: true, readConfig: () => ({ state: 'ok', config: { alert_target: 'telegram:owner' } }) });
  assert.equal(f.sends.length, 0);
  await f.failAfter(60000);
  assert.deepEqual(f.sends, [{ target, message: defaultMessage(2) }]);
  await f.failAfter(300000);
  assert.equal(f.sends.length, 1);
  assert.equal(f.row(f.message.id).status, 'pending');
  assert.equal(f.row(f.message.id).retry_count, 0);
});

// Factory alert composition boundary: run for routing/template changes; skip unrelated UI.
// The official runner isolates HOME/ZYLOS_DIR/PM2_HOME; SQLite is in-memory and runtime/send I/O is injected.
test('dispatcher sends current defaults to the configured destination and reloads destination and templates', async t => {
  let config = { alert_target: 'telegram:owner-one' };
  const f = await setup(t, { readConfig: () => ({ state: 'ok', config }) });
  await f.fiveFailures();
  assert.equal(f.sends.length, 1);
  assert.deepEqual(f.sends[0].target, { channel: 'telegram', endpoint: 'owner-one' });
  assert.equal(f.sends[0].message, defaultMessage(5));
  config = { alert_target: 'lark:owner-two', statusNotices: { brand: 'Partner', templates: { repeated_failure: {
    could_not_restart: { zh: '{group}/{count}/{reason}', en: '{group}:{count}:{reason}' },
    could_not_restart_launch_error: { zh: '错误 {code}', en: 'failure {code}' },
  } } } };
  await f.failAfter(1800000);
  assert.equal(f.sends.length, 2);
  assert.deepEqual(f.sends[1].target, { channel: 'lark', endpoint: 'owner-two' });
  assert.equal(f.sends[1].message, '[Partner] a/6/错误 START_FAILED\n[Partner] a:6:failure START_FAILED');
});

for (const failure of ['false', 'reject']) {
  // Transport fallback boundary: run for factory/shared notifier changes; skip unrelated scheduler changes.
  // The send substitute records calls only and never reaches a real communication channel.
  test(`dispatcher falls back to the Origin conversation when configured delivery returns ${failure}`, async t => {
    const f = await setup(t, { readConfig: () => ({ state: 'ok', config: { alert_target: 'telegram:owner' } }),
      send: async (_target, _message, attempt) => {
        if (attempt === 1) { if (failure === 'reject') throw Error('transport unavailable'); return false; }
        return true;
      } });
    await f.fiveFailures();
    assert.equal(f.sends.length, 2);
    assert.deepEqual(f.sends[0].target, { channel: 'telegram', endpoint: 'owner' });
    assert.deepEqual(f.sends[1].target, originTarget);
    assert.equal(f.sends[0].message, defaultMessage(5));
    assert.equal(f.sends[1].message, defaultMessage(5));
  });
}

// Pending-send lifecycle boundary: run for alert awaiting or Router stop changes; skip unrelated templates.
// The unresolved promise has no worker/process; cleanup always releases it before test teardown.
test('dispatcher scheduling and shutdown finish while notification delivery is pending', { timeout: 5000 }, async t => {
  const hold = deferred();
  t.after(() => hold.resolve(true));
  const f = await setup(t, { send: () => hold.promise });
  try {
    await f.fiveFailures();
    assert.equal(f.sends.length, 1);
    await f.failAfter(60000);
    assert.equal(f.calls.filter(call => call[0] === 'launch').length, 6);
    const message = f.add('system');
    assert.equal(message.session_group, 'origin');
    await f.rounds(3);
    assert.equal(f.row(message.id).status, 'delivered');
    await f.dispatcher.stop();
    assert.equal(f.sends.length, 1);
  } finally { hold.resolve(true); await flush(); }
});
