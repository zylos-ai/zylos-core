import { createSessionReader } from '../../../../cli/lib/session-state-reader-async.js';
import { healthTarget } from '../../../../cli/lib/runtime-credential.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { fixture } from './c4-v2-test-helpers.js';
import { receive } from '../c4-receive.js';
import { validRouteResponse, queryRoute, fallbackFileRoute } from '../c4-entry-route.js';
import { reserveStatusNotice } from '../status-notice.js';

const input = ['--channel', 'chat', '--endpoint', 'room|msg:1', '--content', 'hello'];
const pending = { decision: 'pending', recovered: true, runtime: 'codex', health: 'rate_limited', reason: 'quota', transitionHold: false };
const unavailable = { ...pending, health: 'unavailable', reason: 'down' };
const auth = { ...pending, health: 'auth_failed', reason: 'authentication_failed' };
function setup(t, storeDependencies = {}) {
  const f = fixture(t, storeDependencies, true);
  fs.mkdirSync(path.join(process.env.ZYLOS_DIR, '.claude', 'skills', 'chat'), { recursive: true });
  const events = [], order = [];
  const dependencies = { db: f.store,
    queryRoute: async () => pending,
    appendEntryEvent: async event => { assert.ok(f.db.prepare('SELECT id FROM conversations WHERE id=?').get(event.conversation_id)); order.push(event.event); events.push(event); return true; },
    reserveStatusNotice: (_channel, _endpoint, route) => { assert.ok(f.db.prepare('SELECT id FROM conversations WHERE session_group=?').get(route.sessionGroup)); order.push('reserve'); return { suppressed: false }; },
    sendStatusNotice: () => { order.push('send'); return { outcome: 'sent' }; }, diagnostic: () => {} };
  return { ...f, events, order, dependencies };
}

test('dashboard origin is stored in origin in both session modes and refuses a caller-chosen group', async t => {
  for (const mode of ['single', 'multi']) {
    const f = setup(t, { readConfig: () => ({ state: 'ok', config: { runtime: 'claude', session_mode: mode } }) });
    fs.mkdirSync(path.join(process.env.ZYLOS_DIR, '.claude', 'skills', 'dashboard'), { recursive: true });
    const rejections = [];
    let routed = 0;
    f.dependencies.queryRoute = async () => { routed++; return pending; };
    f.dependencies.appendEntryEvent = async event => { if (event.event === 'group_rejected') rejections.push(event); return true; };
    const stored = await receive(['--channel', 'dashboard', '--endpoint', 'origin', '--content', `from ${mode}`], f.dependencies);
    assert.equal(f.db.prepare('SELECT session_group FROM conversations WHERE id=?').get(stored.id).session_group, 'origin', mode);
    await assert.rejects(receive(['--channel', 'dashboard', '--endpoint', 'origin', '--content', 'grouped', '--session-group', 'origin'], f.dependencies),
      { code: 'INVALID_ARGS', message: /fixed address dashboard origin/ });
    await assert.rejects(receive(['--channel', 'dashboard', '--endpoint', 'origin', '--content', 'grouped', '--session-group', 'Team'], f.dependencies),
      { code: 'INVALID_ARGS' });
    assert.equal(routed, 1, `${mode}: a refused message is not routed`);
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM conversations WHERE content='grouped'").get().n, 0, `${mode}: nothing stored`);
    assert.deepEqual(rejections.map(event => [event.channel, event.endpoint, event.reason_code, event.conversation_id]),
      [['dashboard', 'origin', 'INVALID_ARGS', null], ['dashboard', 'origin', 'INVALID_ARGS', null]]);
    // The address `origin` means nothing special on another channel.
    const other = await receive(['--channel', 'chat', '--endpoint', 'origin', '--content', 'elsewhere', '--session-group', 'Team'], f.dependencies);
    assert.equal(other.sessionGroup, 'chat:Team', mode);
  }
});

test('receive queues absent decisions and suppresses notices without a reply address', async t => {
  const f = setup(t);
  for (const route of [pending, { ...unavailable, transitionHold: true }, { ...unavailable, decision: undefined }]) {
    f.dependencies.queryRoute = async () => route;
    const result = await receive(['--channel', 'chat', '--content', 'hello', '--session-group', 'Team'], f.dependencies);
    const row = f.db.prepare('SELECT * FROM conversations WHERE id=?').get(result.id);
    assert.equal(row.status, 'pending');
    assert.equal(row.delivery_action, null);
    assert.equal(result.sessionGroup, 'chat:Team');
  }
  f.dependencies.queryRoute = async request => { assert.equal(request.coreSide, true); assert.equal(request.componentName, 'chat'); return auth; };
  const result = await receive([...input, '--session-group', 'New', '--no-reply', '--core-source', 'scheduler'], f.dependencies);
  const row = f.db.prepare('SELECT * FROM conversations WHERE id=?').get(result.id);
  assert.equal(row.status, 'pending'); assert.equal(row.endpoint_id, null); assert.equal(row.session_group, 'chat:New');
  assert.deepEqual(f.order, Array(4).fill('message_received'));
});

test('external no-reply input queues during auth failure without reserving or sending a notice', async t => {
  const f = setup(t);
  f.dependencies.queryRoute = async request => {
    assert.equal(request.coreSide, undefined);
    assert.equal(request.noReply, true);
    return auth;
  };
  const result = await receive(['--channel', 'chat', '--endpoint', 'room', '--content', 'hello', '--no-reply'], f.dependencies);
  assert.equal(result.action, 'queued');
  assert.deepEqual(f.db.prepare('SELECT status, endpoint_id FROM conversations WHERE id=?').get(result.id),
    { status: 'pending', endpoint_id: null });
  assert.deepEqual(f.order, ['message_received']);
});

test('auth failure and unavailability share one generic notice per sender and cooldown', async t => {
  const f = setup(t);
  const sent = [];
  f.dependencies.reserveStatusNotice = (channel, endpoint, route) =>
    reserveStatusNotice(channel, endpoint, route, { reserve: f.store.reserveStatusNoticeCooldown });
  f.dependencies.sendStatusNotice = (claim, message) => {
    sent.push({ endpoint: claim.endpoint, message });
    return { outcome: 'sent' };
  };
  for (const [route, endpoint] of [[auth, 'room|msg:1'], [unavailable, 'room|msg:2'], [unavailable, 'other|msg:3']]) {
    f.dependencies.queryRoute = async () => route;
    const { action, id } = await receive(['--channel', 'chat', '--endpoint', endpoint, '--content', 'hello'], f.dependencies);
    assert.equal(action, 'queued');
    const row = f.db.prepare('SELECT status, delivery_action, content FROM conversations WHERE id=?').get(id);
    assert.deepEqual(row, { status: 'pending', delivery_action: null, content: 'hello' });
  }
  assert.deepEqual(sent.map(item => item.endpoint), ['room|msg:1', 'other|msg:3']);
  assert.equal(sent[0].message, sent[1].message);
  assert.equal(sent[0].message, [
    '[Zylos] 消息已收到，正在排队，恢复后会自动处理，不需要重发。',
    '[Zylos] Your message was received and is queued. It will be processed automatically after recovery. You do not need to resend it.',
  ].join('\n'));
});

test('real rollback and DB_BUSY prevent notices, while postcommit uncertainty preserves the queued row', async t => {
  const f = setup(t); f.dependencies.queryRoute = async () => auth;
  f.db.exec("CREATE TRIGGER reject_inbound AFTER INSERT ON conversations BEGIN SELECT RAISE(ABORT,'injected'); END");
  await assert.rejects(receive(input, f.dependencies), { code: 'DB_WRITE_FAILED', persisted: [] });
  assert.equal(f.events.length, 0); assert.equal(f.order.length, 0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM channel_namespaces').get().n, 0);
  f.db.exec('DROP TRIGGER reject_inbound');
  const other = new Database(f.filename); t.after(() => other.close()); f.db.pragma('busy_timeout=10'); other.exec('BEGIN IMMEDIATE');
  try { await assert.rejects(receive(input, f.dependencies), { code: 'DB_BUSY', persisted: [] }); }
  finally { other.exec('ROLLBACK'); }
  assert.equal(f.events.length, 0); assert.equal(f.order.length, 0);
  f.dependencies.sendStatusNotice = () => ({ outcome: 'uncertain' });
  await assert.rejects(receive(input, f.dependencies), { code: 'UNHEALTHY_NOTIFY_UNCERTAIN', persisted: ['D1'] });
  assert.deepEqual(f.order, ['message_received', 'reserve']);
  assert.deepEqual(f.events.map(event => event.event), ['message_received']);
  const row = f.db.prepare("SELECT * FROM conversations WHERE status='pending'").get();
  assert.equal(f.events[0].conversation_id, row.id);
  assert.equal(f.events[0].session_group, row.session_group);
  assert.equal(f.events[0].reason_code, 'pending');
  assert.ok(Number.isFinite(f.events[0].received_at_ms));
  f.dependencies.db = { ...f.store, insertConversation: () => { throw new Error('unknown commit'); } };
  await assert.rejects(receive(input, f.dependencies), { code: 'INTERNAL_ERROR', persisted: null });
  assert.deepEqual(f.order, ['message_received', 'reserve']);
  assert.equal(f.events.length, 1, 'an unknown commit must not append events or reserve another notice');
});

test('v2 correlation/branches reject malformed responses and fall back exactly once', async () => {
  const request = { type: 'route', requestId: '1-1', noReply: false };
  const response = { version: 2, type: 'route', requestId: '1-1', ...pending };
  assert.equal(validRouteResponse(response, request), true);
  for (const extra of [{ version: 1 }, { requestId: 'wrong' }, { decision: 'new' }, { recovered: false }, { auth: { result: 'failed', detail: 'bad' } }, { transitionHold: 'yes' }, { runtime: '' }, { decision: undefined }, { decision: 'auth_rejected', auth: { result: 'success' } }]) {
    let fallbacks = 0;
    const result = await queryRoute(request, { ipcRoute: async () => ({ ...response, ...extra }), fallbackFileRoute: () => { fallbacks++; return pending; } });
    assert.equal(result, pending); assert.equal(fallbacks, 1);
  }
});

test('fallback queues auth failure and unknown health using only the target runtime record', async () => {
  for (const coreSide of [false, true]) {
    const request = { sessionGroup: 'chat:A', componentName: 'chat', coreSide };
    const reads = [];
    const credential = 'fixture00001';
    const { resolveHealthTarget } = createSessionReader({
      open: async () => ({ close() {} }),
      observe: async () => ({ present: false }),
      resolveConfig: () => ({ runtime: 'codex', credential }),
    });
    const deps = { diagnostic: () => {}, getModeTransition: () => null, resolveHealthTarget, readRuntimeHealth: (runtime, id) => {
      reads.push([runtime, id]);
      return { health: 'auth_failed', publicHealth: 'auth_failed', reason: 'auth_failed' };
    } };
    const authRoute = await fallbackFileRoute(request, deps);
    assert.equal(authRoute.decision, 'pending');
    assert.equal(authRoute.health, 'auth_failed');
    assert.deepEqual(reads, [['codex', credential]]);
    const unknown = await fallbackFileRoute(request, { ...deps, readRuntimeHealth: () => ({ publicHealth: 'future_state' }) });
    assert.equal(unknown.decision, 'pending');
    assert.equal(unknown.observation, 'health_record_unknown');
    for (const status of [{ missing: true }, { unreadable: true }, { health: 'ok', publicHealth: 'ok' }, { health: 'rate_limited', publicHealth: 'rate_limited' }]) {
      const result = await fallbackFileRoute(request, { ...deps, readRuntimeHealth: () => status }); assert.equal(result.decision, 'pending');
    }
    for (const health of ['unavailable', 'recovering', 'down']) {
      const result = await fallbackFileRoute(request, { ...deps,
        readRuntimeHealth: () => ({ health, publicHealth: 'unavailable', reason: 'dead' }) });
      assert.equal(result.decision, 'pending', health);
      assert.equal(result.userMessage, undefined, health);
    }
    for (const extra of [{ getModeTransition: () => ({ state: 'open' }) }, { getModeTransition: () => { throw new Error('busy'); } }, { resolveHealthTarget: async () => healthTarget('unknown') }]) {
      let healthReads = 0;
      const result = await fallbackFileRoute(request, { ...deps, ...extra, readRuntimeHealth: () => { healthReads++; return { health: 'ok', publicHealth: 'ok' }; } });
      assert.equal(result.decision, 'pending');
      assert.equal(healthReads, 0, 'transition and unknown runtime must stop before reading health');
    }
  }
});
