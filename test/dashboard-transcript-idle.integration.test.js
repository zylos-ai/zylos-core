import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../skills/dashboard/src/lib/store.js';
import { createTranscriptSnapshot } from '../skills/dashboard/src/lib/collectors/transcript-snapshot.js';
import * as groupPaths from '../cli/lib/session-group-paths.js';
import { UsageTranscripts } from '../skills/dashboard/src/lib/collectors/usage-transcripts.js';
import { ConversationCollector } from '../skills/dashboard/src/lib/runtime/claude/collector.js';
import { CodexRolloutCollector } from '../skills/dashboard/src/lib/runtime/codex/collector.js';
import { getDashboardRuntime as getCollectorRuntime } from '../skills/dashboard/src/lib/runtime/index.js';

const collectors = Object.fromEntries(await Promise.all(['claude', 'codex'].map(async id =>
  [id, (await getCollectorRuntime(id)).collector])));

const home = fs.realpathSync(process.env.HOME);
assert.notEqual(home, fs.realpathSync(os.userInfo().homedir));
const isolated = path.dirname(home);
for (const name of ['ZYLOS_DIR', 'PM2_HOME', 'TMPDIR']) {
  assert.ok(process.env[name]?.startsWith(isolated + path.sep), `${name} must be isolated`);
}
assert.ok(Buffer.byteLength(path.join(process.env.TMPDIR, 'test.sock')) < 104);
console.log('Idle transcript isolation:', JSON.stringify({ HOME: home,
  ZYLOS_DIR: process.env.ZYLOS_DIR, PM2_HOME: process.env.PM2_HOME,
  TMPDIR: process.env.TMPDIR, database: 'temporary fixture only',
  tmux: 'unused', network: 'none', children: 'none' }));

const MINUTE = 60000;
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-'));
  const store = new Store(path.join(root, 'dashboard.db'));
  let at = Date.now();
  const snapshot = { listKnown: true, rows: [] };
  const inventory = new UsageTranscripts(store, { homeDir: root, zylosDir: root }, { collectors,
    now: () => at, getSnapshot: async () => snapshot, getSnapshotKey: () => 'stable',
  });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const add = (name, { age = 0, offset = 0, parent, runtime = 'claude', group, run, session = 'legacy', kind } = {}) => {
    const file = path.join(root, `${name}.jsonl`);
    fs.writeFileSync(file, 'line\n');
    fs.utimesSync(file, new Date(at - age), new Date(at - age));
    store.insertUsageTranscript({ transcript_path: file, runtime, session_id: session, session_group: group, run_id: run,
      byte_offset: offset, parent_path: parent, kind }, new Date(at).toISOString());
    return file;
  };
  const statusline = age => {
    const dir = path.join(root, 'activity-monitor');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'statusline.json');
    fs.writeFileSync(file, JSON.stringify({ session_id: 'legacy' }));
    fs.utimesSync(file, new Date(at - age), new Date(at - age));
  };
  return { root, store, inventory, snapshot, add, statusline,
    at: () => at, advance: ms => { at += ms; } };
}

// Real transaction boundaries and row persistence. Run for cursor batching/error
// changes; skip unrelated UI changes. Temporary DB/files only; cleanup via t.after.
test('changed transcript cursors commit in one transaction, including progress before an error', async t => {
  const f = fixture(t);
  const files = [f.add('a'), f.add('b'), f.add('c')];
  f.inventory.discover();
  const transaction = f.store.db.transaction.bind(f.store.db);
  let transactions = 0;
  f.store.db.transaction = callback => { transactions++; return transaction(callback); };
  await assert.rejects(f.inventory.collect('claude', row => {
    if (row.transcript_path === files[2]) throw new Error('read failed');
    return 5;
  }), /read failed/);
  assert.equal(transactions, 1);
  assert.equal(f.store.getUsageTranscript(files[0]).byte_offset, 5);
  assert.equal(f.store.getUsageTranscript(files[1]).byte_offset, 5);
  assert.equal(f.store.getUsageTranscript(files[2]).byte_offset, 0);
});

// Shared dispatch skips an unused runtime and picks up its first mapping next round.
// Run for runtime selection or registration changes. Skip UI-only changes. Uses only temporary files and DB.
test('a shared round skips an unused runtime and sees its first registered transcript on the next round', async t => {
  const f = fixture(t);
  f.add('claude-main');
  const collected = [];
  const instances = ['claude', 'codex'].map(id => ({ id, instance: {
    collect: () => f.inventory.collect(id, row => {
      collected.push(row.runtime);
      return 5;
    }),
  } }));
  await f.inventory.collectAll(instances);
  assert.deepEqual(collected, ['claude']);

  f.add('codex-main', { runtime: 'codex' });
  f.advance(5_000);
  await f.inventory.collectAll(instances);
  assert.deepEqual(collected, ['claude', 'claude', 'codex']);
});

// A live runtime emits collector health before it has a transcript mapping.
// Run for collector scheduling or Origin liveness changes. Skip UI-only changes. Uses only temporary files and DB.
test('a shared round runs the live Codex collector without a registered transcript', async t => {
  const f = fixture(t);
  f.snapshot.rows.push({ sessionGroup: 'origin', presence: 'running',
    live: { runtime: 'codex', runId: 'current', sessionId: 'current-session' } });
  const collector = new CodexRolloutCollector(f.store, { homeDir: f.root, zylosDir: f.root },
    { transcripts: f.inventory });
  assert.equal(f.store.activeUsageTranscripts(-1).length, 0);
  await f.inventory.collectAll([{ id: 'codex', instance: collector }]);
  const health = f.store.getCollectorLiveness().find(row => row.name === 'codex_rollout');
  assert.equal(health?.status, 'unavailable');
  assert.equal(health.extra.reason, 'no_hook_transcript_path');
});

// An append between reading and committing invalidates the old EOF and cursor proof.
// Run for transcript finalization or cursor transaction changes. Skip UI-only changes. Uses only temporary files and DB.
test('a transcript appended after reading cannot be finalized at the old EOF', async t => {
  const f = fixture(t);
  const file = f.add('ended', { age: 31 * MINUTE, group: 'g', run: 'ended' });
  await f.inventory.collect('claude', row => {
    const content = fs.readFileSync(row.transcript_path);
    assert.equal(content.toString(), 'line\n');
    fs.appendFileSync(file, 'appended\n');
    return content.length;
  });
  const pending = f.store.getUsageTranscript(file);
  assert.equal(pending.status, 'active');
  assert.equal(pending.byte_offset, 0);

  f.advance(5_000);
  let read;
  await f.inventory.collect('claude', row => {
    read = fs.readFileSync(row.transcript_path).subarray(row.byte_offset).toString();
    return row.byte_offset + Buffer.byteLength(read);
  });
  assert.equal(read, 'line\nappended\n');
  assert.equal(f.store.getUsageTranscript(file).byte_offset, fs.statSync(file).size);
});

// The observation age boundary controls when hook pointers supply transcript identity.
// Run for observation freshness or hook pointer changes. Skip UI-only changes. Uses only temporary files and DB.
test('transcript snapshot reuses fresh observations and falls back to hook pointers after five seconds', async t => {
  const f = fixture(t);
  const dir = groupPaths.groupRunDir('origin', { ZYLOS_DIR: f.root });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'current-session.json'), JSON.stringify({ runId: 'new-run',
    sessionId: 'new-session', ts: f.at(), startupControlIds: [] }));
  const identity = { present: true, runId: 'observed-run', sessionId: 'observed-session', runtime: 'codex' };
  const batch = { sampledAt: f.at(), observations: new Map([['origin', { identity }]]) };
  const options = { zylosDir: f.root, loadCoreModule: async () => groupPaths, now: f.at };
  const snapshot = createTranscriptSnapshot({ ...options, getObservedBatch: () => batch });
  const expected = await createTranscriptSnapshot(options)();
  assert.deepEqual(expected, { listKnown: true, transcriptIdentityOnly: true,
    rows: [{ sessionGroup: 'origin', presence: 'unknown', live: { runId: 'new-run', sessionId: 'new-session' } }] });
  f.advance(5_000);
  assert.deepEqual(await snapshot(), { listKnown: true,
    rows: [{ sessionGroup: 'origin', presence: 'running', live: identity }] });
  f.advance(1);
  assert.deepEqual(await snapshot(), expected);
});

// A pointer-only snapshot needs persisted ending evidence to finish an absent run.
// Run for transcript finalization or lifecycle evidence changes. Skip UI-only changes. Uses only temporary files and DB.
test('finished transcript detection requires ending evidence when only hook pointers are available', async t => {
  const f = fixture(t);
  f.snapshot.transcriptIdentityOnly = true;
  const ended = f.add('ended', { age: 31 * MINUTE, offset: 5, group: 'g', run: 'ended' });
  const unknown = f.add('unknown', { age: 31 * MINUTE, offset: 5, group: 'g', run: 'unknown' });
  f.store.insertEvent({ id: 'end', ingest_id: 'end', timestamp: new Date(f.at()).toISOString(),
    runtime: 'claude', session_group: 'g', run_id: 'ended', event_type: 'reclaim_done',
    source: 'core-log', category: 'diagnostic' });
  await f.inventory.collect('claude', row => row.byte_offset);
  assert.equal(f.store.getUsageTranscript(ended).status, 'finished');
  assert.equal(f.store.getUsageTranscript(unknown).status, 'active');
});

// Child EOF detection handles a superseded run and a missing run ID.
// Run for child attribution or transcript finalization changes. Skip UI-only changes. Uses only temporary files and DB.
test('a child transcript finishes when its parent group advances to another run', async t => {
  const f = fixture(t);
  f.snapshot.transcriptIdentityOnly = true;
  f.snapshot.rows.push({ sessionGroup: 'g', live: { runId: 'new', sessionId: 'main' } });
  const previous = f.add('previous-child', { age: 31 * MINUTE, offset: 5, group: 'g', run: 'old', session: 'child', kind: 'child' });
  const unassigned = f.add('child-without-run', { age: 31 * MINUTE, offset: 5, group: 'g', session: 'unassigned', kind: 'child' });
  const current = f.add('current-child', { age: 31 * MINUTE, offset: 5, group: 'g', run: 'new', session: 'other-child', kind: 'child' });
  await f.inventory.collect('claude', row => row.byte_offset);
  assert.equal(f.store.getUsageTranscript(previous).status, 'finished');
  assert.equal(f.store.getUsageTranscript(unassigned).status, 'finished');
  assert.equal(f.store.getUsageTranscript(current).status, 'active');
});

// Collectors at EOF avoid writer transactions and persist new cursor progress after an append.
// Run for collector polling or cursor transaction changes. Skip UI-only changes. Uses only temporary files and DB.
test('Claude and Codex take no writer transaction for transcripts at EOF', async t => {
  const f = fixture(t);
  const claude = f.add('claude-eof', { offset: 5 });
  const codex = f.add('codex-eof', { offset: 5, runtime: 'codex' });
  f.store.upsertCodexRolloutCursor({ transcriptPath: codex, byteOffset: 5, sessionId: 'legacy' });
  f.inventory.discover();
  const claudeCollector = new ConversationCollector(f.store, { homeDir: f.root, zylosDir: f.root },
    { transcripts: f.inventory });
  const codexCollector = new CodexRolloutCollector(f.store, { homeDir: f.root, zylosDir: f.root },
    { transcripts: f.inventory });

  const transaction = f.store.db.transaction.bind(f.store.db);
  let transactions = 0;
  f.store.db.transaction = callback => { transactions++; return transaction(callback); };
  assert.equal(await claudeCollector.collect(), 0);
  assert.equal(await codexCollector.collect(), 0);
  assert.equal(f.store.getUsageTranscript(claude).byte_offset, 5);
  assert.equal(f.store.getUsageTranscript(codex).byte_offset, 5);
  assert.equal(transactions, 0);

  fs.appendFileSync(claude, 'another line\n');
  f.advance(5_000);
  await f.inventory.collectAll([
    { id: 'claude', instance: claudeCollector },
    { id: 'codex', instance: codexCollector },
  ]);
  assert.equal(f.store.getUsageTranscript(claude).byte_offset, fs.statSync(claude).size);
  assert.ok(transactions > 0);
});

// Real collector output distinguishes fresh/stale legacy attribution even with
// new content. Run for Origin liveness changes; skip UI. Private files/DB only.
test('fresh content in a stale legacy transcript is not emitted as an Origin message', async t => {
  for (const age of [MINUTE, 31 * MINUTE]) {
    const f = fixture(t);
    const file = f.add('main');
    fs.writeFileSync(file, JSON.stringify({ type: 'assistant', uuid: 'legacy-message',
      timestamp: new Date(f.at()).toISOString(), sessionId: 'legacy',
      message: { content: [{ type: 'text', text: 'New assistant content' }] } }) + '\n');
    f.statusline(age);
    const collector = new ConversationCollector(f.store, { homeDir: f.root, zylosDir: f.root },
      { transcripts: f.inventory });
    let emitted = 0;
    collector._onEvent = () => { emitted++; };
    await collector.collect();
    assert.equal(f.store.getUsageTranscript(file).byte_offset, fs.statSync(file).size);
    const expected = age === MINUTE ? 1 : 0;
    assert.equal(emitted, expected);
    assert.equal(f.store.queryEvents({ eventType: 'assistant_message' }).length, expected);
  }
});
