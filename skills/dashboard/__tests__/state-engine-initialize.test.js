import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { StateEngine } from '../src/lib/state-engine.js';
import { Store } from '../src/lib/store.js';

const origin = { runtime: 'claude', sessionId: 'current-session', runId: 'current-run' };
const timestamp = '2026-06-10T12:00:00.000Z';

function fixture(t, identity = origin) {
  const zylosDir = process.env.ZYLOS_DIR;
  const store = new Store(path.join(zylosDir, t.name.replaceAll(/\W+/g, '-') + '.db'));
  t.after(() => store.close());
  const engine = new StateEngine(store, [], { zylosDir }, {
    now: () => Date.parse(timestamp),
    readOriginIdentity: () => identity,
  });
  return { store, engine, replay: t.mock.method(store, 'eventsSince') };
}

function prompt(id, overrides) {
  return {
    id,
    ingest_id: id,
    timestamp,
    runtime: origin.runtime,
    session_id: origin.sessionId,
    session_group: 'origin',
    run_id: origin.runId,
    event_type: 'user_prompt_submit',
    category: 'session',
    summary: id,
    ...overrides,
  };
}

function saveSnapshot(store, sessionId, cursor) {
  store.saveSnapshot({
    runtime: origin.runtime,
    session_id: sessionId,
    last_progress_cursor: cursor,
    running_tool: { tools: {}, mainSessionId: sessionId },
    last_message: JSON.stringify({ text: 'restored message' }),
  });
}

for (const [label, identity] of [['identity is unknown', null], ['current session has no snapshot', origin]]) {
  test(`initialize skips historical reads when ${label}`, async (t) => {
    const { store, engine, replay } = fixture(t, identity);
    const other = { session_id: 'other-session', run_id: 'other-run' };
    store.insertEvent(prompt('first event', other));
    store.insertEvent(prompt('latest event', other));
    saveSnapshot(store, other.session_id, 1);

    await engine.initialize();

    assert.equal(replay.mock.callCount(), 0, 'snapshot misses must skip reading historical events');
    assert.equal(engine._state.lastSnapshotCursor, 2);
  });
}

for (const column of ['running_tool', 'last_message']) {
  test(`initialize logs a corrupt snapshot ${column} and skips historical reads`, async (t) => {
    const { store, engine, replay } = fixture(t);
    store.insertEvent(prompt('event before snapshot'));
    saveSnapshot(store, origin.sessionId, 1);
    store.insertEvent(prompt('event after snapshot'));
    store.db.prepare(`UPDATE state_snapshots SET ${column} = ?`).run('{invalid JSON');
    const stderr = t.mock.method(process.stderr, 'write', () => true);

    await engine.initialize();

    assert.ok(stderr.mock.calls.some(({ arguments: [message] }) => message.startsWith('[state-engine] Snapshot restore error:')));
    assert.equal(replay.mock.callCount(), 0, 'snapshot errors must skip reading historical events');
    assert.equal(engine._state.lastSnapshotCursor, 2);
    assert.equal(engine._state.mainSessionId, null);
  });
}

test('initialize restores a matched snapshot and replays only events after its cursor', async (t) => {
  const { store, engine, replay } = fixture(t);
  store.insertEvent(prompt('event at snapshot cursor'));
  saveSnapshot(store, origin.sessionId, 1);
  store.insertEvent(prompt('event after snapshot', {
    event_type: 'pre_tool_use',
    category: 'tool',
    metadata: { tool_use_id: 'after-snapshot', tool_name: 'test tool' },
  }));
  const onEvent = t.mock.method(engine, 'onEvent');

  await engine.initialize();

  assert.deepEqual(replay.mock.calls.map(call => call.arguments), [[1]]);
  assert.deepEqual(onEvent.mock.calls.map(call => call.arguments[0].id), ['event after snapshot']);
  assert.equal(engine.getCurrentSessionId(), origin.sessionId);
  assert.deepEqual(engine._state.lastAssistantMessage, { text: 'restored message' });
  assert.deepEqual(engine.getRunningTools().map(tool => tool.tool_use_id), ['after-snapshot']);
});

test('initialize without a snapshot accepts new Origin events and filters other sessions', async (t) => {
  const { store, engine } = fixture(t);
  store.insertEvent(prompt('old sibling event', { session_id: 'other-session', run_id: 'other-run' }));
  await engine.initialize();

  const live = prompt('live Origin prompt');
  store.insertEvent(live);
  engine.onEvent(live);
  assert.equal(engine.getState().last_prompt?.summary, live.summary);

  const foreign = prompt('foreign prompt', { session_id: 'other-session', run_id: 'other-run' });
  store.insertEvent(foreign);
  engine.onEvent(foreign);
  assert.equal(engine.getState().last_prompt?.summary, live.summary);
});
