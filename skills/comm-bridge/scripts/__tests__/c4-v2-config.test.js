import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { fixture } from './c4-v2-test-helpers.js';
import * as config from '../c4-store-config.js';
import { createStore } from '../c4-v2-store.js';
const group = 'chat';
const pair = (runtime, model, effort) => ({ sessionGroup: group, runtime, model, effort });

function peerFixture(t, dependencies = {}) {
  const f = fixture(t, dependencies, true);
  const peerDb = new Database(f.filename);
  t.after(() => peerDb.close());
  const peer = createStore(peerDb, f.dependencies);
  f.store.insertConversation('in', group, 'e', 'seed');
  return { ...f, peerDb, peer };
}

// Hook the real D10 statement after SQLite has completed it. The peer commits
// while the first WAL connection's read transaction remains open.

test('complete model pair is invisible until commit and changes as one pair to another connection', t => {
  const f = peerFixture(t);
  f.store.setSessionModelConfig(pair('claude', 'old', 'low'));
  const exec = f.db.exec.bind(f.db); let observed = false;
  f.db.exec = sql => {
    if (sql === 'COMMIT' && !observed) {
      observed = true;
      assert.deepEqual(f.peer.getSessionModelConfig({ sessionGroup: group, runtime: 'claude' }), { runtime: 'claude', mode: 'override', model: 'old', effort: 'low' });
    }
    return exec(sql);
  };
  t.after(() => { f.db.exec = exec; });
  assert.deepEqual(f.store.setSessionModelConfig(pair('claude', 'new', 'high')), { changed: true, desired: { runtime: 'claude', mode: 'override', model: 'new', effort: 'high' } });
  assert.equal(observed, true);
  assert.deepEqual(f.peer.getSessionModelConfig({ sessionGroup: group, runtime: 'claude' }), { runtime: 'claude', mode: 'override', model: 'new', effort: 'high' });
});
test('single uses one F1 read and ignores stored runtime/model overrides; unreadable F1 never defaults', t => {
  let reads = 0;
  const { store: s, db } = peerFixture(t, { readConfig: () => { reads++; return { state: 'ok', config: { runtime: 'claude' } }; } });
  s.setSessionRuntimeConfig({ sessionGroup: group, runtime: 'codex' }); s.setSessionModelConfig(pair('codex', 'm', 'high'));
  assert.deepEqual(s.resolveSessionLaunchConfig({ sessionMode: 'single' }), { runtime: 'claude', mode: 'default' }); assert.equal(reads, 1);
  for (const result of [{ state: 'error', error: new Error('bad') }, ...[null, [], { runtime: 'unknown' }, { session_mode: 'broken' }].map(config => ({ state: 'ok', config }))]) {
    const bad = createStore(db, { readConfig: () => result });
    assert.throws(() => bad.resolveSessionLaunchConfig({ sessionMode: 'single' }), { code: 'CONFIG_UNREADABLE' });
  }
});

test('setSessionModelConfig pins runtime atomically from inherit and resetSessionRuntimeConfig clears both tables', t => {
  const { store, db } = peerFixture(t, { readConfig: () => ({ state: 'ok', config: { runtime: 'claude', session_mode: 'multi' } }) });
  let restartChecks = 0;
  const check = () => { restartChecks++; };

  // Writing model on an inherit group pins runtime atomically and triggers restart check when switching active runtime.
  const pinned = store.setSessionModelConfig({ ...pair('codex', 'm1', 'high'), beforeRestartingChange: check });
  assert.equal(pinned.changed, true);
  assert.equal(restartChecks, 1);
  assert.deepEqual(store.getSessionRuntimeConfig({ sessionGroup: group }), { mode: 'override', runtime: 'codex' });
  assert.deepEqual(store.getSessionModelConfig({ sessionGroup: group, runtime: 'codex' }), { runtime: 'codex', mode: 'override', model: 'm1', effort: 'high' });

  // Resetting runtime clears both runtime and model overrides atomically.
  const reset = store.resetSessionRuntimeConfig({ sessionGroup: group, beforeRestartingChange: check });
  assert.equal(reset.changed, true);
  assert.equal(restartChecks, 2);
  assert.deepEqual(store.getSessionRuntimeConfig({ sessionGroup: group }), { mode: 'inherit' });
  assert.deepEqual(store.getSessionModelConfig({ sessionGroup: group, runtime: 'codex' }), { runtime: 'codex', mode: 'default' });
  assert.equal(store.resetSessionRuntimeConfig({ sessionGroup: group, beforeRestartingChange: check }).changed, false);
  assert.equal(restartChecks, 2);

  // Legacy mixed row (no runtime override, model override on baseline runtime) still triggers restart check and clears cleanly.
  db.prepare('INSERT INTO group_model_overrides(session_group,runtime,model,effort) VALUES(?,?,?,?)').run(group, 'claude', 'sonnet', 'medium');
  const legacyReset = store.resetSessionRuntimeConfig({ sessionGroup: group, beforeRestartingChange: check });
  assert.equal(legacyReset.changed, true);
  assert.equal(restartChecks, 3);
  assert.deepEqual(store.getSessionModelConfig({ sessionGroup: group, runtime: 'claude' }), { runtime: 'claude', mode: 'default' });
});

test('markGroupStart model-only config pins runtime and dual-table writes roll back on second-statement failure', t => {
  const { store, db } = peerFixture(t, { readConfig: () => ({ state: 'ok', config: { runtime: 'claude', session_mode: 'multi' } }) });

  // applyStart via markGroupStart with model-only config pins runtime atomically.
  const marked = store.markGroupStart(group, {
    requestId: 'req-pin-1',
    config: { requestedRuntime: undefined, selectedRuntime: 'claude', model: 'opus', effort: 'high' },
  });
  assert.equal(marked.marked, true);
  assert.deepEqual(store.getSessionRuntimeConfig({ sessionGroup: group }), { mode: 'override', runtime: 'claude' });
  assert.deepEqual(store.getSessionModelConfig({ sessionGroup: group, runtime: 'claude' }), { runtime: 'claude', mode: 'override', model: 'opus', effort: 'high' });

  // Inject failure on second SQL statement in resetSessionRuntimeConfig -> both tables roll back.
  db.exec("CREATE TEMP TRIGGER fail_model_delete BEFORE DELETE ON group_model_overrides BEGIN SELECT RAISE(ABORT, 'injected_delete_fail'); END;");
  assert.throws(() => store.resetSessionRuntimeConfig({ sessionGroup: group }), { code: 'CONFIG_STORE_FAILED' });
  db.exec('DROP TRIGGER temp.fail_model_delete;');
  assert.deepEqual(store.getSessionRuntimeConfig({ sessionGroup: group }), { mode: 'override', runtime: 'claude' });
  assert.deepEqual(store.getSessionModelConfig({ sessionGroup: group, runtime: 'claude' }), { runtime: 'claude', mode: 'override', model: 'opus', effort: 'high' });

  // Clear cleanly, then inject failure on second SQL statement in setSessionModelConfig -> both tables roll back.
  store.resetSessionRuntimeConfig({ sessionGroup: group });
  db.exec("CREATE TEMP TRIGGER fail_model_insert BEFORE INSERT ON group_model_overrides BEGIN SELECT RAISE(ABORT, 'injected_insert_fail'); END;");
  assert.throws(() => store.setSessionModelConfig(pair('codex', 'm1', 'high')), { code: 'CONFIG_STORE_FAILED' });
  db.exec('DROP TRIGGER temp.fail_model_insert;');
  assert.deepEqual(store.getSessionRuntimeConfig({ sessionGroup: group }), { mode: 'inherit' });
  assert.deepEqual(store.getSessionModelConfig({ sessionGroup: group, runtime: 'codex' }), { runtime: 'codex', mode: 'default' });
});

test('group changes compare the effective launch configuration of a run', () => {
  assert.equal(typeof config.runAffected, 'function', 'runAffected is introduced with launch reservations');
  const current = { runtime: 'claude', mode: 'override', model: 'current', effort: 'medium' };
  const record = { ...current, runtimeSource: 'default' };
  const cases = [
    ['runtime differs', record, { ...current, runtime: 'codex' }, true],
    ['mode differs', { runtime: 'claude', mode: 'default', runtimeSource: 'default' }, current, true],
    ['model differs', record, { ...current, model: 'next' }, true],
    ['effort differs', record, { ...current, effort: 'high' }, true],
    ['effective configuration matches', record, current, false],
    ['adopted run has no launch configuration', { runtime: null, runtimeSource: null, mode: null, model: null, effort: null }, current, true],
  ];
  for (const [label, run, launchConfig, expected] of cases) {
    assert.equal(config.runAffected(run, { kind: 'group', launchConfig }), expected, label);
  }
});
