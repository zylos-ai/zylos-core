import { getDashboardRuntime } from '../src/lib/runtime/index.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from '../../comm-bridge/scripts/sqlite-driver.js';
import { Store } from '../src/lib/store.js';
import { ChatConversations } from '../src/lib/chat/conversations.js';
import { ChatSender } from '../src/lib/chat/send.js';

import { createStore } from '../../comm-bridge/scripts/c4-v2-store.js';
import { receive } from '../../comm-bridge/scripts/c4-receive.js';
import { dataError, isDataError } from '../../comm-bridge/scripts/c4-session-group.js';
import { SKILLS_DIR } from '../../comm-bridge/scripts/c4-config.js';
import { guardDatabase } from '../../comm-bridge/scripts/sqlite-schema.js';
import * as schema from '../../comm-bridge/scripts/c4-schema.js';

const groupId = group => `g:${Buffer.from(group).toString('hex').toUpperCase()}`;

// These cases exercise real Dashboard and C4 stores plus the real in-process
// receive entry. Run for draft, receive classification, recovery or routing
// changes; unrelated UI-only changes may skip them. The official runner sets
// isolated HOME/ZYLOS_DIR/PM2_HOME/short TMPDIR before imports. Every case owns
// two databases and a separate read-only C4 handle, all closed before removal.
// queryRoute and status notification delivery are injected: no runtime starts,
// CLI spawn, network, PM2 or tmux is used, including on failure paths.
function fixture(t, options = {}) {
  assert.ok(!path.resolve(process.env.HOME).startsWith(os.userInfo().homedir + path.sep), 'official isolated HOME is required');
  assert.ok(SKILLS_DIR.startsWith(process.env.ZYLOS_DIR + path.sep));
  fs.mkdirSync(path.join(SKILLS_DIR, 'dashboard'), { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-send-'));
  const file = path.join(root, 'c4.db');
  const db = new Database(file);
  guardDatabase(db, schema);
  db.pragma('busy_timeout=10');
  const dashboard = new Store(path.join(root, 'dashboard.db'));
  const readonly = new Database(file, { readonly: true, fileMustExist: true });
  const counts = { receive: 0, routes: 0, notifications: 0 };
  const c4 = createStore(db, { validateComponent: name => name === 'dashboard',
    readSessionMode: () => ({ mode: 'multi', keyPresent: true }),
    readConfig: () => ({ state: 'ok', config: { runtime: 'claude', session_mode: 'multi' } }),
    validateModel: (_runtime, { model }) => model !== 'retired' });
  const conversations = new ChatConversations({ store: dashboard, ...options });
  let route = { decision: 'pending', runtime: 'claude' };
  let invoke;
  let queryError = false;
  let notificationMode = 'suppressed';
  const reader = { _open() { if (queryError) throw Error('private reader unavailable'); return readonly; } };
  const realReceive = (args, _deps, options) => receive(args, {
    db: { ...c4, loadModelValidation: async () => {} },
    runtimeExecutable: () => process.execPath,
    queryRoute: async request => {
      counts.routes++;
      return typeof route === 'function' ? route(request) : route;
    },
    appendEntryEvent: async () => true,
    reserveStatusNotice: () => ({ suppressed: notificationMode === 'suppressed' }),
    sendStatusNotice: () => { counts.notifications++; return { outcome: notificationMode }; },
    diagnostic() {},
  }, options);
  const core = {
    getChannelNamespace: name => c4.getChannelNamespace(name),
    ensureChannelNamespace: name => c4.ensureChannelNamespace(name),
    isDataError,
    receive: async (...args) => { counts.receive++; return (invoke || realReceive)(...args); },
  };
  const makeSender = () => new ChatSender({ conversations, c4Reader: reader, loadCore: async () => core, zylosDir: root });
  const sender = makeSender();
  t.after(() => { readonly.close(); dashboard.close(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, db, c4, dashboard, conversations, sender, core, counts, realReceive, makeSender, reader,
    setInvoke(value) { invoke = value; }, setRoute(value) { route = value; }, setQueryError(value) { queryError = value; },
    setNotification(value) { notificationMode = value; },
    count(table) { return db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n; },
    rows(localId) { return db.prepare('SELECT * FROM conversations WHERE channel=? AND endpoint_id=? ORDER BY id').all('dashboard', localId); },
  };
}

function emptyCore(f) {
  assert.equal(f.count('conversations'), 0);
  assert.equal(f.count('group_heads'), 0);
  assert.equal(f.count('channel_namespaces'), 0);
  assert.equal(f.counts.routes, 0);
  assert.equal(f.counts.notifications, 0);
}

async function activate(f, name = 'first') {
  const draft = f.conversations.create({ displayName: name });
  const receipt = await f.sender.send(draft.id, { content: `hello ${name}` });
  return { draft, receipt, id: groupId(`${receipt.namespace}:${draft.localId}`) };
}

// Boundary: real sender/receive and private C4 storage, without a runtime.
// Run for quote validation/annotation/retry changes; unrelated UI may skip.

// Real sender authorization and SQLite prepare boundary, within fixture-owned
// databases. Run for quote access-order changes; unrelated UI may skip.

test('first and later messages retain the registered endpoint and group through rename and reopen', async t => {
  const f = fixture(t), { draft, receipt, id } = await activate(f);
  assert.equal(receipt.stored, true);
  assert.equal(receipt.retryAllowed, false, 'stored receipts never permit a retry');
  assert.equal(receipt.deliveryState, 'pending');
  assert.equal(receipt.messageId, f.rows(draft.localId)[0].id);
  assert.equal(f.conversations.get(draft.localId).firstMessageId, receipt.messageId);
  assert.equal(f.count('group_heads'), 1);
  assert.equal(f.counts.receive, 1);
  const initialReplay = await f.sender.send(draft.id, { content: 'hello first' });
  assert.equal(initialReplay.messageId, receipt.messageId);
  assert.equal(initialReplay.retryAllowed, false);
  await assert.rejects(f.sender.send(draft.id, { content: 'different initial text' }), {
    code: 'chat_conversation_started', statusCode: 409, conversationId: id, preserveInput: true,
  });
  f.conversations.rename(draft.localId, 'new name');
  const second = await f.makeSender().send(id, { content: 'after TTL and refresh' });
  assert.equal(second.stored, true);
  assert.equal(second.retryAllowed, false, 'stored receipts never permit a retry');
  assert.equal(f.count('group_heads'), 1);
  for (const row of f.rows(draft.localId)) {
    assert.equal(row.endpoint_id, draft.localId);
    assert.equal(row.session_group, `${receipt.namespace}:${draft.localId}`);
  }
  const replay = await f.sender.send(draft.id, { content: 'hello first' });
  assert.equal(replay.messageId, receipt.messageId);
  assert.equal(replay.retryAllowed, false);
  await assert.rejects(f.sender.send(draft.id, { content: 'a new message in a stale draft tab' }), {
    code: 'chat_conversation_started', statusCode: 409, conversationId: id, preserveInput: true,
  });
  assert.equal(f.counts.receive, 2, 'old draft endpoint cannot become a later send');
  assert.equal(f.db.open, true, 'receive must not close its caller database');
});

test('explicit local groups keep interleaved replies separate and group-less storage ignores history', async t => {
  const f = fixture(t), a = await activate(f, 'A'), b = await activate(f, 'B');
  await f.sender.send(a.id, { content: 'A again' });
  await f.sender.send(b.id, { content: 'B again' });
  for (const rename of [false, true]) {
    if (rename) f.conversations.rename(a.draft.localId, 'A after TTL');
    const beforeB = f.rows(b.draft.localId).length;
    const out = f.c4.insertConversation('out', 'dashboard', a.draft.localId, 'reply with component local group', { groupName: a.draft.localId });
    assert.equal(out.session_group, `${a.receipt.namespace}:${a.draft.localId}`);
    const ungrouped = f.c4.insertConversation('out', 'dashboard', a.draft.localId, 'no queried local group');
    assert.equal(ungrouped.session_group, a.receipt.namespace, 'storage never infers a local group from inbound history');
    assert.equal(f.rows(b.draft.localId).length, beforeB);
  }
  assert.equal(f.count('group_heads'), 3);
});

test('invalid content and foreign or forged conversation identities make no receive call', async t => {
  const f = fixture(t), draft = f.conversations.create();
  for (const content of ['', '  \n', null, 'x'.repeat(65537)]) {
    await assert.rejects(f.sender.send(draft.id, { content }));
  }
  for (const id of ['unknown', 'd:not-registered', groupId('telegram:outside'), groupId('dashboard:forged')]) {
    await assert.rejects(f.sender.send(id, { content: 'must not send' }));
  }
  assert.equal(f.counts.receive, 0);
  emptyCore(f);
});

for (const failure of ['begin', 'rollback']) {
  test(`a real Core ${failure} write failure is definite and leaves draft input retryable`, async t => {
    const f = fixture(t), draft = f.conversations.create();
    f.c4.ensureChannelNamespace('dashboard');
    if (failure === 'begin') {
      const broken = new Proxy(f.db, { get(target, key) {
        if (key === 'exec') return sql => { if (sql === 'BEGIN IMMEDIATE') throw Object.assign(Error('fixture locked'), { code: 'SQLITE_BUSY' }); return target.exec(sql); };
        const value = target[key]; return typeof value === 'function' ? value.bind(target) : value;
      } });
      const store = createStore(broken, { validateComponent: () => true });
      f.setInvoke(args => receive(args, { db: store, queryRoute: async () => ({ decision: 'pending', runtime: 'claude' }), diagnostic() {} }));
    } else {
      f.db.exec("CREATE TRIGGER reject_fixture_inbound BEFORE INSERT ON conversations BEGIN SELECT RAISE(ABORT, 'fixture rejected insert'); END");
    }
    const receipt = await f.sender.send(draft.id, { content: 'keep this input' });
    assert.equal(receipt.stored, false);
    assert.equal(receipt.error, failure === 'begin' ? 'DB_BUSY' : 'DB_WRITE_FAILED');
    assert.equal(receipt.needsReconciliation, false);
    assert.equal(receipt.retryAllowed, true);
    assert.equal(receipt.preserveInput, true);
    assert.equal(f.conversations.get(draft.localId).pendingContent, 'keep this input');
    assert.equal(f.count('conversations'), 0);
    assert.equal(f.count('group_heads'), 0);
    assert.equal(f.db.inTransaction, false, 'failed write rolled back');
  });
}

test('an unknown later send survives restart and refresh without resending until the user explicitly retries', async t => {
  const f = fixture(t), active = await activate(f);
  f.setInvoke(() => { throw Error('fixture unknown later result'); });
  const result = await f.sender.send(active.id, { content: 'later uncertain input' });
  assert.equal(result.needsReconciliation, true);
  assert.equal(result.preserveInput, true);
  assert.equal(f.conversations.get(active.draft.localId).pendingContent, 'later uncertain input');
  const restarted = f.makeSender();
  await restarted.reconcile(active.id);
  await restarted.send(active.id, { content: 'later uncertain input' });
  await restarted.reconcile(active.id);
  assert.equal(f.counts.receive, 2);
  f.setInvoke(null);
  const retried = await restarted.send(active.id, { content: 'later uncertain input', retry: true });
  assert.equal(retried.stored, true);
  assert.equal(retried.retryAllowed, false, 'stored receipts never permit a retry');
  assert.equal(f.counts.receive, 3);
  assert.equal(f.count('group_heads'), 1);
});

test('concurrent initial submissions share one in-flight receive for the registered local ID', { timeout: 3000 }, async t => {
  const f = fixture(t), draft = f.conversations.create();
  let release, entered;
  const blocked = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  f.setInvoke(async args => { entered(); await blocked; return f.realReceive(args); });
  const pending = f.sender.send(draft.id, { content: 'one initial submission' });
  try {
    await Promise.race([started, pending.then(() => { throw Error('receive finished before the fixture barrier'); })]);
    const duplicate = await f.sender.send(draft.id, { content: 'one initial submission' });
    assert.equal(duplicate.preserveInput, true);
    assert.equal(duplicate.retryAllowed, false);
    assert.equal(duplicate.needsReconciliation, true);
    await assert.rejects(f.sender.send(draft.id, {
      content: 'one initial submission', launchConfig: { runtime: 'codex' },
    }), { code: 'launch_config_mismatch', statusCode: 409 });
    assert.equal(f.counts.receive, 1);
    assert.equal(f.count('conversations'), 0);
    assert.equal(f.count('group_heads'), 0);
  } finally { release(); await pending; }
  assert.equal(f.counts.receive, 1);
  assert.equal(f.count('conversations'), 1);
  assert.equal(f.count('group_heads'), 1);
});

// The private connection wrapper counts or rejects only the exact head read.
// Namespace ownership remains readable so a retry must be stopped by failed
// reconciliation itself, rather than an earlier unrelated connection failure.

// In single mode, delivery records a message queued before the switch under
// `origin`; its conversation still finds the receipt by endpoint.

const configuredFirst = { content: 'configured first message', launchConfig: { runtime: 'codex', model: 'fixture-model', effort: 'high' } };

test('configured first send commits before health lookup and preserves its receipt across later sends', async t => {
  const f = fixture(t), draft = f.conversations.create();
  let observed;
  f.setRoute(({ sessionGroup }) => {
    observed = [f.rows(draft.localId).length, f.c4.resolveSessionLaunchConfig({ sessionGroup, sessionMode: 'multi' })];
    throw Error('fixture post-commit route failure');
  });
  const stored = await f.sender.send(draft.id, configuredFirst);
  assert.deepEqual(observed, [1, { ...configuredFirst.launchConfig, mode: 'override' }]);
  assert.equal(stored.stored, true);
  assert.equal(stored.error, 'ROUTE_QUERY_FAILED');
  assert.equal(stored.messageId, f.rows(draft.localId)[0].id);
  assert.deepEqual(stored.launchConfig, configuredFirst.launchConfig);
  f.setRoute({ decision: 'pending', runtime: 'codex' });
  await assert.rejects(f.sender.send(stored.conversationId, configuredFirst), { code: 'launch_config_not_draft' });
  await f.sender.send(stored.conversationId, { content: 'second message' });
  const replay = await f.makeSender().send(draft.id, configuredFirst);
  assert.equal(replay.messageId, stored.messageId);
  assert.deepEqual(replay.launchConfig, configuredFirst.launchConfig);
  await assert.rejects(f.makeSender().send(draft.id, {
    ...configuredFirst, launchConfig: { runtime: 'claude' },
  }), { code: 'chat_conversation_started', statusCode: 409 });
  assert.equal(f.rows(draft.localId).length, 2);
});

test('invalid configuration rolls back and permits a different selection', async t => {
  const f = fixture(t), draft = f.conversations.create();
  const rejected = await f.sender.send(draft.id, { ...configuredFirst, launchConfig: { ...configuredFirst.launchConfig, model: 'retired' } });
  assert.equal(rejected.stored, false);
  assert.equal(rejected.preserveInput, true);
  assert.equal(rejected.error, 'launch_config_invalid');
  assert.equal(rejected.reason, 'MODEL_CONFIG_INVALID');
  assert.equal(f.counts.routes, 0);
  assert.equal(f.count('group_heads'), 0);
  assert.equal(f.count('group_runtime_overrides'), 0);
  const retried = await f.sender.send(draft.id, configuredFirst);
  assert.equal(retried.stored, true);
});

// Until Core accepts a credential in the launch configuration, the receive boundary records what it was handed and
// passes the rest to the real receive, so the first message still commits through real storage.
function credentialBoundary(f) {
  const seen = [];
  f.setInvoke((args, deps, options) => {
    seen.push(options?.launchConfig);
    const { credential, ...launchConfig } = options.launchConfig;
    return f.realReceive(args, deps, { ...options, launchConfig });
  });
  return seen;
}

for (const launchConfig of [{ runtime: 'codex', credential: 'abcdefghijkl' },
  { runtime: 'codex', model: 'fixture-model', effort: 'high', credential: 'builtin' }]) {
  test(`a draft's first message hands Core the selected credential: ${Object.keys(launchConfig).join(', ')}`, async t => {
    const f = fixture(t), draft = f.conversations.create(), seen = credentialBoundary(f);
    const stored = await f.sender.send(draft.id, { content: 'first with credential', launchConfig });
    assert.equal(stored.stored, true);
    assert.deepEqual(seen, [launchConfig]);
    assert.deepEqual(stored.launchConfig, launchConfig);
  });
}

test('a first message without a credential hands Core no credential key', async t => {
  const f = fixture(t), draft = f.conversations.create(), seen = credentialBoundary(f);
  await f.sender.send(draft.id, configuredFirst);
  assert.deepEqual(seen, [configuredFirst.launchConfig]);
  assert.equal(Object.hasOwn(seen[0], 'credential'), false);
});

test('a credential that is not a non-empty string is refused before Core is called', async t => {
  const f = fixture(t), draft = f.conversations.create();
  for (const credential of ['', '  ', 42, null, { id: 'abcdefghijkl' }]) {
    await assert.rejects(f.sender.send(draft.id, { content: 'x', launchConfig: { runtime: 'codex', credential } }),
      { code: 'launch_config_invalid', reason: 'INVALID_ARGS', preserveInput: true }, JSON.stringify(credential));
  }
  assert.equal(f.counts.receive, 0);
});

for (const reason of ['CREDENTIAL_NOT_FOUND', 'CREDENTIAL_RUNTIME_MISMATCH']) {
  test(`Core refusing the credential with ${reason} keeps the input and stores nothing`, async t => {
    const f = fixture(t), draft = f.conversations.create();
    f.setInvoke(async () => { throw dataError('launch_config_invalid', 'credential refused', { reason }); });
    const launchConfig = { runtime: 'codex', credential: 'abcdefghijkl' };
    const rejected = await f.sender.send(draft.id, { content: 'first', launchConfig });
    assert.deepEqual([rejected.stored, rejected.preserveInput, rejected.error, rejected.reason],
      [false, true, 'launch_config_invalid', reason]);
    assert.equal(f.count('conversations'), 0);
    assert.equal(f.conversations.get(draft.localId).state, 'draft');
    f.setInvoke(null);
    credentialBoundary(f);
    assert.equal((await f.sender.send(draft.id, { content: 'first', launchConfig: { runtime: 'codex', credential: 'builtin' } })).stored, true);
  });
}

test('while a first message with a credential is unresolved, a different credential is refused', async t => {
  const f = fixture(t), draft = f.conversations.create();
  let release, entered;
  const blocked = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const launchConfig = { runtime: 'codex', credential: 'abcdefghijkl' };
  f.setInvoke(async (args, deps, options) => {
    entered();
    await blocked;
    const { credential, ...rest } = options.launchConfig;
    await f.realReceive(args, deps, { ...options, launchConfig: rest });
    throw Error('fixture lost receipt');
  });
  const pending = f.sender.send(draft.id, { content: 'first', launchConfig });
  try {
    await Promise.race([started, pending.then(() => assert.fail('receive finished before barrier'))]);
    assert.equal((await f.sender.reconcile(draft.id)).stored, null);
    for (const changed of [{ ...launchConfig, credential: 'builtin' }, { runtime: 'codex' }]) {
      await assert.rejects(f.sender.send(draft.id, { content: 'first', launchConfig: changed }),
        { code: 'launch_config_mismatch', statusCode: 409 }, JSON.stringify(changed));
    }
  } finally {
    release();
  }
  assert.equal((await pending).stored, true);
  assert.equal(f.counts.receive, 1);
});

test('GET preserves a frozen first send in flight and recovers its actual inbound ID after a lost result', async t => {
  const f = fixture(t), draft = f.conversations.create();
  let release, entered;
  const blocked = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  f.setInvoke(async (...args) => {
    entered();
    await blocked;
    await f.realReceive(...args);
    throw Error('fixture lost receipt');
  });
  const pending = f.sender.send(draft.id, configuredFirst);
  try {
    await Promise.race([started, pending.then(() => assert.fail('receive finished before barrier'))]);
    assert.equal((await f.sender.reconcile(draft.id)).stored, null);
    assert.deepEqual(f.conversations.get(draft.localId).pendingLaunchConfig, configuredFirst.launchConfig);
    for (const request of [
      { content: configuredFirst.content },
      { ...configuredFirst, content: 'different' },
      { ...configuredFirst, launchConfig: { runtime: 'claude' } },
    ]) {
      await assert.rejects(f.sender.send(draft.id, request), { code: 'launch_config_mismatch', statusCode: 409 });
    }
  } finally {
    release();
  }
  const recovered = await pending;
  assert.equal(recovered.stored, true);
  assert.equal(recovered.messageId, f.rows(draft.localId)[0].id);
  assert.equal(f.conversations.get(draft.localId).pendingLaunchConfig, null);
  assert.equal(f.counts.receive, 1);
});

for (const scenario of ['absent', 'unrelated head', 'ambiguous']) {
  test(`configured first-send reconciliation distinguishes ${scenario}`, async t => {
    const f = fixture(t), draft = f.conversations.create();
    f.setInvoke(() => {
      const group = f.conversations.get(draft.localId).sessionGroup;
      if (scenario === 'unrelated head') {
        f.c4.insertConversation('out', 'dashboard', draft.localId, configuredFirst.content, { groupName: draft.localId });
      }
      if (scenario === 'ambiguous') {
        for (let i = 0; i < 2; i++) {
          f.db.prepare(`INSERT INTO conversations(direction,channel,endpoint_id,content,status,session_group)
            VALUES('in','dashboard',?,?,'pending',?)`).run(draft.localId, configuredFirst.content, group);
        }
      }
      throw Error('fixture lost first receipt');
    });
    const result = await f.sender.send(draft.id, configuredFirst);
    assert.equal(result.stored, scenario === 'ambiguous' ? null : false);
    assert.equal(result.retryAllowed, scenario !== 'ambiguous');
    assert.equal(f.conversations.get(draft.localId).state, scenario === 'ambiguous' ? 'unknown' : 'draft');
    assert.equal(f.counts.receive, 1);
  });
}

test('a reconciled plain first send permits a later canonical send with different content', async t => {
  const f = fixture(t), draft = f.conversations.create();
  f.setInvoke(async (...args) => {
    await f.realReceive(...args);
    throw Error('fixture lost first receipt');
  });
  const first = await f.sender.send(draft.id, { content: 'plain first' });
  assert.equal(first.stored, true);
  assert.equal(first.draft, false);
  f.setInvoke(null);
  const restarted = f.makeSender();
  const same = await restarted.send(first.conversationId, { content: 'plain first' });
  assert.equal(same.stored, true);
  assert.equal(same.error, 'chat_send_unknown');
  assert.equal(same.messageId, first.messageId);
  assert.equal(f.rows(draft.localId).length, 1);
  const later = await restarted.send(first.conversationId, { content: 'plain second' });
  assert.equal(later.stored, true);
  assert.deepEqual(f.rows(draft.localId).map(row => row.content), ['plain first', 'plain second']);
});

test('a reconciled plain first send that did not commit can retry with revised content', async t => {
  const f = fixture(t), draft = f.conversations.create();
  f.setInvoke(() => { throw Error('fixture failed before insert'); });
  const first = await f.sender.send(draft.id, { content: 'original plain content' });
  assert.equal(first.draft, true);
  assert.equal(first.stored, false);
  assert.equal(first.preserveInput, true);
  assert.equal(first.retryAllowed, true);
  f.setInvoke(null);
  const retry = await f.makeSender().send(draft.id, { content: 'revised plain content', retry: true });
  assert.equal(retry.stored, true);
  assert.deepEqual(f.rows(draft.localId).map(row => row.content), ['revised plain content']);
});

test('a completed uncertain configured attempt is reconciled before comparing a revised retry', async t => {
  const f = fixture(t), draft = f.conversations.create();
  f.setInvoke(() => {
    f.setQueryError(true);
    throw Error('fixture failed before insert');
  });
  assert.equal((await f.sender.send(draft.id, configuredFirst)).stored, null);
  f.setQueryError(false);
  f.setInvoke(null);
  const revised = { content: 'revised', launchConfig: { runtime: 'claude' }, retry: true };
  const receipt = await f.makeSender().send(draft.id, revised);
  assert.equal(receipt.stored, true);
  assert.deepEqual(receipt.launchConfig, revised.launchConfig);
});

test('a custom model object is encoded by its runtime adapter before the draft send', async t => {
  const f = fixture(t), draft = f.conversations.create();
  const model = { id: 'orchestrator-custom', selections: ['gemini-4-carbon-medium', 'gemini-4-neon-xhigh'] };
  const config = { runtime: 'agy', model, effort: 'not_applicable' };
  const editor = (await getDashboardRuntime(config.runtime)).modelCatalog.sessionModel;
  const encoded = editor.encode(model);
  assert.ok(encoded);
  const expected = { ...config, model: encoded };
  const receipt = await f.sender.send(draft.id, { content: 'custom model', launchConfig: config });
  assert.equal(receipt.stored, true);
  assert.deepEqual(receipt.launchConfig, expected);
  assert.deepEqual(f.c4.resolveSessionLaunchConfig({
    sessionGroup: f.rows(draft.localId)[0].session_group, sessionMode: 'multi',
  }), { ...expected, mode: 'override' });
});

test('concurrent configured first sends share one receive and reject a different selection', { timeout: 3000 }, async t => {
  const f = fixture(t), draft = f.conversations.create();
  let release, entered;
  const blocked = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  f.setInvoke(async (...args) => {
    entered();
    await blocked;
    return f.realReceive(...args);
  });
  const pending = f.sender.send(draft.id, configuredFirst);
  try {
    await Promise.race([started, pending.then(() => assert.fail('receive finished before barrier'))]);
    const duplicate = await f.sender.send(draft.id, configuredFirst);
    assert.equal(duplicate.stored, null);
    assert.equal(duplicate.retryAllowed, false);
    assert.equal(duplicate.needsReconciliation, true);
    await assert.rejects(f.sender.send(draft.id, {
      ...configuredFirst, launchConfig: { runtime: 'claude' },
    }), { code: 'launch_config_mismatch', statusCode: 409 });
    assert.equal(f.counts.receive, 1);
  } finally {
    release();
    await pending;
  }
  assert.equal(f.rows(draft.localId).length, 1);
});

for (const change of ['suppressed notice', 'delivery through Origin']) {
  test(`configured first-send recovery uses the inbound ID after ${change}`, async t => {
    const f = fixture(t), draft = f.conversations.create();
    let id;
    f.setInvoke(async (...args) => {
      const result = await f.realReceive(...args);
      id = result.id;
      if (change === 'suppressed notice') {
        f.db.prepare("UPDATE conversations SET status='failed' WHERE id=?").run(id);
        assert.equal(f.c4.markStatusNoticeSuppressed(id, {
          sessionGroup: result.sessionGroup, channel: 'dashboard', endpointId: draft.localId,
        }), true);
        assert.notEqual(f.rows(draft.localId)[0].content, configuredFirst.content);
      } else {
        assert.equal(f.c4.claimConversation(id), true);
        assert.equal(f.c4.markDelivered(id, { sessionGroup: 'origin' }), true);
        assert.equal(f.rows(draft.localId)[0].session_group, 'origin');
      }
      throw Error('fixture lost receipt after delivery update');
    });
    const recovered = await f.sender.send(draft.id, configuredFirst);
    assert.equal(recovered.stored, true);
    assert.equal(recovered.draft, false);
    assert.equal(recovered.messageId, id);
    assert.deepEqual(recovered.launchConfig, configuredFirst.launchConfig);
    assert.equal(f.rows(draft.localId).length, 1);
  });
}

test('a pre-upgrade sending outcome without a frozen attempt can retry with launch configuration', async t => {
  const f = fixture(t), draft = f.conversations.create();
  f.c4.ensureChannelNamespace('dashboard');
  f.conversations.bind(draft.localId, 'dashboard');
  f.conversations.markUnknown(draft.localId, 'old message');
  f.conversations.saveOutcome(draft.localId, {
    content: 'old message', outcome: { kind: 'sending', initial: true },
  });
  const sender = f.makeSender();
  assert.equal((await sender.reconcile(draft.id)).draft, true);
  const receipt = await sender.send(draft.id, { ...configuredFirst, retry: true });
  assert.equal(receipt.stored, true);
  assert.deepEqual(receipt.launchConfig, configuredFirst.launchConfig);
});

test('a restarted sender rejects changes while the configured first result remains unknown', async t => {
  const f = fixture(t), draft = f.conversations.create();
  f.setInvoke(() => {
    f.c4.insertConversation('in', 'dashboard', draft.localId, 'one', { groupName: draft.localId });
    f.c4.insertConversation('in', 'dashboard', draft.localId, 'two', { groupName: draft.localId });
    throw Error('fixture ambiguous first receive');
  });
  assert.equal((await f.sender.send(draft.id, configuredFirst)).stored, null);
  const restarted = f.makeSender();
  for (const input of [
    { ...configuredFirst, content: 'different' },
    { ...configuredFirst, launchConfig: { runtime: 'claude' } },
  ]) {
    await assert.rejects(restarted.send(draft.id, { ...input, retry: true }), {
      statusCode: 409, code: 'launch_config_mismatch', launchConfig: configuredFirst.launchConfig,
    });
  }
  assert.equal(f.counts.receive, 1);
  assert.equal(f.conversations.get(draft.localId).state, 'unknown');
});

test('configured first send checks draft authorization before validating the configuration', async t => {
  const f = fixture(t), draft = f.conversations.create();
  await assert.rejects(f.sender.send(draft.id, {
    content: 'first', launchConfig: { runtime: 'codex', model: 'fixture-model' },
  }, {
    authorize: row => {
      assert.equal(row.localId, draft.localId);
      return { status: 403, error: 'chat_conversation_forbidden' };
    },
  }), { statusCode: 403, code: 'chat_conversation_forbidden' });
  assert.equal(f.counts.receive, 0);
});
