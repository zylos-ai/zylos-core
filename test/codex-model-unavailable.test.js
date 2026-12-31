import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getRuntime } from '../cli/lib/runtime/index.js';
import { healthTarget, sceneTarget } from '../cli/lib/runtime-credential.js';
import { appendEvent } from '../cli/lib/event-log.js';
import { SessionActivity } from '../skills/activity-monitor/scripts/session-activity.js';
import { HealthEventReader } from '../skills/activity-monitor/scripts/health-event-reader.js';
import { RuntimeHealthCoordinator } from '../skills/activity-monitor/scripts/runtime-health.js';
import { startSupervisor } from '../skills/activity-monitor/scripts/supervisor-main.js';
import { freezeFirstFailureNotice } from '../skills/comm-bridge/scripts/first-failure-notice.js';
import { fixture } from '../skills/comm-bridge/scripts/__tests__/c4-v2-test-helpers.js';

const { busy: codexBusy, health: { turnFailure } } = await getRuntime('codex');
const now = 1_000_000;
const retirement = 'unexpected status 404 Not Found: Model "fixture-model" targets Fixture Model, which retired yesterday';
const http = (status, message = retirement) => ({
  message, codex_error_info: { http_connection_failed: { http_status_code: status } },
});
const structured = { message: 'The model is unavailable.', codex_error_info: 'model_not_found' };
const metadata = (id = 's1', source = 'cli') => ({ type: 'session_meta', payload: { id, source } });
const completion = (error, time = now, turn_id = 'turn-1') => ({
  timestamp: new Date(time).toISOString(),
  type: 'event_msg',
  payload: { type: 'task_complete', turn_id, last_agent_message: null, error },
});

// Integration coverage for this file: rollout parsing, supervisor publication,
// replay across a reader restart, and C4 notice staging.
// Run for changes to supervisor publication, turn-failure parsing or first-failure
// notices. Skip for unrelated runtime UI or CLI changes.
// Run only as a separate test user with isolated HOME, ZYLOS_DIR, PM2_HOME, TMPDIR
// and test database, never against live resources. Use TZ=Asia/Singapore.
function setup(t, { runStart = now - 500, credential } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'model-failure-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { db, store } = fixture(t);
  const inbound = store.insertConversation('in', 'telegram', 'fixture-endpoint', 'test prompt');
  store.claimConversation(inbound.id);
  store.markDelivered(inbound.id, { sessionId: 's1' });
  const { session_group: sessionGroup } = db.prepare('SELECT session_group FROM conversations WHERE id=?').get(inbound.id);
  const scene = { sessionGroup, runDir: path.join(root, 'run'), runId: 'r1', sessionId: 's1',
    runtime: 'codex', credential, runtimePid: 123, processRunning: true, present: true, ready: true, createdAt: runStart };
  const identity = { runtime: 'codex', session_id: scene.sessionId, claude_pid: scene.runtimePid };
  const transcript = path.join(root, 'rollout.jsonl');
  appendEvent(path.join(scene.runDir, 'events.jsonl'), { v: 1, runtime: 'codex', ts: runStart,
    event: 'session_start', run_id: scene.runId, session_id: scene.sessionId, transcript_path: transcript });
  const setTranscript = (...rows) => fs.writeFileSync(transcript, rows.map(row =>
    JSON.stringify({ timestamp: new Date(runStart).toISOString(), ...row }) + '\n').join(''));
  function open(at = now) {
    const coordinator = new RuntimeHealthCoordinator({ zylosDir: root, now: () => at,
      freezeNotice: options => freezeFirstFailureNotice(db, options) });
    const reader = new HealthEventReader({ coordinator, zylosDir: root });
    const activity = new SessionActivity({ ...scene, startedAt: runStart });
    t.after(() => { activity.close(); reader.close(); });
    activity.read(at);
    return { coordinator, reader, activity, store: coordinator.store(sceneTarget(scene)) };
  }
  return { root, db, c4: store, inbound, scene, identity, setTranscript, open };
}

for (const [label, error, sourceId] of [['retirement 404', http(404), 1], ['structured model_not_found', structured, null]]) {
  test(`Codex supervisor stages a model notice for ${label}`, async t => {
    const f = setup(t);
    f.setTranscript(metadata(), completion(error));
    let current = [], pending;
    let firstError;
    const database = {
      prepare(sql) {
        // The target exists at freeze time. Suppress actual channel I/O at drain.
        if (sql.startsWith('SELECT status, session_group, delivery_action')) return { get: () => ({ status: 'failed' }) };
        return f.db.prepare(sql);
      },
    };
    const db = { ...f.c4, getDb: () => database };
    const readIdentity = async () => current[0] ?? { present: false };
    const scenes = {
      observe: async () => current,
      readIdentity,
      readIdentities: async groups => new Map(groups.map(group => [
        group, current.find(scene => scene.sessionGroup === group) ?? { present: false },
      ])),
      readRun: readIdentity,
      listRuns: async () => current,
    };
    const service = await startSupervisor({
      env: { ...process.env, ZYLOS_DIR: f.root }, now: () => now, db, scenes,
      readMode: () => ({ mode: 'multi', keyPresent: true }),
      readConfiguration: () => ({ mode: 'multi', runtime: 'codex', capacity: 3 }),
      resolveHealthTarget: () => healthTarget('codex'), matchScreen: () => ({}),
      legacyStatus: { tick() {}, close() {} }, machineTasks: { tick() {}, stop() {} },
      log: entry => { if (entry?.error) firstError ??= entry; }, loopOptions: { schedule: () => 1, cancel() {} },
    });
    try {
      const store = service.supervisor.health.store(sceneTarget(f.scene));
      const write = store.write.bind(store);
      store.write = (state, ...args) => {
        if (state.pending_notice?.status === 'pending') pending = state.pending_notice;
        return write(state, ...args);
      };
      current = [f.scene];
      await service.supervisor.loop.tick();
      assert.equal(firstError, undefined, JSON.stringify(firstError));
      assert.equal(pending?.notice.noticeCode, 'model_unavailable');
      assert.equal(pending.notice.sourceId, sourceId);
      assert.equal(pending.conversation_id, f.inbound.id);
      assert.equal(pending.endpoint, 'fixture-endpoint');
      assert.equal(store.read(f.scene.sessionGroup).health, 'ok');
      assert.equal(store.read(f.scene.sessionGroup).failure_retry, undefined);
      assert.doesNotMatch(fs.readFileSync(store.file, 'utf8'), /fixture-model|retired|model is unavailable/);
    } finally { await service.stop(); }
  });
}

test('only matching, in-run main-session failures with approved model evidence are parsed', () => {
  const parse = (meta, rows) => {
    const parser = codexBusy.transcript.createParser({ sessionId: 's1', startedAt: now - 50 });
    parser({ timestamp: new Date(now - 50).toISOString(), ...meta });
    return rows.map(row => parser(row).turnFailure);
  };
  assert.deepEqual(parse(metadata(), [completion(http(404)), completion(structured)]).map(failure => failure?.error),
    ['model_not_found', 'model_not_found']);
  const rejected = [completion(http(404, 'resource not found')), completion(http(429)), completion(http(500)),
    completion(undefined), completion(structured, now - 51)];
  assert.deepEqual(parse(metadata(), rejected), rejected.map(() => undefined));
  assert.deepEqual(parse(metadata('foreign-session'), [completion(structured)]), [undefined]);
  assert.deepEqual(parse(metadata('s1', { subagent: 'review' }), [completion(structured)]), [undefined]);
});

test('failed publication stays queued and a restarted reader cannot restage a settled notice', async t => {
  const f = setup(t, { credential: 'fixture00001' });
  f.setTranscript(metadata(), completion(http(404)));
  const original = f.open();
  const write = original.store.write.bind(original.store);
  original.store.write = () => { throw new Error('disk failed'); };
  await assert.rejects(original.reader.consumeTurnFailures(original.activity, f.scene, f.identity, { turnFailure }), /disk failed/);
  assert.equal(original.activity.turnFailures.length, 1);
  assert.equal(original.store.read(f.scene.sessionGroup).pending_notice, undefined);
  original.store.write = write;
  await original.reader.consumeTurnFailures(original.activity, f.scene, f.identity, { turnFailure });
  const first = original.store.read(f.scene.sessionGroup).pending_notice;
  assert.equal(first?.notice.noticeCode, 'model_unavailable');
  assert.equal(original.coordinator.store(healthTarget('codex')).read(f.scene.sessionGroup).pending_notice, undefined);
  assert.equal(original.activity.turnFailures.length, 0);
  assert.ok(original.store.updatePending(first.event_id, { status: 'sent', updated_at: now }, f.scene.sessionGroup));
  assert.equal(original.store.read(f.scene.sessionGroup).pending_notice, undefined);
  const restarted = f.open(now + 1000);
  assert.equal(restarted.activity.turnFailures.length, 1);
  await restarted.reader.consumeTurnFailures(restarted.activity, f.scene, f.identity, { turnFailure });
  assert.equal(restarted.store.read(f.scene.sessionGroup).pending_notice, undefined);
  assert.equal(restarted.store.read(f.scene.sessionGroup).last_notice_outcome.status, 'sent');
});

for (const [label, at, current] of [
  ['rollout record older than 300 seconds', now + 300_001, {}],
  ['session replaced after reading', now, { sessionId: 's2' }],
  ['run replaced after reading', now, { runId: 'r2' }],
]) {
  test(`Codex does not stage a notice for ${label}`, async t => {
    const f = setup(t);
    f.setTranscript(metadata(), completion(structured));
    const { reader, activity, store } = f.open(at);
    assert.equal(activity.turnFailures.length, 1);
    await reader.consumeTurnFailures(activity, { ...f.scene, ...current }, f.identity, { turnFailure });
    assert.equal(activity.turnFailures.length, 0);
    assert.equal(store.read(f.scene.sessionGroup).pending_notice, undefined);
    assert.equal(store.read(f.scene.sessionGroup).last_processed, undefined);
  });
}

test('transcript events require a declared source and error category', async t => {
  const f = setup(t);
  f.setTranscript(metadata());
  const { coordinator } = f.open();
  for (const [runtime, error] of [['claude', 'model_not_found'], ['agy', 'model_not_found'], ['codex', 'rate_limit']]) {
    const identity = { ...f.identity, runtime };
    const result = await coordinator.consumeHook(healthTarget(runtime), {
      ...identity, schema_version: 1, source: 'transcript', event: 'stop_failure',
      event_id: '11111111-1111-4111-8111-111111111111', received_at: now, prompt_id: 'turn-1', error,
    }, { identity, turnFailure: (await getRuntime(runtime)).health.turnFailure, sessionGroup: f.scene.sessionGroup });
    assert.equal(result.status, 'ignored');
    assert.equal(coordinator.store(healthTarget(runtime)).read(f.scene.sessionGroup).pending_notice, undefined);
  }
});
