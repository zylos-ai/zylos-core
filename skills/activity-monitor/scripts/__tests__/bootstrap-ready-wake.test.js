import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { publishBootstrapReady } from '../bootstrap-ready.js';

function fixture(t, scope = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ready-wake-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'current-session.json');
  const events = [];
  const options = {
    env: { ZYLOS_RUN_ID: 'run' }, now: () => 42,
    scopeReader: async () => ({ dir, ...scope }), identityReader: async () => ({ runtime: 'codex' }),
    processReader: () => ({ runtimePid: 10, runtimeStart: '100', runtimeParentPid: 1, runtimeParentStart: '50' }),
    enqueue: async () => { events.push(['control-enqueued']); return { startupControlIds: [7] }; },
    write: (...args) => { events.push(['write']); return fs.writeFileSync(...args); },
    rename: (...args) => { events.push(['rename']); return fs.renameSync(...args); },
    wake: async group => { events.push(['wake', group, fs.existsSync(file)]); },
  };
  return { options, events, file };
}

test('the router wake follows the ready file rename and names this session group', async t => {
  const f = fixture(t, { sessionGroup: 'lark:chat-1' });
  const record = await publishBootstrapReady({ source: 'startup', session_id: 's' }, f.options);
  assert.deepEqual(f.events, [['control-enqueued'], ['write'], ['rename'], ['wake', 'lark:chat-1', true]]);
  assert.deepEqual(record.startupControlIds, [7]);
});

test('a single-session scope wakes Origin', async t => {
  const f = fixture(t, { sessionGroup: null });
  await publishBootstrapReady({ source: 'clear', session_id: 's' }, f.options);
  assert.deepEqual(f.events.at(-1), ['wake', 'origin', true]);
});

test('a READY without a startup control still wakes the router', async t => {
  const f = fixture(t, { sessionGroup: 'origin' });
  const record = await publishBootstrapReady({ source: 'startup', session_id: 's' },
    { ...f.options, enqueue: async () => ({ skipped: true, reason: 'nothing_pending', startupControlIds: [] }) });
  assert.deepEqual(record.startupPrompt, { state: 'skipped', reason: 'nothing_pending' });
  assert.deepEqual(f.events, [['write'], ['rename'], ['wake', 'origin', true]]);
});

test('a failed wake never changes READY', async t => {
  for (const wake of [async () => { throw new Error('socket gone'); }, () => { throw new Error('sync failure'); }]) {
    const f = fixture(t, { sessionGroup: 'a' });
    const errors = t.mock.method(console, 'error', () => {});
    const record = await publishBootstrapReady({ source: 'startup', session_id: 's' }, { ...f.options, wake });
    assert.deepEqual(record, { runId: 'run', sessionId: 's', startupControlIds: [7], startupPrompt: { state: 'enqueued' }, ts: 42,
      runtimePid: 10, runtimeStart: '100', runtimeParentPid: 1, runtimeParentStart: '50' });
    assert.deepEqual(JSON.parse(fs.readFileSync(f.file)), record);
    assert.match(errors.mock.calls[0].arguments[0], /wake failed/);
    errors.mock.restore();
  }
});

test('skipped publications do not wake the router', async t => {
  const f = fixture(t, { sessionGroup: 'a' });
  for (const payload of [{ source: 'resume', session_id: 's' }, { source: 'startup', session_id: 's', agent_type: 'child' }]) {
    assert.equal((await publishBootstrapReady(payload, f.options)).skipped, true);
  }
  assert.deepEqual(f.events, []);
});
