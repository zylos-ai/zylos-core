import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { ATTACHMENTS_DIR, PENDING_MAX_AGE_SECONDS } from '../c4-config.js';
import { createDelivery } from '../router/delivery.js';
import { formatConversation } from '../router/format.js';
import { getRuntime } from '../../../../cli/lib/runtime/index.js';
import { fixture } from './c4-v2-test-helpers.js';
import { routerFixture } from './helpers/router-fixture.js';
const error = code => Object.assign(new Error(code), { code });
function setup(t, options = {}, f = fixture(t)) {
  const calls = [], sleeps = [];
  const target = { ready: true, runtime: 'codex', runId: 'r1', sessionId: '$1', paneId: '%1', serverGeneration: '1:1', runtimeSessionId: 's1' };
  let time = 100000;
  const state = { state: 'idle', idle_seconds: 4, health: 'ok', proc: { alive: true }, active_tools: 0, last_api_activity: 100 };
  const connection = { close: async () => calls.push(['close']), command: async args => { calls.push(['command', args]); return args.at(-1) === '#{cursor_x}' ? '2' : '0'; } };
  const adapter = {
    sendText: async args => { assert.equal(args.runtime, target.runtime); calls.push(['paste', args]); },
    sendKeys: async args => { if (args.keys.some(key => !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(key))) throw new TypeError('Invalid key'); calls.push(['keys', args]); },
    captureScreen: async args => { calls.push(['capture', args]); return '❯ '; },
  };
  const controls = new Map();
  const db = { ...f.store,
    getControlById: id => controls.get(id),
    requeueControl: id => { calls.push(['requeueControl', id]); controls.get(id).status = 'pending'; },
    ackControl: id => { calls.push(['ackControl', id]); controls.get(id).status = 'done'; },
    retryOrFailControl: id => { calls.push(['retryControl', id]); controls.get(id).status = 'pending'; },
    failStaleTargetControl: id => { calls.push(['staleControl', id]); controls.get(id).status = 'timeout'; },
    markDelivered: (...args) => { calls.push(['markDelivered', ...args]); return f.store.markDelivered(...args); },
    failDelivery: (...args) => { calls.push(['failDelivery', ...args]); return f.store.failDelivery(...args); },
    requeueConversation: (...args) => { calls.push(['requeue', ...args]); return f.store.requeueConversation(...args); },
  };
  const deps = { db, getSessionMode: () => 'multi', now: () => time,
    sleep: async ms => { sleeps.push(ms); time += ms; },
    openTmuxConnection: async () => connection,
    resolveSessionTarget: async ({ sessionGroup }) => { calls.push(['resolve', sessionGroup]); return target; },
    revalidateSessionTarget: async args => { assert.equal(args.target, target); assert.equal(args.connection, connection); calls.push(['validate']); },
    readSessionState: async (group, options) => { assert.deepEqual(options, { freshnessMs: 5000 }); return { identity: { ...target, present: true }, status: { valid: true, value: state } }; },
    readRuntimeHealth: () => ({ health: 'ok' }), readCurrentSession: async () => ({ runId: target.runId, sessionId: 's2' }),
    session: adapter,
    formatConversation: row => `safe:${row.content}`, notifyDelivered: data => { calls.push(['notify', data]); },
    diagnostic: (event, fields) => calls.push(['diagnostic', event, fields]),
  };
  function message(channel = 'telegram') {
    const row = f.store.insertConversation('in', channel, 'e', 'hi');
    const id = typeof row === 'number' ? row : row.id;
    assert.equal(f.store.claimConversation(id), true);
    return f.db.prepare('SELECT * FROM conversations WHERE id=?').get(id);
  }
  function control(content = 'plain', extra = {}) { const row = { id: controls.size + 100, content, session_group: 'origin', status: 'running', ...extra }; controls.set(row.id, row); return row; }
  return { ...f, target, state, connection, adapter, deps, db, calls, sleeps, message, control,
    row: id => f.db.prepare('SELECT * FROM conversations WHERE id=?').get(id),
    create: override => createDelivery(deps, { periodicEnabled: false, ...options, ...override }) };
}

for (const stopAll of [false, true]) {
  test(`a ${stopAll ? 'stop-all' : 'plain interrupt'} delivers its notice and then fresh input while the turn stays busy`, async t => {
    const router = routerFixture(t);
    const f = setup(t, { idleHoldMs: 0, idleWaitMs: 0 },
      { db: router.sqlite, store: router.store });
    router.put('origin');
    const group = 'a';
    const live = router.put(group);
    const earlier = router.add(group);
    assert.equal(router.db.claimConversation(earlier.id), true);
    assert.equal(router.db.markDelivered(earlier.id, { sessionId: live.sessionId }), true);
    Object.assign(f.target, { runtime: live.runtime, runId: live.runId, runtimeSessionId: live.sessionId });
    // The runtime never supplies a Stop hook or idle state in this fixture.
    Object.assign(f.state, { state: 'busy', idle_seconds: 0 });
    const controlStatus = router.sqlite.prepare("UPDATE control_queue SET status=? WHERE id=? AND status='running'");
    f.deps.db = { ...router.db,
      ackControl: id => controlStatus.run('done', id),
      requeueControl: id => controlStatus.run('pending', id),
    };
    f.deps.now = router.now;
    f.deps.sleep = async ms => router.advance(ms);
    f.deps.readCurrentSession = router.deps.readCurrentSession;
    const actions = [];
    const sendKeys = f.adapter.sendKeys;
    f.adapter.sendKeys = async args => {
      if (args.keys[0] === 'Escape') actions.push({ input: 'Escape', at: router.now() });
      return sendKeys(args);
    };
    const sendText = f.adapter.sendText;
    f.adapter.sendText = async args => {
      actions.push({ input: args.text, at: router.now() });
      return sendText(args);
    };
    const delivery = f.create();
    t.after(() => delivery.stop());
    Object.assign(router.deps, {
      deliverControl: delivery.deliverControl, deliverConversation: delivery.deliverConversation,
      canAttemptDelivery: delivery.canAttempt,
    });
    await router.create().initialize();
    const targetBinding = { expectedRunId: live.runId, expectedSessionId: live.sessionId,
      tmuxTarget: { serverGeneration: f.target.serverGeneration, sessionId: f.target.sessionId, paneId: f.target.paneId } };
    const notice = '[Stopped]';
    const controlId = stopAll
      ? router.db.cancelQueued(group, { requestId: 'stop', targetBinding, notice, sendNotice: true }).interrupt.controlId
      : router.db.queueBoundInterrupt(group, { targetBinding, notice, deduplicate: true }).id;
    const noticeRow = router.sqlite.prepare('SELECT id,require_idle FROM conversations WHERE content=?').get(notice);
    const next = router.add(group);
    await router.rounds(4);

    assert.equal(router.db.getControlById(controlId).status, 'done');
    assert.deepEqual(actions.map(action => action.input), ['Escape', 'safe:' + notice, 'safe:body']);
    assert.equal(actions[1].at - actions[0].at, 1000);
    assert.ok(actions[2].at - actions[0].at < 5000);
    assert.equal(router.row(noticeRow.id).status, 'delivered');
    assert.equal(router.row(next.id).status, 'delivered');
    assert.equal(noticeRow.require_idle, 0, 'new notices are persisted without the idle gate');
  });
}

for (const group of ['origin', 'a']) {
  test(`runtime outage holds ${group} messages until healthy and ready, then delivers in order`, async t => {
    const router = routerFixture(t);
    const f = setup(t, {}, { db: router.sqlite, store: router.store });
    router.put('origin');
    if (group !== 'origin') router.put(group);
    const ids = [router.add(group).id, router.add(group).id, router.add(group).id];
    const statuses = () => ids.map(id => router.row(id).status);
    let health = 'unavailable';
    f.deps.now = router.now;
    f.deps.readRuntimeHealth = () => ({ health });
    f.deps.formatConversation = (row, options) => formatConversation(row, { ...options, now: router.now() });
    const delivery = f.create();
    t.after(() => delivery.stop());
    router.deps.deliverConversation = delivery.deliverConversation;

    await router.create().initialize();
    await router.rounds(4);
    assert.deepEqual(statuses(), ['pending', 'pending', 'pending']);
    assert.ok(!f.calls.some(([kind]) => kind === 'paste'));
    router.advance((PENDING_MAX_AGE_SECONDS + 1) * 1000);
    health = 'ok';
    router.put(group, { ready: false });
    f.target.ready = false;
    await router.rounds(4);
    assert.deepEqual(statuses(), ['pending', 'pending', 'pending']);
    assert.ok(!f.calls.some(([kind]) => kind === 'paste'));
    router.put(group);
    f.target.ready = true;
    await router.rounds(6);
    assert.deepEqual(f.calls.filter(([kind]) => kind === 'notify').map(([, data]) => data.conversationId), ids);
    for (const [, { text }] of f.calls.filter(([kind]) => kind === 'paste')) assert.match(text, /waited in the queue for/);
    assert.deepEqual(statuses(), ['delivered', 'delivered', 'delivered']);
  });
}

// actual conditional ledger with bound I/O fixture.
test('successful paste notifies immediately, reads current same-run F3 and drains before markDelivered', async t => {
  const f = setup(t), row = f.message();
  f.deps.notifyDelivered = data => { f.calls.push(['notify', data]); return new Promise(() => {}); };
  await f.create().deliverConversation(row);
  assert.equal(f.row(row.id).status, 'delivered'); assert.equal(f.row(row.id).session_id, 's2');
  const order = f.calls.map(c => c[0]);
  assert(order.indexOf('paste') < order.indexOf('notify')); assert(order.indexOf('notify') < order.indexOf('keys'));
  assert(order.indexOf('close') < order.indexOf('markDelivered'));
  assert.deepEqual(f.calls.find(c => c[0] === 'notify')[1], { conversationId: row.id, channel: 'telegram', sessionGroup: row.session_group, runId: 'r1', runtime: 'codex', pastedAt: 100000 });
  for (const [kind, arg] of f.calls) if (['paste', 'keys', 'capture'].includes(kind)) { assert.equal(arg.target, f.target); assert.equal(arg.connection, f.connection); }
  assert.equal(f.calls.filter(c => c[0] === 'resolve').length, 1);
});

test('real-time delivery spills only above the target runtime paste threshold', async t => {
  const f = setup(t);
  const runtime = await getRuntime('claude');
  f.target.runtime = runtime.id;
  f.deps.findRuntime = async id => {
    assert.equal(id, runtime.id);
    return { ...runtime, input: { ...runtime.input, pasteCharThreshold: 5 } };
  };
  f.deps.formatConversation = formatConversation;
  const delivery = f.create();
  t.after(() => delivery.stop());

  const atLimit = { ...f.message(), content: 'abcde', endpoint_id: null };
  const aboveLimit = { ...f.message(), content: 'abcdef', endpoint_id: null };
  const atLimitDir = path.join(ATTACHMENTS_DIR, 'conv-' + atLimit.id);
  const aboveLimitDir = path.join(ATTACHMENTS_DIR, 'conv-' + aboveLimit.id);
  t.after(() => Promise.all([atLimitDir, aboveLimitDir].map(dir => fs.rm(dir, { recursive: true, force: true }))));

  assert.equal((await delivery.deliverConversation(atLimit)).delivered, true);
  assert.equal((await delivery.deliverConversation(aboveLimit)).delivered, true);
  const [first, second] = f.calls.filter(([kind]) => kind === 'paste').map(([, args]) => args.text);
  assert.equal(first, 'abcde');
  await assert.rejects(fs.stat(atLimitDir), { code: 'ENOENT' });
  assert.ok(second.includes('[C4] ⚠️ TRUNCATED'));
  assert.equal(await fs.readFile(path.join(aboveLimitDir, 'message.txt'), 'utf8'), 'abcdef');
});

test('single targets Origin and withholds delivery on unknown runtime, missing READY or invalid status', async t => {
  for (const kind of ['unknown', 'ready', 'invalid']) await t.test(kind, async t => {
    const f = setup(t), row = f.message(); f.deps.getSessionMode = () => 'single';
    if (kind === 'unknown') f.target.runtime = 'unknown';
    if (kind === 'ready') f.target.ready = false;
    if (kind === 'invalid') f.deps.readSessionState = async () => ({ status: { valid: false } });
    await f.create().deliverConversation(row);
    assert.equal(f.row(row.id).status, 'pending'); assert.equal(f.row(row.id).retry_count, 0);
    assert.equal(f.calls.find(c => c[0] === 'resolve')[1], 'origin'); assert(!f.calls.some(c => c[0] === 'paste'));
  });
});

test('non-bypass runtime/session health and require_idle gates requeue without retries', async t => {
  for (const kind of ['runtime', 'session', 'idle', 'offline']) await t.test(kind, async t => {
    const f = setup(t), row = f.message();
    if (kind === 'runtime') f.deps.readRuntimeHealth = () => new Proxy({ publicHealth: 'unavailable' }, { get: (obj, key) => { assert(['health', 'publicHealth', 'missing', 'unreadable'].includes(key)); return obj[key]; } });
    if (kind === 'session') f.state.health = 'recovering';
    if (kind === 'idle') { row.require_idle = 1; f.state.idle_seconds = 2; }
    if (kind === 'offline') f.state.state = 'offline';
    await f.create().deliverConversation(row);
    assert.equal(f.row(row.id).status, 'pending'); assert.equal(f.row(row.id).retry_count, 0); assert(!f.calls.some(c => c[0] === 'paste'));
  });
});

test('agy dismisses the survey before pasting an eligible message', async t => {
  const fixtureUrl = name => new URL(`../../../../cli/lib/runtime/__tests__/fixtures/agy-feedback-survey/${name}.txt`, import.meta.url);
  const [survey, restored] = await Promise.all(['survey', 'after-escape'].map(name => fs.readFile(fixtureUrl(name), 'utf8')));
  for (const scenario of ['resumes', 'busy', 'session unhealthy', 'runtime unhealthy', 'idle too short',
    'draft', 'no survey', 'usage only', 'still blocked', 'survey reappears during verify',
    'conversation resumes', 'conversation busy', 'bypass session unhealthy', 'bypass runtime unhealthy']) {
    await t.test(scenario, async t => {
      const f = setup(t, { verifyWaitMs: 37, verifyAttempts: 2 });
      f.target.runtime = 'agy';
      const conversation = scenario.startsWith('conversation ');
      const bypass = scenario.startsWith('bypass ');
      const row = conversation ? f.message() : bypass ? f.control('plain', { bypass_state: 1 })
        : f.control('Continue', { require_idle: 1, target_binding: {
        expectedRunId: f.target.runId,
        expectedSessionId: f.target.runtimeSessionId,
        tmuxTarget: { serverGeneration: f.target.serverGeneration, sessionId: f.target.sessionId, paneId: f.target.paneId },
      } });
      let screen = survey;
      let [x, y] = [15, 39];
      const showPrompt = value => { screen = value; [x, y] = [2, 37]; };
      if (scenario.endsWith('busy')) f.state.state = 'busy';
      if (scenario.endsWith('session unhealthy')) f.state.health = 'recovering';
      if (scenario.endsWith('runtime unhealthy')) f.deps.readRuntimeHealth = () => ({ health: 'unavailable' });
      if (scenario === 'idle too short') f.state.idle_seconds = 2;
      if (scenario === 'draft') showPrompt(restored.replace(/^>$/m, '> draft'));
      if (scenario === 'no survey') screen = 'A different prompt';
      if (scenario === 'usage only') screen = 'Settings: Status Config Usage\nEsc to cancel';
      f.connection.command = async args => String(args.at(-1) === '#{cursor_x}' ? x : y);
      f.adapter.captureScreen = async () => screen;
      const sendKeys = f.adapter.sendKeys;
      let repaintPending = false;
      f.adapter.sendKeys = async args => {
        await sendKeys(args);
        if (args.keys[0] === 'Escape' && scenario !== 'still blocked') repaintPending = true;
        if (args.keys[0] === 'Enter' && scenario === 'survey reappears during verify') {
          screen = survey;
          [x, y] = [15, 39];
        }
      };
      const sleep = f.deps.sleep;
      f.deps.sleep = async ms => {
        await sleep(ms);
        if (repaintPending && ms === 37) {
          repaintPending = false;
          showPrompt(restored);
        }
      };
      const delivery = f.create();
      const result = conversation ? await delivery.deliverConversation(row) : await delivery.deliverControl(row);
      const status = conversation ? f.row(row.id).status : row.status;
      const writes = f.calls.filter(([kind]) => kind === 'keys' || kind === 'paste')
        .map(([kind, args]) => kind === 'keys' ? args.keys[0] : args.text);
      if (scenario.endsWith('resumes') || scenario === 'survey reappears during verify') {
        assert.deepEqual(writes, ['Escape', conversation ? 'safe:hi' : 'Continue', 'Enter']);
        if (scenario.endsWith('resumes')) {
          assert.equal(result.delivered, true);
          assert.equal(status, conversation ? 'delivered' : 'done');
        }
      } else {
        assert.deepEqual(writes, scenario === 'still blocked' ? ['Escape'] : []);
        assert.equal(result.blocked, true);
        assert.equal(status, 'pending');
      }
    });
  }
});

test('paste failure uses atomic failDelivery: second failure is terminal and false has no backoff', async t => {
  const f = setup(t), row = f.message(); f.adapter.sendText = async () => { throw error('PASTE_FAILED'); };
  const alerts = [];
  f.deps.sendFailureAlert = (row, reason) => alerts.push([row.id, reason]);
  const d = f.create(); await d.deliverConversation(row);
  assert.equal(f.row(row.id).retry_count, 1); assert.equal(f.row(row.id).status, 'pending'); assert(f.sleeps.includes(500));
  f.store.claimConversation(row.id); f.sleeps.length = 0; await d.deliverConversation(row);
  assert.equal(f.row(row.id).retry_count, 2); assert.equal(f.row(row.id).status, 'failed'); assert.deepEqual(f.sleeps, []);
  assert.deepEqual(alerts, [[row.id, 'delivery_failed']]);
  await d.deliverConversation(row); assert.equal(f.row(row.id).retry_count, 2); assert.deepEqual(f.sleeps, []);
});

for (const mode of ['single', 'multi']) {
  test(`a connection failure before paste backs off the ${mode} delivery lane without a terminal notice`, async t => {
    const router = routerFixture(t, { mode });
    const group = mode === 'single' ? 'origin' : 'a';
    router.put('origin');
    if (mode === 'multi') router.put(group);
    const f = setup(t, {}, { db: router.sqlite, store: router.store });
    const row = router.add(mode === 'single' ? 'system' : group);
    const open = f.deps.openTmuxConnection;
    let attempts = 0;
    let fail = true;
    f.deps.getSessionMode = () => mode;
    f.deps.now = router.now;
    f.deps.openTmuxConnection = async (...args) => {
      attempts++;
      if (fail) throw error('CONNECTION_FAILED');
      return open(...args);
    };
    const alerts = [];
    f.deps.sendFailureAlert = (...args) => alerts.push(args);
    const delivery = f.create();
    t.after(() => delivery.stop());
    router.deps.deliverConversation = delivery.deliverConversation;
    await router.create().initialize();
    await router.rounds(3);
    assert.equal(attempts, 1);
    assert.equal(router.row(row.id).status, 'pending');
    assert.equal(router.row(row.id).retry_count, 0);
    assert.equal(router.sqlite.prepare("SELECT count(*) AS count FROM conversations WHERE delivery_action='failure_receipt'").get().count, 0);
    assert.deepEqual(alerts, []);
    assert.deepEqual(f.sleeps, []);
    assert.ok(!f.calls.some(([kind]) => kind === 'paste'));
    router.advance(59000);
    await router.rounds(3);
    assert.equal(attempts, 1);
    router.advance(1000);
    await router.rounds(3);
    assert.equal(attempts, 2);
    assert.ok(router.calls.some(([kind, event, fields]) => kind === 'alert' && event === 'delivery_backoff' &&
      fields.noticeCode === 'could_not_receive' && fields.sessionGroup === group && fields.reason.code === 'CONNECTION_FAILED'));
    fail = false;
    router.advance(300000);
    await router.rounds(3);
    assert.equal(router.row(row.id).status, 'delivered');
  });
}

test('the delivery lane keeps backing off when the running credential differs from the configured one', async t => {
  const f = routerFixture(t);
  const group = 'a';
  f.put('origin');
  f.put(group, { runtime: 'codex', launchConfig: { runtime: 'codex', mode: 'default', credential: 'x' } });
  f.sqlite.prepare('INSERT INTO group_runtime_overrides VALUES (?, ?)').run(group, 'codex');
  f.sqlite.prepare('INSERT INTO group_credential_overrides VALUES (?, ?, ?)').run(group, 'codex', 'y');
  f.deps.readCredentialMeta = () => ({ rev: 1 });
  const healthReads = [];
  f.deps.readRuntimeHealth = (runtime, credential) => {
    healthReads.push([runtime, credential]);
    return { health: 'ok' };
  };
  const row = f.add(group);
  const runningCredentials = [];
  f.deps.deliverConversation = async (message, live) => {
    runningCredentials.push(live.launchConfig.credential);
    assert.equal(f.db.requeueConversation(message.id), true);
    return { retryBeforePaste: { runtime: live.runtime, credential: live.launchConfig.credential, code: 'CONNECTION_FAILED' } };
  };
  await f.create().initialize();
  await f.rounds(3);
  assert.deepEqual(runningCredentials, ['x']);
  for (const [index, delay] of [60000, 300000, 1500000].entries()) {
    f.advance(delay - 1);
    await f.rounds(3);
    assert.equal(runningCredentials.length, index + 1);
    assert.equal(f.row(row.id).status, 'pending');
    f.advance(1);
    await f.rounds(3);
    assert.equal(runningCredentials.length, index + 2);
  }
  assert.deepEqual(runningCredentials, ['x', 'x', 'x', 'x']);
  assert.deepEqual([...new Set(healthReads.map(read => read.join('/')))], ['codex/y']);
});

test('invalid credentials back off until the configured target changes', async t => {
  const router = routerFixture(t);
  const group = 'a';
  router.put('origin');
  const launchConfig = { runtime: 'codex', mode: 'default', credential: null };
  router.put(group, { runtime: 'codex', launchConfig });
  const f = setup(t, {}, { db: router.sqlite, store: router.store });
  f.target.launchConfig = launchConfig;
  const row = router.add(group);
  const delivery = f.create();
  t.after(() => delivery.stop());
  router.deps.deliverConversation = delivery.deliverConversation;
  router.sqlite.prepare('INSERT INTO group_runtime_overrides VALUES (?, ?)').run(group, 'codex');
  router.sqlite.prepare('INSERT INTO group_credential_overrides VALUES (?, ?, ?)').run(group, 'codex', 'x');
  router.deps.readCredentialMeta = () => ({ rev: 1 });
  const healthReads = [];
  router.deps.readRuntimeHealth = (runtime, credential) => {
    healthReads.push([runtime, credential]);
    return { health: 'ok' };
  };
  await router.create().initialize();

  const attempts = () => f.calls.filter(([kind]) => kind === 'resolve').length;
  await router.rounds(2);
  assert.equal(attempts(), 1);
  assert.equal(router.row(row.id).status, 'pending');

  // A lane's next poll must respect mayAttempt even though the row is pending.
  router.advance(59000);
  await router.rounds(2);
  assert.equal(attempts(), 1, 'the lane must back off before trying the pending row again');

  assert.deepEqual([...new Set(healthReads.map(read => read.join('/')))], ['codex/x']);
  healthReads.length = 0;
  router.sqlite.prepare('UPDATE group_credential_overrides SET credential_id=? WHERE session_group=?').run('y', group);
  await router.rounds(2);
  assert.equal(attempts(), 2, 'the new target must allow a retry before 60 seconds');
  assert.deepEqual([...new Set(healthReads.map(read => read.join('/')))], ['codex/y']);
  assert.equal(router.row(row.id).status, 'pending');
  assert.ok(!f.calls.some(([kind]) => kind === 'paste'));
  const alerts = router.calls.filter(([kind, event]) => kind === 'alert' && event === 'delivery_backoff');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0][2].reason.code, 'CREDENTIAL_INVALID');
  await router.rounds(2);
  assert.equal(attempts(), 2, 'the invalid running credential must wait again after the immediate retry fails');
});

test('lost markDelivered stays final without a second paste', async t => {
  const f = setup(t), row = f.message(); f.adapter.sendText = async args => { f.calls.push(['paste', args]); f.db.markDelivered(row.id, { sessionId: 'other' }); };
  await f.create().deliverConversation(row); assert.equal(f.row(row.id).session_id, 'other'); assert.equal(f.calls.filter(c => c[0] === 'paste').length, 1);
  assert(f.calls.some(c => c[0] === 'diagnostic' && c[1] === 'mark_delivered_stale'));
});

test('stale identities and initial tmux unavailability requeue without a pre-paste delay', async t => {
  const f = setup(t);
  const open = f.deps.openTmuxConnection;
  const resolve = f.deps.resolveSessionTarget;
  let fault;
  f.deps.openTmuxConnection = async (...args) => {
    if (fault === 'TMUX_UNAVAILABLE') throw error(fault);
    return open(...args);
  };
  f.deps.resolveSessionTarget = async (...args) => {
    if (fault) throw error(fault);
    return resolve(...args);
  };
  const delivery = f.create();
  for (const code of ['TARGET_GONE', 'GENERATION_CHANGED', 'RUNID_MISMATCH', 'TMUX_UNAVAILABLE']) {
    const row = f.message();
    fault = code;
    const result = await delivery.deliverConversation(row);
    assert.equal(result.retryBeforePaste, undefined, code);
    assert.equal(f.row(row.id).status, 'pending', code);
    assert.equal(f.row(row.id).retry_count, 0, code);
    fault = undefined;
    assert.equal(f.store.claimConversation(row.id), true);
    assert.equal((await delivery.deliverConversation(row)).delivered, true, code);
  }
});

test('normal active heartbeat autoacks, recovery and post_restart reach runtime', async t => {
  for (const phase of ['normal', 'recovery', 'post_restart']) await t.test(phase, async t => {
    const f = setup(t); f.state.active_tools = 1; const row = f.control(`Heartbeat check [phase=${phase}] ---- ack via: safe`, { bypass_state: 1 });
    await f.create().deliverControl(row);
    assert.equal(row.status, phase === 'normal' ? 'done' : 'running'); assert.equal(f.calls.some(c => c[0] === 'paste'), phase !== 'normal');
  });
});

test('exact lifecycle /exit permits target disappearance only after successful Enter on the bound run', async t => {
  for (const runtime of ['claude', 'codex']) for (const scope of ['single', 'origin', 'group']) {
    for (const variant of ['exit', 'paste', 'before_enter', 'enter', 'generation', 'run', 'other']) {
      await t.test(`${runtime} ${scope} ${variant}`, async t => {
        const f = setup(t); f.target.runtime = runtime;
        f.deps.getSessionMode = () => scope === 'single' ? 'single' : 'multi';
        const group = scope === 'group' ? 'telegram-test' : 'origin';
        const row = f.control(variant === 'other' ? '/exit now' : '/exit', { session_group: group });
        if (variant === 'paste' || variant === 'before_enter') {
          f.adapter.sendText = async () => { throw error(variant === 'paste' ? 'PASTE_FAILED' : 'TARGET_GONE'); };
        }
        if (variant === 'enter') f.adapter.sendKeys = async () => { throw error('TARGET_GONE'); };
        else f.connection.command = async () => {
          throw error(variant === 'generation' ? 'GENERATION_CHANGED' : variant === 'run' ? 'RUNID_MISMATCH' : 'TARGET_GONE');
        };
        await f.create().deliverControl(row);
        assert.equal(row.status, variant === 'exit' ? 'done' : 'pending');
        assert.equal(f.calls.find(c => c[0] === 'resolve')[1], group);
        const entered = f.calls.some(c => c[0] === 'keys' && c[1].keys.includes('Enter'));
        assert.equal(entered, !['paste', 'before_enter', 'enter'].includes(variant));
        for (const [kind, args] of f.calls) if (['paste', 'keys'].includes(kind)) {
          assert.equal(args.target, f.target); assert.equal(args.target.runId, 'r1');
          assert.equal(args.connection, f.connection);
        }
      });
    }
  }
});

test('stop before delivery requeues the claimed row without tmux I/O', async t => {
  for (const type of ['conversation', 'control']) await t.test(type, async t => {
    const f = setup(t), row = type === 'conversation' ? f.message() : f.control();
    f.deps.openTmuxConnection = async () => { f.calls.push(['open']); return f.connection; };
    const delivery = f.create();
    await delivery.stop();
    const result = await (type === 'conversation'
      ? delivery.deliverConversation(row)
      : delivery.deliverControl(row));
    assert.equal(result.delivered, false);
    assert.equal(result.blocked, true);
    assert.equal(type === 'conversation' ? f.row(row.id).status : row.status, 'pending');
    assert.equal(f.calls.some(call => ['open', 'resolve', 'paste', 'keys', 'capture', 'command'].includes(call[0])), false);
    assert.ok(f.calls.some(call => call[0] === 'diagnostic' && call[1] === 'delivery_deferred' && call[2].code === 'delivery_stopped'));
  });
});

test('only a committed terminal Enter failure notifies the supervisor with the pasted run identity', async t => {
  const f = setup(t), row = f.message(), notifications = [];
  f.adapter.sendKeys = async () => { throw error('ENTER_UNVERIFIED'); };
  f.deps.notifyDeliveryFailed = fact => {
    notifications.push({ fact, status: f.row(row.id).status, lastCall: f.calls.at(-1)[0] });
    return Promise.reject(new Error('supervisor unavailable'));
  };
  const delivery = f.create();
  await delivery.deliverConversation(row);
  assert.deepEqual(notifications, [], 'a retryable failure cannot trigger a restart');
  assert.equal(f.store.claimConversation(row.id), true);
  await delivery.deliverConversation(row);
  assert.deepEqual(notifications, [{ status: 'failed', lastCall: 'failDelivery', fact: {
    conversationId: row.id, sessionGroup: row.session_group, runId: 'r1', sessionId: 's1',
    runtime: 'codex', pastedAt: f.calls.filter(c => c[0] === 'notify').at(-1)[1].pastedAt } }]);
  await delivery.deliverConversation(row);
  assert.equal(notifications.length, 1, 'a lost conditional transition cannot repeat the notification');
  assert.equal(f.row(row.id).retry_count, 2);
});

test('a legacy stop notice pastes as text while the original run is busy', async t => {
  const { STOP_NOTICE_PRIORITY } = await import('../c4-store-control.js');
  const f = setup(t);
  const row = f.control('[KEYSTROKE]Escape', { priority: STOP_NOTICE_PRIORITY, require_idle: 1 });
  const delivery = f.create({ verifyWaitMs: 200 });
  f.state.state = 'busy';
  assert.equal((await delivery.deliverControl(row)).delivered, true);
  assert.deepEqual(f.calls.filter(([kind]) => kind === 'paste').map(([, { text }]) => text), ['[KEYSTROKE]Escape']);
  assert.equal(f.sleeps[0], 1000);
  assert.ok(f.sleeps.slice(1).every(ms => ms === 200), 'only Enter verification follows the notice delay');
  assert.equal(f.calls.some(([kind, args]) => kind === 'keys' && args.keys.includes('Escape')), false);
  assert.equal(row.status, 'done');
});

for (const notice of ['!stop the task', '#stop the task']) {
  test(`a stop notice beginning with ${notice[0]} is prefixed before paste`, async t => {
    const { STOP_NOTICE_PRIORITY } = await import('../c4-store-control.js');
    const f = setup(t);
    const row = f.control(notice, { priority: STOP_NOTICE_PRIORITY, require_idle: 1 });
    assert.equal((await f.create().deliverControl(row)).delivered, true);
    assert.deepEqual(f.calls.filter(([kind]) => kind === 'paste').map(([, { text }]) => text),
      [`[System note] ${notice}`]);
  });
}

test('an already bracket-prefixed 500-character notice is pasted unchanged', async t => {
  const { STOP_NOTICE_PRIORITY } = await import('../c4-store-control.js');
  const f = setup(t);
  const notice = '[系统提示] ' + '文'.repeat(493);
  assert.equal([...notice].length, 500);
  const row = f.control(notice, { priority: STOP_NOTICE_PRIORITY, require_idle: 1 });
  assert.equal((await f.create().deliverControl(row)).delivered, true);
  assert.deepEqual(f.calls.filter(([kind]) => kind === 'paste').map(([, { text }]) => text), [notice]);
});

for (const changed of ['runId', 'runtimeSessionId']) {
  test(`a stop notice expires when the bound ${changed} changes before delivery`, async t => {
    const { STOP_NOTICE_PRIORITY } = await import('../c4-store-control.js');
    const f = setup(t);
    const targetBinding = { expectedRunId: f.target.runId, expectedSessionId: f.target.runtimeSessionId,
      tmuxTarget: { serverGeneration: f.target.serverGeneration, sessionId: f.target.sessionId, paneId: f.target.paneId } };
    const row = f.control('Stop notice', { priority: STOP_NOTICE_PRIORITY, require_idle: 1, target_binding: JSON.stringify(targetBinding) });
    f.target[changed] = 'replacement';
    assert.equal((await f.create().deliverControl(row)).delivered, false);
    assert.equal(row.status, 'timeout');
    assert.equal(f.calls.some(([kind]) => kind === 'paste' || kind === 'keys'), false);
  });
}

test('a stop notice preserves Escape deduplication until fresh user input is pasted', async t => {
  let clock = 10000;
  const storage = fixture(t, { now: () => clock });
  const f = setup(t, {}, storage);
  f.deps.now = () => clock;
  f.deps.sleep = async ms => { clock += ms; };
  const { session_group: group } = f.message();
  const { serverGeneration, sessionId, paneId, runId, runtimeSessionId } = f.target;
  const targetBinding = { expectedRunId: runId, expectedSessionId: runtimeSessionId,
    tmuxTarget: { serverGeneration, sessionId, paneId } };
  const stop = () => f.store.queueBoundInterrupt(group, { targetBinding, deduplicate: true });
  const escape = f.store.queueBoundInterrupt(group, { targetBinding, deduplicate: true, notice: 'Stop work' });
  storage.db.prepare("UPDATE control_queue SET status='done' WHERE id=?").run(escape.id);
  const delivery = f.create();
  const notice = f.store.getNextPending({ sessionGroups: [group] });
  assert.ok(f.store.claimConversation(notice.id));
  assert.equal((await delivery.deliverConversation(notice)).delivered, true);
  assert.ok(clock - 10000 < 5000);
  assert.equal(stop().id, escape.id);
  assert.equal((await delivery.deliverConversation(f.message())).delivered, true);
  assert.notEqual(stop().id, escape.id);
});
