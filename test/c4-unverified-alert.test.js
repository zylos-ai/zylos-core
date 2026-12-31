import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { reserveStatusNoticeCooldown } from '../skills/comm-bridge/scripts/c4-db.js';
import assert from 'node:assert/strict';
import { createDispatcher } from '../skills/comm-bridge/scripts/router/factory.js';
import { receive } from '../skills/comm-bridge/scripts/c4-receive.js';
import { buildReceiveArgs } from '../skills/scheduler/scripts/runtime.js';
import { deferred, flush, routerFixture } from '../skills/comm-bridge/scripts/__tests__/helpers/router-fixture.js';
import { createFailureAlertSender } from '../skills/comm-bridge/scripts/failure-alert.js';

// Real Router, C4 store and owner notifier, from terminal settlement through
// reply lookup, audience routing and shutdown. Run for changes to those paths.
// Unrelated UI work can skip this file. Run through the isolated Node test
// runner as a dedicated test OS user with private HOME, ZYLOS_DIR, PM2_HOME,
// short TMPDIR and TZ=Asia/Singapore. Keep the run disconnected from live
// resources. The fixture owns its SQLite store and substitutes terminal I/O,
// timers and channel sends.
const WAIT_MS = 300_000;
const CHANNEL = 'telegram';
const ENDPOINT = 'room|msg:31';
const OWNER = { channel: 'telegram', endpoint: 'owner' };

function fakeAlertTimers(t, now) {
  const timers = new Set();
  const setRealTimeout = globalThis.setTimeout;
  const clearRealTimeout = globalThis.clearTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (delay !== WAIT_MS) return setRealTimeout(callback, delay, ...args);
    const timer = {
      callback, due: now() + delay, unrefCalled: false,
      unref() { this.unrefCalled = true; return this; },
    };
    timers.add(timer);
    return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', timer => {
    if (!timers.delete(timer)) clearRealTimeout(timer);
  });
  return {
    timers,
    async fireDue() {
      for (const timer of timers) {
        if (timer.due > now()) continue;
        timers.delete(timer);
        timer.callback();
      }
      await flush();
    },
  };
}

async function setup(t, { opsEnabled = false, lookupFails = false, beforeClose = () => {} } = {}) {
  // Prime the real notification module imports before advancing the fake clock.
  await import('../skills/activity-monitor/scripts/supervisor-server-health.js');
  await import('../skills/activity-monitor/scripts/supervisor-server-observation.js');
  const f = routerFixture(t, { mode: 'single', initialClock: Math.floor(Date.now() / 1000) * 1000 + 871, databaseFile: true });
  fs.mkdirSync(path.join(process.env.ZYLOS_DIR, '.claude', 'skills', CHANNEL), { recursive: true });
  const timer = fakeAlertTimers(t, f.now);
  const live = f.put('origin', { runtime: 'codex', runtimeSessionId: 'session-origin' });
  const sends = [], lookups = [], logs = [];
  let onPaste;
  const db = {
    ...f.db,
    reserveStatusNoticeCooldown: claim => reserveStatusNoticeCooldown(claim, f.sqlite),
    hasDeliveredOutboundTo(...args) {
      lookups.push(args);
      if (lookupFails) throw new Error('fixture lookup failed');
      return f.db.hasDeliveredOutboundTo(...args);
    },
  };
  const { deliverConversation, deliverControl, alert, ...providers } = f.deps;
  const dispatcher = createDispatcher({
    ...providers, db,
    diagnostics: { diagnostic: providers.diagnostic, maintain() {} },
    log: entry => logs.push(entry),
    readZylosConfigStrict: () => ({ state: 'ok', config: {
      alert_target: 'telegram:owner', ...(opsEnabled ? { ops_alerts: true } : {}),
    } }),
    sendAlert: async (target, text) => { sends.push({ target, text }); return true; },
    readSessionState: async () => ({ identity: live, status: {
      valid: true, value: { state: 'idle', health: 'ok', idle_seconds: 4, proc: { alive: true } },
    } }),
    openTmuxConnection: async () => ({ command: async () => '0', close: beforeClose }),
    resolveSessionTarget: async () => ({ ...live, sessionGroup: 'origin', sessionId: '$1', paneId: '%1', serverGeneration: 'fixture' }),
    revalidateSessionTarget: async () => {},
    formatConversation: row => row.content,
    session: {
      sendText: async () => {},
      sendKeys: async () => { f.advance(2000); throw Object.assign(new Error('unverified'), { code: 'ENTER_UNVERIFIED' }); },
      launch: async () => assert.fail('fixture already has a ready session'),
    },
    sleep: async () => {},
    notifyDelivered: fact => onPaste?.(fact),
    notifyDeliveryFailed() {},
  }, { delivery: { periodicEnabled: false, captureEnabled: false } });

  const inbound = () => f.store.insertConversation('in', CHANNEL, ENDPOINT, 'request');
  const stamp = (row, at) => f.sqlite.prepare("UPDATE conversations SET timestamp=datetime(?,'unixepoch') WHERE id=?")
    .run(Math.floor(at / 1000), row.id);
  function reply({ direction = 'out', channel = CHANNEL, endpoint = ENDPOINT, status = 'delivered', action, at } = {}) {
    const row = f.store.insertConversation(direction, channel, endpoint, 'fixture reply', { deliveryAction: action });
    stamp(row, at);
    if (status === 'failed') {
      // Mirror the outbound send failure transition in c4-send-external.js.
      assert.equal(f.sqlite.prepare("UPDATE conversations SET status='failed' WHERE id=?").run(row.id).changes, 1);
    }
    if (direction === 'in') {
      assert.equal(f.store.claimConversation(row.id, { sessionMode: 'single' }), true);
      assert.equal(f.store.markDelivered(row.id, { sessionId: live.sessionId }), true);
    }
  }
  async function settle(row, observePaste) {
    onPaste = observePaste;
    for (let attempt = 1; attempt <= 2; attempt++) {
      await dispatcher.idle();
      dispatcher.tick();
      await dispatcher.idle();
      assert.equal(f.row(row.id).retry_count, attempt, JSON.stringify(f.events));
      assert.equal(f.row(row.id).status, attempt === 1 ? 'pending' : 'failed');
    }
    onPaste = undefined;
    await flush();
  }
  return { f, timer, dispatcher, sends, logs, lookups, inbound, reply, settle };
}

const replies = [
  ['matching reply after terminal failure', { offset: 3000 }, 'ops'],
  ['different message marker', { endpoint: 'room|msg:32', offset: 1000 }, 'user'],
  ['different channel', { channel: 'lark', offset: 1000 }, 'user'],
  ['no message marker', { endpoint: 'room', offset: 1000 }, 'user'],
  ['failed send', { status: 'failed', offset: 1000 }, 'user'],
  ['system notice', { action: 'system_notice', offset: 1000 }, 'user'],
  ['inbound message', { direction: 'in', offset: 1000 }, 'user'],
  ['reply before the last paste', { offset: -1000 }, 'user'],
  ['reply between paste and terminal failure', { offset: 1000 }, 'ops'],
  ['reply in the same second as paste', { offset: -300 }, 'ops'],
  ['no outbound', null, 'user'],
];

for (const [name, candidate, audience] of replies) {
  test(`terminal unconfirmed delivery classifies ${name} as ${audience}`, async t => {
    const x = await setup(t);
    t.after(() => x.dispatcher.stop());
    const row = x.inbound();
    await x.dispatcher.initialize();
    let pasteAt;
    let attempts = 0, replyRecorded = false;
    await x.settle(row, fact => {
      pasteAt = fact.pastedAt;
      if (++attempts === 2 && candidate && candidate.offset < 2000) {
        x.reply({ ...candidate, at: pasteAt + candidate.offset });
        replyRecorded = true;
      }
    });

    assert.equal(attempts, 2);
    assert.equal(replyRecorded, Boolean(candidate && candidate.offset < 2000));
    assert.equal(x.timer.timers.size, 1);
    assert.equal([...x.timer.timers][0].unrefCalled, true);
    assert.deepEqual(x.sends, []);
    assert.deepEqual(x.lookups, []);
    if (candidate?.offset >= 2000) {
      x.f.advance(candidate.offset - 2000);
      x.reply({ ...candidate, at: x.f.now() });
    }
    x.f.advance(WAIT_MS - 1 - Math.max(0, (candidate?.offset ?? 0) - 2000));
    await x.timer.fireDue();
    assert.deepEqual(x.lookups, []);
    assert.deepEqual(x.sends, []);
    x.f.advance(1);
    await x.timer.fireDue();

    assert.deepEqual(x.lookups, [[CHANNEL, ENDPOINT, Math.floor(pasteAt / 1000)]]);
    const skipped = x.logs.filter(line => String(line).startsWith('Operational alert skipped'));
    if (audience === 'ops') {
      assert.equal(skipped.length, 1);
      assert.deepEqual(x.sends, []);
    } else {
      assert.deepEqual(skipped, []);
      assert.equal(x.sends.length, 1);
      assert.deepEqual(x.sends[0].target, OWNER);
      assert.match(x.sends[0].text, new RegExp(`#${row.id}\\b`));
    }
    assert.equal(x.timer.timers.size, 0);
  });
}

for (const addressedReply of [true, false]) {
  test(`Dashboard ${addressedReply ? 'message reply is ops' : 'conversation-only send leaves the user alert due'}`, async t => {
    const x = await setup(t);
    t.after(() => x.dispatcher.stop());
    const row = x.f.store.insertConversation('in', 'dashboard', 'conversation_a', 'request');
    assert.equal(row.endpoint_id, 'conversation_a');
    await x.dispatcher.initialize();
    let pastedAt;
    await x.settle(row, fact => { pastedAt = fact.pastedAt; });
    const endpoint = addressedReply ? `conversation_a|msg:${row.id}` : 'conversation_a';
    x.reply({ channel: 'dashboard', endpoint, at: x.f.now() });
    x.f.advance(WAIT_MS);
    await x.timer.fireDue();

    assert.deepEqual(x.lookups, [['dashboard', `conversation_a|msg:${row.id}`, Math.floor(pastedAt / 1000)]]);
    const skipped = x.logs.filter(line => String(line).startsWith('Operational alert skipped'));
    assert.equal(skipped.length, addressedReply ? 1 : 0);
    assert.equal(x.sends.length, addressedReply ? 0 : 1);
    if (!addressedReply) {
      assert.deepEqual(x.sends[0].target, OWNER);
      assert.match(x.sends[0].text, new RegExp(`#${row.id}\\b`));
    }
  });
}

for (const opsEnabled of [false, true]) {
  test(`an answered check preserves the user cooldown with ops ${opsEnabled ? 'enabled' : 'off'}`, async t => {
    const x = await setup(t, { opsEnabled });
    t.after(() => x.dispatcher.stop());
    const first = x.inbound();
    const second = x.f.store.insertConversation('in', CHANNEL, 'room|msg:32', 'second');
    const third = x.f.store.insertConversation('in', CHANNEL, 'room|msg:33', 'third');
    await x.dispatcher.initialize();
    let pasteAt;
    await x.settle(first, fact => { pasteAt = fact.pastedAt; });
    x.reply({ at: pasteAt + 1000 });
    await x.settle(second);
    await x.settle(third);
    assert.equal(x.timer.timers.size, 3);
    x.f.advance(WAIT_MS - 8000);
    await x.timer.fireDue();
    assert.equal(x.lookups.length, 1);
    assert.equal(x.sends.length, opsEnabled ? 1 : 0);
    x.f.advance(8000);
    await x.timer.fireDue();
    const ids = opsEnabled ? [first.id, second.id] : [second.id];
    assert.equal(x.sends.length, ids.length);
    for (const [index, id] of ids.entries()) {
      assert.deepEqual(x.sends[index].target, OWNER);
      assert.match(x.sends[index].text, new RegExp(`#${id}\\b`));
    }
    assert.equal(x.lookups.length, 3);
  });
}

for (const noReply of [false, true]) {
  test(`scheduled receive without a reply address is ops (${noReply ? '--no-reply' : 'endpoint omitted'})`, async t => {
    const x = await setup(t);
    t.after(() => x.dispatcher.stop());
    const [, ...args] = buildReceiveArgs('scheduled request', noReply
      ? { sessionComponent: CHANNEL } : { replyChannel: CHANNEL }, 'unused-receiver-path');
    assert.equal(args.includes('--no-reply'), noReply);
    if (noReply) args.push('--endpoint', ENDPOINT);
    const result = await receive(args, {
      db: x.f.db, readSessionMode: x.f.deps.readSessionMode,
      queryRoute: async () => ({ runtime: 'codex', health: 'ok' }),
      appendEntryEvent() {},
    });
    const row = x.f.row(result.id);
    assert.equal(row.endpoint_id, null);
    await x.dispatcher.initialize();
    await x.settle(row);
    assert.deepEqual(x.sends, []);
    assert.equal(x.timer.timers.size, 1);
    x.f.advance(WAIT_MS);
    await x.timer.fireDue();
    assert.deepEqual(x.lookups, []);
    assert.deepEqual(x.sends, []);
    assert.equal(x.logs.filter(line => String(line).startsWith('Operational alert skipped')).length, 1);
  });
}

test('lookup error produces a delayed user alert', async t => {
  const x = await setup(t, { lookupFails: true });
  t.after(() => x.dispatcher.stop());
  const row = x.inbound();
  await x.dispatcher.initialize();
  await x.settle(row);
  assert.deepEqual(x.sends, []);
  x.f.advance(WAIT_MS);
  await x.timer.fireDue();
  assert.equal(x.lookups.length, 1);
  assert.equal(x.logs.filter(entry => entry?.message === 'fixture lookup failed').length, 1);
  assert.equal(x.sends.length, 1);
  assert.deepEqual(x.sends[0].target, OWNER);
});

test('Router stop cancels the timer and guards a callback already dequeued at shutdown', async t => {
  const x = await setup(t);
  t.after(() => x.dispatcher.stop());
  const row = x.inbound();
  await x.dispatcher.initialize();
  await x.settle(row);
  assert.equal(x.timer.timers.size, 1);
  const [timer] = x.timer.timers;
  await x.dispatcher.stop();
  assert.equal(x.timer.timers.size, 0);
  const logsBeforeClose = [...x.logs];
  x.f.sqlite.close();
  timer.callback();
  await flush();
  assert.deepEqual(x.lookups, []);
  assert.deepEqual(x.sends, []);
  assert.deepEqual(x.logs, logsBeforeClose);
});

test('terminal settlement concurrent with Router stop cannot register a check', async t => {
  const closing = deferred(), release = deferred();
  let shouldHold = false;
  const x = await setup(t, { beforeClose: () => {
    if (!shouldHold) return;
    closing.resolve();
    return release.promise;
  } });
  t.after(() => { release.resolve(); return x.dispatcher.stop(); });
  const row = x.inbound();
  await x.dispatcher.initialize();
  await x.dispatcher.idle();
  x.dispatcher.tick();
  await x.dispatcher.idle();
  assert.equal(x.f.row(row.id).retry_count, 1);
  shouldHold = true;
  x.dispatcher.tick();
  await closing.promise;
  const stopped = x.dispatcher.stop();
  release.resolve();
  await stopped;
  assert.equal(x.f.row(row.id).status, 'failed');
  const logsBeforeClose = [...x.logs];
  x.f.sqlite.close();
  assert.equal(x.timer.timers.size, 0);
  x.f.advance(WAIT_MS);
  await x.timer.fireDue();
  assert.deepEqual(x.lookups, []);
  assert.deepEqual(x.sends, []);
  assert.deepEqual(x.logs, logsBeforeClose);
});

test('missing paste time and other terminal reasons are immediate user alerts', async t => {
  const f = routerFixture(t, { mode: 'single' });
  const timer = fakeAlertTimers(t, f.now);
  const sends = [];
  const alerts = createFailureAlertSender({
    now: f.now, log: error => assert.fail(error),
    db: { ...f.db, reserveStatusNoticeCooldown: claim => reserveStatusNoticeCooldown(claim, f.sqlite),
      getConversationsByRange: (start, end) => f.sqlite.prepare('SELECT * FROM conversations WHERE id BETWEEN ? AND ?').all(start, end),
      hasDeliveredOutboundTo: () => assert.fail('immediate path cannot look for replies') },
    notifyOwner: async (message, audience) => { sends.push({ message, audience }); },
  });
  t.after(() => alerts.stop());
  const cases = [
    ['delivery_unverified', ENDPOINT, null],
    ['delivery_unverified', null, undefined],
    ['delivery_failed', ENDPOINT, f.now()],
    ['orphan_retry_exhausted', ENDPOINT, undefined],
  ];
  for (const [reason, endpoint, pastedAt] of cases) {
    const record = f.store.insertConversation('in', CHANNEL, endpoint, 'fixture');
    // Consecutive immediate user alerts of the same reason share the cooldown.
    f.advance(600_000);
    alerts.send(reason === 'orphan_retry_exhausted' ? record.id : record, reason, pastedAt);
    await flush();
    assert.match(sends.at(-1)?.message ?? '', new RegExp(`#${record.id}\\b`));
  }
  assert.deepEqual(sends.map(entry => entry.audience), ['user', 'user', 'user', 'user']);
  assert.equal(timer.timers.size, 0);
});
