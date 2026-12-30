import assert from 'node:assert/strict';
import test from 'node:test';
import { Store } from '../src/lib/store.js';
import { createSnapshotEventReader, readSnapshotEvents } from '../src/lib/workbench/snapshot-events.js';

const at = Date.parse('2026-12-30T12:00:00Z');
const time = offset => new Date(at + offset).toISOString();
const request = { sessionGroup: 'g', runId: 'r', working: true };
const tool = 'pre_tool_use';

function fixture(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let read = createSnapshotEventReader(store);
  const full = store.db.transaction(options => readSnapshotEvents(store, options));
  const insert = store.db.prepare(`INSERT INTO runtime_events
    (id, ingest_id, event_seq, timestamp, event_type, category, session_group, run_id, metadata)
    VALUES (@id, @id, @seq, @timestamp, @type, 'activity', @group, @run, @metadata)`);
  let ordinal = 0;
  function add(id, offset, { type = tool, agent, group = 'g', run = 'r', seq, timestamp = time(offset),
    metadata = agent === undefined ? null : JSON.stringify({ agent_id: agent }) } = {}) {
    if (seq === undefined && timestamp === time(offset) && metadata !== null && agent !== undefined) {
      return store.insertEvent({ id, ingest_id: id, timestamp, event_type: type, category: 'activity',
        session_group: group, run_id: run, metadata: { agent_id: agent } }).event_seq;
    }
    const sequence = seq ?? store.db.prepare('SELECT COALESCE(MAX(event_seq), 0) + 1 FROM runtime_events').pluck().get();
    insert.run({ id, seq: sequence, timestamp, type, group, run, metadata });
    return sequence;
  }
  function round(offset = 0, requests = [request]) {
    const options = { at: at + offset, requests };
    const actual = read(options);
    const reference = full(options);
    assert.deepEqual(actual.groups, reference.groups);
    assert.equal(actual.restarts, reference.restarts);
    return { counts: actual.counts, ids: actual.groups.get(requests[0]?.sessionGroup)?.workingEvents?.map(row => row.id) };
  }
  const repeat = (count, offset, opts) => {
    for (let i = 0; i < count; i++) add('extra-' + ordinal++, offset, opts);
  };
  return { store, add, round, repeat, full, read: options => read(options),
    restart: () => { read = createSnapshotEventReader(store); } };
}

test('incremental evidence activates cold and warm future rows without new inserts', t => {
  const f = fixture(t);
  f.add('baseline', -2000);
  f.add('cold-future', 3000);
  assert.deepEqual(f.round().ids, ['baseline']);
  f.add('visible', 1000);
  f.add('tie', 1000);
  f.add('warm-future', 4000);
  const warm = f.round(1000);
  assert.deepEqual(warm.ids, ['tie', 'visible', 'baseline']);
  assert.equal(warm.counts.incrementalHits, 1);
  assert.equal(warm.counts.rows.incremental, 3);
  assert.equal(warm.counts.rows.working, 0);
  assert.deepEqual(f.round(2999).ids, warm.ids);
  const coldMatures = f.round(3000);
  assert.equal(coldMatures.counts.rows.incremental, 0);
  assert.deepEqual(coldMatures.ids, ['cold-future', ...warm.ids]);
  const warmMatures = f.round(4000);
  assert.equal(warmMatures.counts.rows.incremental, 0);
  assert.deepEqual(warmMatures.ids, ['warm-future', 'cold-future', ...warm.ids]);
  const backwards = f.round(1000);
  assert.deepEqual(backwards.counts.fullReads, { clockRollback: 1 });
  assert.deepEqual(backwards.ids, warm.ids);
  assert.deepEqual(f.round(4000).ids, warmMatures.ids);
});

test('a new stop rebuilds the lower bound and the pending rows', t => {
  const f = fixture(t);
  f.add('old-stop', -10000, { type: 'stop' });
  f.add('old-action', -6100);
  f.add('at-new-lower-bound', -6000);
  f.add('pending-action', 3000);
  assert.deepEqual(f.round().ids, ['old-stop', 'at-new-lower-bound', 'old-action']);
  f.add('new-stop', -1000, { type: 'stop' });
  const stopped = f.round(1000);
  assert.deepEqual(stopped.counts.fullReads, { stopChanged: 1 });
  assert.deepEqual(stopped.ids, ['new-stop', 'at-new-lower-bound']);
  const matured = f.round(3000);
  assert.equal(matured.counts.incrementalHits, 1);
  assert.equal(matured.counts.rows.incremental, 0);
  assert.deepEqual(matured.ids, ['new-stop', 'pending-action', 'at-new-lower-bound']);
  f.add('late-at-new-lower-bound', -6000);
  f.add('late-before-new-lower-bound', -6100);
  const late = f.round(3000);
  assert.equal(late.counts.incrementalHits, 1);
  assert.deepEqual(late.ids, ['new-stop', 'pending-action', 'late-at-new-lower-bound', 'at-new-lower-bound']);
});

test('retention invalidates reused sequences even when the new watermark grows', async t => {
  const f = fixture(t);
  f.add('kept', -1000);
  const removed = f.add('deleted', -10 * 86400_000);
  assert.deepEqual(f.round().ids, ['kept', 'deleted']);
  await f.store.deleteEventsOlderThan(7, time(0));
  assert.equal(f.add('reused', -400), removed);
  const reused = f.round();
  assert.deepEqual(reused.ids, ['reused', 'kept']);
  assert.deepEqual(reused.counts.fullReads, { deletion: 1 });
  assert.deepEqual(f.round().counts.fullReads, { cold: 1 });
  const second = f.add('deleted-again', -10 * 86400_000);
  assert.equal(f.round().counts.incrementalHits, 1);
  await f.store.deleteEventsOlderThan(7, time(0));
  assert.equal(f.add('reused-again', -300), second);
  assert.ok(f.add('above-old-watermark', -200) > second);
  const grown = f.round();
  assert.deepEqual(grown.ids, ['above-old-watermark', 'reused-again', 'reused', 'kept']);
  assert.deepEqual(grown.counts.fullReads, { deletion: 1 });
  assert.deepEqual(f.round().counts.fullReads, { cold: 1 });
  assert.equal(f.round().counts.incrementalHits, 1);
});

test('Origin aliases and run changes have separate cache entries, and unused entries are evicted', t => {
  const f = fixture(t);
  const origin = { ...request, sessionGroup: null, includeLegacyOrigin: true };
  const exact = { ...origin, includeLegacyOrigin: false };
  const otherRun = { ...origin, runId: 'other' };
  f.add('null', -1000, { group: null });
  f.add('origin', -900, { group: 'origin' });
  f.add('other-run', -700, { group: 'origin', run: 'other' });
  assert.deepEqual(f.round(0, [origin]).ids, ['origin', 'null']);
  f.add('late-null', -800, { group: null });
  f.add('late-origin', -750, { group: 'origin' });
  const warmOrigin = f.round(0, [origin]);
  assert.equal(warmOrigin.counts.incrementalHits, 1);
  assert.deepEqual(warmOrigin.ids, ['late-origin', 'late-null', 'origin', 'null']);
  const withoutAlias = f.round(0, [exact]);
  assert.deepEqual(withoutAlias.ids, ['late-null', 'null']);
  assert.deepEqual(withoutAlias.counts.fullReads, { cold: 1 });
  assert.deepEqual(f.round(0, [origin]).ids, ['late-origin', 'late-null', 'origin', 'null']);
  const switched = f.round(0, [otherRun]);
  assert.deepEqual(switched.ids, ['other-run']);
  assert.deepEqual(switched.counts.fullReads, { cold: 1 });
  f.round(0, []);
  assert.deepEqual(f.round(0, [otherRun]).counts.fullReads, { cold: 1 });
  assert.equal(f.round(0, [otherRun]).counts.incrementalHits, 1);
  f.restart();
  assert.deepEqual(f.round(0, [otherRun]).counts.fullReads, { cold: 1 });
});

test('non-fixed and NULL SQL times force full reads even outside the selected rows', t => {
  const f = fixture(t);
  f.add('seed', -1000);
  assert.deepEqual(f.round().counts.fullReads, { cold: 1 });
  f.add('null-time', 0, { timestamp: 'not a date' });
  const invalid = f.round();
  assert.deepEqual(invalid.ids, ['seed']);
  assert.deepEqual(invalid.counts.fullReads, { nonFixedTime: 1 });

  const g = fixture(t);
  // The literal now evaluates before until, but its type cannot enter evidence.
  g.add('dynamic', 0, { timestamp: 'now', type: 'unrelated' });
  g.add('visible', 0);
  const afterNow = Math.max(Date.now() + 1000 - at, 1000);
  for (const offset of [afterNow, afterNow + 1000]) {
    const result = g.round(offset);
    assert.deepEqual(result.ids, ['visible']);
    assert.deepEqual(result.counts.fullReads, { nonFixedTime: 1 });
  }
});

test('incremental child tools deduplicate before truncating at the 200th agent', t => {
  const f = fixture(t);
  for (let i = 0; i <= 200; i++) f.add('child-' + i, -1000 + i, { agent: 'agent-' + i });
  assert.equal(f.round().ids.at(-1), 'child-1');
  f.add('replacement', -997, { agent: 'agent-2' });
  const result = f.round();
  assert.equal(result.counts.incrementalHits, 1);
  assert.equal(result.ids.length, 200);
  assert.deepEqual(result.ids.slice(-3), ['replacement', 'child-3', 'child-1']);
  assert.ok(!result.ids.includes('child-2') && !result.ids.includes('child-0'));
});

test('SQLite bytewise text keys retain children whose decoded strings collide', t => {
  const f = fixture(t);
  f.add('first', -1000, { agent: '\ud800' });
  assert.deepEqual(f.round().ids, ['first']);
  f.add('second', -900, { agent: '\ud801' });
  const result = f.round();
  assert.equal(result.counts.incrementalHits, 1);
  assert.deepEqual(result.ids, ['second', 'first']);
});

test('malformed input beyond the action limit is never parsed', t => {
  const f = fixture(t);
  f.repeat(200, -100);
  f.round();
  f.add('losing-bad-json', -1000, { metadata: '{broken' });
  const warm = f.round();
  assert.equal(warm.ids.length, 200);
  assert.equal(warm.counts.incrementalHits, 1);
  assert.equal(warm.counts.rows.incremental, 1);
});

test('mixed time zones and fractional seconds use SQLite ordering and boundaries', t => {
  const f = fixture(t);
  f.add('seed', -1);
  f.round();
  f.add('equivalent-offset', 0, { timestamp: '2026-12-30T17:30:00+05:30' });
  f.add('same-julian-day', 0, { timestamp: '2026-12-30T12:00:00.0001Z' });
  const warm = f.round();
  assert.deepEqual(warm.ids, ['same-julian-day', 'equivalent-offset', 'seed']);
  assert.equal(warm.counts.incrementalHits, 1);
});

test('only selected malformed metadata fails, with no partial cache or watermark commit', t => {
  const f = fixture(t);
  const second = { ...request, sessionGroup: 'second' };
  f.add('valid', -1000, { type: 'user_prompt_submit' });
  f.round(0, [request, second]);
  f.add('unselected', -500, { type: 'unrelated', metadata: '{broken' });
  assert.equal(f.round(0, [request, second]).counts.incrementalHits, 2);
  f.add('new-first-group', -400);
  f.add('selected', 500, { group: 'second', metadata: '{broken' });
  const options = { at: at + 500, requests: [request, second] };
  assert.throws(() => f.full(options), SyntaxError);
  assert.throws(() => f.read(options), SyntaxError);
  // Avoid exposing the bad row on retry. Both rows from the failed round must
  // still be read as raw additions, including the new row for the first group.
  const resumed = f.round(0, [request, second]);
  assert.equal(resumed.counts.incrementalHits, 2);
  assert.equal(resumed.counts.rows.incremental, 2);
  assert.ok(resumed.ids.includes('new-first-group'));
  assert.equal(f.round(0, [request, second]).counts.rows.incremental, 0);
});

test('duplicate sequences in another group disable caching for every group until deletion', async t => {
  const f = fixture(t);
  const seq = f.add('winner', -1000, { agent: 'child' });
  f.add('other-group', -10 * 86400_000, { group: 'other', seq });
  for (let i = 0; i < 2; i++) {
    const result = f.round();
    assert.deepEqual(result.ids, ['winner', 'other-group']);
    assert.deepEqual(result.counts.fullReads, { duplicateSequence: 1 });
  }
  await f.store.deleteEventsOlderThan(7, time(0));
  const deleted = f.round();
  assert.deepEqual(deleted.ids, ['winner']);
  assert.deepEqual(deleted.counts.fullReads, { deletion: 1 });
  assert.deepEqual(f.round().counts.fullReads, { cold: 1 });
  assert.equal(f.round().counts.incrementalHits, 1);
});

test('numeric keys and unsafe sequences retain SQLite winners through full reads', t => {
  const f = fixture(t);
  f.add('text', -1000, { agent: '1' });
  f.round();
  f.add('zero', -900, { agent: 0 });
  f.add('integer', -800, { agent: 1 });
  f.add('new-integer', -700, { metadata: '{"agent_id":1.0}' });
  const result = f.round();
  assert.deepEqual(result.ids, ['new-integer', 'zero', 'text']);
  assert.deepEqual(result.counts.fullReads, { nonTextAgent: 1 });
  assert.deepEqual(f.round().counts.fullReads, { nonTextAgent: 1 });

  const g = fixture(t);
  g.round();
  g.add('first', -1000, { seq: 9007199254740992n, metadata: '{"agent_id":"a"}' });
  g.add('second', -1000, { seq: 9007199254740993n, metadata: '{"agent_id":"b"}' });
  const unsafe = g.round();
  assert.deepEqual(unsafe.ids, ['second', 'first']);
  assert.deepEqual(unsafe.counts.fullReads, { unsafeSequence: 1 });
  const unrelated = { ...request, sessionGroup: 'unrelated' };
  assert.deepEqual(g.round(0, [unrelated]).counts.fullReads, { unsafeSequence: 1 });
});

test('incremental and pending limits fall back with complete evidence', t => {
  const f = fixture(t);
  f.add('initial', -5);
  f.round();
  f.repeat(2000, -10, { type: 'unrelated' });
  f.add('after-cap', -4);
  const overflow = f.round();
  assert.deepEqual(overflow.ids, ['after-cap', 'initial']);
  assert.equal(overflow.counts.rows.incremental, 2001);
  assert.deepEqual(overflow.counts.fullReads, { incrementalLimit: 1 });
  assert.equal(f.round().counts.incrementalHits, 1);

  const g = fixture(t);
  g.repeat(2000, 10, { type: 'unrelated' });
  g.add('visible', -1);
  assert.deepEqual(g.round().counts.fullReads, { cold: 1 });
  g.add('future', 5);
  const pending = g.round();
  assert.deepEqual(pending.ids, ['visible']);
  assert.deepEqual(pending.counts.fullReads, { pendingLimit: 1 });
  assert.equal(pending.counts.rows.pending, 2001);
  assert.deepEqual(g.round().counts.fullReads, { pendingLimit: 1 });
  assert.deepEqual(g.round(5).ids, ['future', 'visible']);
});
