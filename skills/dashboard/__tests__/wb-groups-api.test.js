import { registerHooks } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { collectStatus } from '../../../cli/lib/status-view.js';
import { encodeOrchestrator } from '../../../cli/lib/runtime/agy/orchestrator.js';
import { groupRunDir } from '../../../cli/lib/session-group-paths.js';
import { PANE_PROCESS_FILE, writePaneProcess } from '../../../cli/lib/runtime/pane-process.js';
import { groupRuntimeInfo } from '../src/lib/group-model-state.js';
import { RestartRequestStore } from '../../activity-monitor/scripts/restart-request-store.js';
import { publicationKey } from '../src/lib/sse.js';
import { Store } from '../src/lib/store.js';
import { createGroupSnapshot } from '../src/lib/workbench/group-snapshot.js';
import { createCoreCli } from '../src/lib/workbench/core-cli.js';
import { createSnapshotEventReader, readSnapshotEvents } from '../src/lib/workbench/snapshot-events.js';
import { createGroupsApi, groupCounts, groupKey, groupListRows } from '../src/lib/workbench/groups-api.js';

const browserDescriptors = new URL('../public/runtime-descriptors.js', import.meta.url).pathname;
const sourceDescriptors = new URL('../../../cli/lib/runtime/descriptors.js', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL && new URL(specifier, context.parentURL).pathname === browserDescriptors) return next(sourceDescriptors, context);
    return next(specifier, context);
  },
});

// Integration: launch evidence flows to list and detail presentation. Run for
// model fallback changes. The isolated runner and fixture use no service or DB.
test('custom launched models have a readable description when native observation is missing', async t => {
  const f = fixture(t);
  const key = 'telegram:g0';
  const model = encodeOrchestrator(['gemini-4-carbon-medium', 'gemini-4-neon-xhigh']);
  Object.assign(f.live.get(key).identity, { runtime: 'agy',
    launchConfig: { runtime: 'agy', mode: 'override', model, effort: 'not_applicable' } });
  const api = createGroupsApi({ workbench: f.service });
  const listRow = (await api.list()).items.find(row => row.id === key);
  const detail = await api.detail(key);
  const labels = ['Gemini Carbon (Medium)', 'Gemini Neon (XHigh)'];
  assert.equal(listRow.model, null);
  assert.deepEqual(listRow.customModel, { label: 'wb.config.customOrchestrator', labels });
  assert.equal(detail.modelObserved, false);
  assert.equal(detail.launchConfig.model, model);
  assert.deepEqual(detail.customModel.labels, labels);
  const { modelCell } = await import('../public/js/wb/board.js');
  const translate = key => key === 'wb.config.customOrchestrator' ? 'Custom Orchestrator' : key;
  assert.equal(modelCell(listRow, translate), 'Antigravity · Custom Orchestrator · ' + labels.join(' · '));
  assert.equal(modelCell(detail, translate), modelCell(listRow, translate));
  assert.equal(modelCell({ ...detail, modelObserved: true, model: 'Observed model' }, translate),
    'Antigravity · Observed model');
});

function fixture(t, { count = 1, statusError = false, modeError = false, overrideError = false,
  c4Error = false, queueError = false, groupListError = false, noSample = false, readPm2 = () => null, readSystem = () => null, groupKeys, displayNames, hotTtlSeconds,
  readCredentialMeta, statusConfig, readEvents } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-snapshot-'));
  if (hotTtlSeconds !== undefined) {
    fs.mkdirSync(path.join(root, '.zylos'));
    fs.writeFileSync(path.join(root, '.zylos/config.json'), JSON.stringify({ session_hot_ttl_seconds: hotTtlSeconds }));
  }
  const cleanup = [];
  t.after(async () => { for (const close of cleanup.reverse()) await close(); fs.rmSync(root, { recursive: true, force: true }); });
  let clock = 1800000000000, mode = 'multi', unexpected = false, configRuntime = 'codex', configFailure = false, healthRecord = { missing: true };
  const calls = [], observations = [], events = [], reads = [], statusReadErrors = new Map();
  const keys = groupKeys ?? Array.from({ length: count }, (_, index) => `telegram:g${index}`);
  const live = new Map(keys.map(key => [key, { identity: { present: true, ready: true, runtime: 'claude', runId: `run-${key}`,
    createdAt: clock / 1000 - 10, launchConfig: { runtime: 'claude', mode: 'default' } },
    status: { valid: true, sampledAt: clock, value: { state: 'busy', active_tool_details: [{ id: 'T', name: 'Bash', input: { command: 'echo sk-123456789012345678901234' } }] } },
    usage: { valid: false } }]));
  const reader = { readSessionState: async key => {
    observations.push(key);
    return live.get(key) ?? { identity: { present: false }, status: { valid: false, reason: 'not_running' }, usage: { valid: false } };
  }, readAccountUsageSnapshot: async runtime => {
    reads.push(runtime); if (runtime === 'codex') throw new Error('unreadable');
    return { versions: new Map(), recorded: new Map([['builtin',
      { value: { seven_day: { used_percentage: 23 }, five_hour: { used_percentage: 99 } }, recordedAt: clock - 3600000, live: false }]]) };
  }, readCredentialVersions: async () => new Map() };
  const core = { groups: async options => {
    calls.push(['groups', options]);
    return c4Error ? { ok: false, reason: 'c4_groups_failed', detail: 'timeout', readAt: clock }
      : { ok: true, readAt: clock, data: { groups: keys.map(sessionGroup => ({ sessionGroup, componentName: 'telegram', sessionGroupName: sessionGroup.slice(9), lastActivityAt: clock,
        preview: { text: 'sk-123456789012345678901234', timestamp: clock } })), hasOlder: true } };
  }, groupQueues: async () => {
    calls.push(['groupQueues']);
    return queueError ? { ok: false, reason: 'queue_summary_failed', readAt: clock }
      : { ok: true, readAt: clock, data: { groups: [], globalFence: null } };
  }, readOverrides: async groups => {
    calls.push(['overrides', ...groups]);
    return overrideError ? { ok: false, reason: 'override_list_failed', readAt: clock }
      : { ok: true, readAt: clock, data: { baseline: { runtime: 'claude' }, runtime: [], model: [] } };
  } };
  const store = { latestEventByType: () => noSample ? null : { metadata: { ready: 1, starting: 2, reclaiming: 3, waiting: 4 } },
    queryEvents: filter => {
      if (unexpected) throw new Error('Unexpected storage failure');
      events.push(filter); return [];
    } };
  const c4Reader = { getInboundTimes: () => [] };
  let lastBatch;
  const sessionObservations = {
    reader,
    async get() {
      const group = mode === 'single' ? null : 'origin';
      const groups = mode === 'single' ? [null] : [...new Set(['origin', ...keys])];
      const values = await Promise.all(groups.map(async key =>
        [key, structuredClone(await reader.readSessionState(key))]));
      return lastBatch = { mode: modeError ? 'unreadable' : mode, group, observations: new Map(values) };
    },
    peek() { return lastBatch ?? null; },
  };
  const service = createGroupSnapshot({ zylosDir: root, store, core, readEvents, now: () => clock, readPm2, readSystem, displayNames, sessionObservations,
    ...(readCredentialMeta && { readCredentialMeta }),
    readChannels: () => [{ channel: 'telegram', service: 'zylos-telegram' }],
    c4Reader, readConfigRuntime: () => { if (configFailure) throw new Error('config'); return configRuntime; }, loadCoreModule: async name => {
      if (name === 'config.js') return { readSessionMode: () => { if (modeError) throw new Error('config'); return { mode }; } };
      if (name === 'session-state-reader.js') return reader;
      return { collectStatus: options => {
        if (statusError) throw new Error('status');
        return collectStatus({ ...options, mode: () => ({ mode }), now: () => clock, resolveRoot: () => root,
          session: async (group, settings) => {
            if (statusReadErrors.has(group)) throw statusReadErrors.get(group);
            return options.session(group, settings);
          },
          requests: () => new RestartRequestStore({ file: path.join(root, 'restart-requests.json') }).read(),
          list: () => { if (groupListError) throw new Error('list'); return keys.map(sessionGroup => ({ sessionGroup })); },
          // With statusConfig, Core's status reads health through the snapshot's own callback.
          ...(statusConfig ? { config: statusConfig } : { health: () => healthRecord }) });
      } };
    } });
  return { service, root, calls, observations, live, reads, events, reader, core, store, c4Reader, sessionObservations,
    addCleanup: close => cleanup.push(close),
    failStatusRead: (group, error) => statusReadErrors.set(group, error),
    setHealth: value => { healthRecord = value; }, setConfigRuntime: value => { configRuntime = value; }, failConfig: value => { configFailure = value; },
    setNow: value => { clock = value; }, advance: value => { clock += value; }, setMode: value => { mode = value; },
    failUnexpected: value => { unexpected = value; }, now: () => clock };
}

test('incremental events preserve the group snapshot and its publication key', async t => {
  const events = new Store(':memory:');
  t.after(() => events.close());
  const incrementalReader = createSnapshotEventReader(events);
  const reference = fixture(t, { readEvents: options => readSnapshotEvents(events, options) });
  let counts;
  const incremental = fixture(t, { readEvents: options => {
    const result = incrementalReader(options);
    counts = result.counts;
    return result;
  } });
  const at = reference.now();
  incremental.setNow(at);
  const observation = reference.live.get('telegram:g0');
  const add = (id, offset, eventType, metadata) => events.insertEvent({
    id, ingest_id: id, session_group: 'telegram:g0', run_id: observation.identity.runId,
    timestamp: new Date(at + offset).toISOString(), event_type: eventType, category: 'activity', metadata,
  });
  const snapshot = f => f.service.getSnapshot(f.now(), { fresh: true });
  const key = value => publicationKey({
    counts: groupCounts(value, { allowUnreadable: true }), running: groupListRows(value, 'running'),
  });
  add('input', -1000, 'user_prompt_submit');
  const before = await snapshot(incremental);
  const beforeReference = await snapshot(reference);
  assert.deepEqual(before, beforeReference);
  assert.equal(key(before), key(beforeReference));
  assert.deepEqual(counts.fullReads, { cold: 1 });

  add('child', 500, 'subagent_start', { agent_id: 'child' });
  add('tool', 1000, 'pre_tool_use', { agent_id: 'child' });
  for (const f of [incremental, reference]) f.advance(1000);
  const after = await snapshot(incremental);
  const afterReference = await snapshot(reference);
  assert.deepEqual(after, afterReference);
  assert.equal(key(after), key(afterReference));
  assert.notEqual(key(after), key(before));
  assert.equal(counts.incrementalHits, 1);
  assert.equal(counts.rows.incremental, 2);
});

test('snapshot reuses samples that differ only in volatile idle status fields', async t => {
  const f = fixture(t);
  const observation = f.live.get('telegram:g0');
  Object.assign(observation.status.value, { state: 'idle', idle_seconds: 1, updated_at: f.now() });
  await f.sessionObservations.get();
  const first = await f.service.getSnapshot(f.now(), { cachedObservations: true });
  f.advance(2500);
  Object.assign(observation.status.value, { idle_seconds: 3, updated_at: f.now() });
  observation.status.sampledAt = f.now();
  await f.sessionObservations.get();
  assert.equal(await f.service.getSnapshot(f.now(), { cachedObservations: true }), first);
  observation.status.value.state = 'busy';
  await f.sessionObservations.get();
  assert.notEqual(await f.service.getSnapshot(f.now(), { cachedObservations: true }), first);
});

// HTTP integration: real config PUT, cached group detail GET, and the shared
// configuration summary. Run for config writes or snapshot refresh wiring.
// Use the runner's isolated HOME, ZYLOS_DIR, PM2_HOME and short TMPDIR, a
// loopback listener and a private dashboard DB. Inject Core replies, so no
// CLI process, PM2 or tmux socket is needed. Skip for unrelated UI changes.

// Collection integration: actual C4 queue/catalog SQL over a private, read-only
// SQLite connection -> actual snapshot and public API projections in both modes.
// Run for queue, preview or group projection changes; skip unrelated UI edits.
// The official runner supplies private HOME/ZYLOS_DIR/PM2_HOME/short TMPDIR.
// No processes, timers, network or tmux sockets start; fixture teardown closes
// the DB before removing its root, including on assertion failure.

// Injected queue observations and private runner root; no DB or processes.
// Run for aggregate queue head ordering; lower priority number wins before id.

// Injected channel catalog with no inbound preview, private runner root only.
// Run for single Origin raw-source selection; no DB, processes or sockets.

// Real Core status -> Workbench observations, isolated store and fake
// clock/CLI/scenes. Run for request-pause wiring; skip unrelated UI work. No
// daemon, runtime, database or network; fixture removes its own files.

// Integration: real snapshot/search plus two private HTTP auth/proxy instances.
// Run for chat access/proxy changes; skip CSS-only changes. Owned temporary root,
// injected Core/CLI, no live DB/PM2/tmux; teardown closes sockets and auth timer.

// Integration: Cross-module snapshot/cache boundary; run for collection or cache changes.
// Skip rendering-only edits. Owned temporary root/DB, injected Core/CLI; no live
// tmux/PM2/network. Fixture cleanup closes owned resources; auth timer is stopped.

// Integration: real snapshot/collectStatus cache bypass after lifecycle changes.
// Run for lifecycle freshness or cache changes; skip UI-only changes. Official
// runner isolates HOME/ZYLOS_DIR/PM2_HOME/short TMPDIR; fixture owns its root.
// No database, socket, child process, PM2 or network is used.

// Integration: real snapshot/collectStatus sequencing with injected Core/CLI;
// run for lifecycle freshness or inflight/cache changes, skip UI-only changes.
// Official runner isolates HOME/ZYLOS_DIR/PM2_HOME/short TMPDIR; fixture owns
// its temporary root. No database, socket, child process, PM2 or network is used.

// Integration: Cross-module failure/retry boundary; run for snapshot error handling changes.
// Skip rendering-only edits. Owned temporary root/DB, injected Core/CLI; no live
// tmux/PM2/network. Fixture cleanup closes owned resources; auth timer is stopped.

// Integration: Cross-module response/privacy boundary; run for snapshot or response changes.
// Skip rendering-only edits. Owned temporary root/DB, injected Core/CLI; no live
// tmux/PM2/network. Fixture cleanup closes owned resources; auth timer is stopped.
test('full and summary responses preserve metadata-only C4 and redact messages and tools', async t => {
  const f = fixture(t);
  assert.ok(f.root.startsWith(process.env.TMPDIR + path.sep));
  console.log('Quota snapshot isolation:', JSON.stringify({ HOME: process.env.HOME, ZYLOS_DIR: f.root,
    PM2_HOME: process.env.PM2_HOME, TMPDIR: process.env.TMPDIR, socket: path.join(f.root, 'tmux.sock'),
    storage: 'injected, no DB/PM2/tmux/network opened' }));
  const value = await f.service.getSnapshot();
  assert.equal(value.listKnown, true); assert.equal(value.baselineRuntime, 'claude');
  assert.equal(value.instance.pool.used, null); assert.equal(value.instance.pool.capacity, null);
  assert.equal(value.instance.pool.reason, 'pool_occupancy_unreadable');
  assert.equal(value.instance.accounts.claude.used_percentage, 23); assert.equal(value.instance.accounts.codex, null);
  assert.equal(value.instance.accounts.claude.live, false);
  assert.equal(value.instance.accounts.claude.recordedAt, f.now() - 3600000);
  assert.equal(JSON.stringify(value).includes('five_hour'), false);
  assert.equal(value.sources.accounts.codex.reason, 'account_usage_unreadable');
  const row = value.rows.find(item => item.sessionGroup === 'telegram:g0');
  assert.deepEqual(Object.keys(row.c4).sort(), ['componentName', 'lastActivityAt', 'sessionGroupName']);
  assert.equal(row.contextReason, 'usage_unreadable'); assert.equal(row.contextPct, null);
  assert.equal(JSON.stringify(value).includes('sk-123456789012345678901234'), false);
  assert.match(row.preview.text, /REDACTED/); assert.match(row.tools[0].detail, /REDACTED/);
  const summary = await createGroupsApi({ workbench: f.service }).counts();
  assert.deepEqual(Object.keys(summary).sort(), ['listKnown', 'offline', 'pool', 'readAt', 'running']);
  assert.equal(summary.pool.used, null); assert.equal(summary.pool.capacity, null);
});

test('Claude detail reports full-model usage and only warns when the estimated trigger is lower', async t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, '.zylos'));
  fs.writeFileSync(path.join(f.root, '.zylos/config.json'), JSON.stringify({
    model_rotation_thresholds: { claude: { 'claude-opus-5-5[1m]': 50 } },
  }));
  const group = 'telegram:g0';
  const observation = f.live.get(group);
  const window = { context_window_size: 1_000_000, total_input_tokens: 200_000, used_percentage: 50 };
  observation.usage = { valid: true, value: {
    model: { id: 'claude-opus-5-5' }, version: '2.1.336', context_window: window,
  } };
  const row = async () => (await f.service.getSnapshot()).rows.find(item => item.sessionGroup === group);
  assert.equal((await row()).contextPct, 20);
  assert.equal((await row()).rotationThreshold, 50);
  assert.deepEqual((await row()).rotationWarning, { thresholdTokens: 500_000, compactionTriggerTokens: 367_000 });
  window.used_percentage = 25;
  f.advance(10_000);
  assert.equal((await row()).rotationWarning, null);
  delete window.total_input_tokens;
  f.advance(10_000);
  assert.equal((await row()).contextPct, null);
  assert.equal((await row()).rotationWarning, null);
});

// Integration: shared PM2 snapshot projection and attention boundary. Run for
// service counts or attention sampling changes; skip UI-only edits. The fixture
// owns its temporary root; PM2, Core and CLI inputs are injected, no children,
// network, live databases or tmux. Fixture teardown removes the owned root.

// Integration: unknown PM2 samples cannot fabricate counts or break attention.
// Same private fixture boundary as the service-total case; no PM2 process runs.

// Integration: the snapshot forwards the injected host sample reader. Run for overview snapshot or system sample
// changes; skip rendering-only edits. Same private fixture boundary as the PM2 cases; no collector or PM2 runs.

// Integration: Cross-module absent-sample boundary; run for pool projection changes.
// Skip rendering-only edits. Owned temporary root/DB, injected Core/CLI; no live
// tmux/PM2/network. Fixture cleanup closes owned resources; auth timer is stopped.

// Integration: per-source failure projection; run for snapshot source/error changes;
// skip rendering-only edits. Owned temporary roots, injected adapters, no live
// tmux/PM2/network; fixture cleanup is registered for every table case.

// Integration: Cross-module single-view boundary; run for view or activity query changes.
// Skip rendering-only edits. Owned temporary root/DB, injected Core/CLI; no live
// tmux/PM2/network. Fixture cleanup closes owned resources; auth timer is stopped.

// Actual event/C4 databases, snapshot and authenticated loopback activity route.
// Both ranges exercise source keys, window seeding and rejection of unrelated
// events/internal/outbound messages. The official runner isolates all paths;
// fixture teardown closes HTTP/auth/SQLite before removing its private root.

test('Core CLI uses bounded argv children and exact envelopes', async () => {
  const calls = [];
  const cli = createCoreCli({ zylosDir: '/isolated/zylos', env: { PATH: '/fixture', ZYLOS_SESSION_GROUP: 'old' },
    execute: async (file, argv, options) => { calls.push({ file, argv, options }); return { stdout: JSON.stringify({ ok: true, data: [] }) }; } });
  await cli.runC4Db(['groups', '--active-since', '1', '--json']);
  assert.equal(calls[0].file, process.execPath);
  assert.equal(calls[0].argv[0], '/isolated/zylos/.claude/skills/comm-bridge/scripts/c4-db.js');
  assert.equal(calls[0].options.timeout, 15000); assert.equal(calls[0].options.maxBuffer, 1024 * 1024);
  assert.equal(calls[0].options.env.ZYLOS_DIR, '/isolated/zylos');
  assert.equal(Object.hasOwn(calls[0].options.env, 'ZYLOS_SESSION_GROUP'), false);
});

// Read-only integration: private SQLite fixture, no tmux/PM2/network. Run for
// activity source filtering or read SQL changes; skip unrelated UI edits. Close
// reader before comparing and removing only owned fixture files.

// Integration: Actual AuthGate plus shared responses; run for API access or dispatch changes.
// Skip rendering-only edits. Owned temporary root/DB, injected Core/CLI; no live
// tmux/PM2/network. Fixture cleanup closes owned resources; auth timer is stopped.

// Integration: Cross-module bounded collection timing; run for snapshot source call changes.
// Skip rendering-only edits. Owned temporary root/DB, injected Core/CLI; no live
// tmux/PM2/network. Fixture cleanup closes owned resources; auth timer is stopped.

// Integration: Cross-module live/desired configuration boundary; run for override projection changes.
// Skip rendering-only edits. Owned temporary root/DB, injected Core/CLI; no live
// tmux/PM2/network. Fixture cleanup closes owned resources; auth timer is stopped.

// Integration: Cross-module failed-source union/baseline boundary; run for source merge changes.
// Skip rendering-only edits. Owned temporary root/DB, injected Core/CLI; no live
// tmux/PM2/network. Fixture cleanup closes owned resources; auth timer is stopped.

// Integration: Cross-module mode/config fallback boundary; run for configuration projection changes.
// Skip rendering-only edits. Owned temporary root/DB, injected Core/CLI; no live
// tmux/PM2/network. Fixture cleanup closes owned resources; auth timer is stopped.

// Integration: Cross-module per-reader failure boundary; run for observation handling changes.
// Skip rendering-only edits. Owned temporary root/DB, injected Core/CLI; no live
// tmux/PM2/network. Fixture cleanup closes owned resources; auth timer is stopped.

// Integration: actual Store with source timestamps arriving out of order. Run for
// duration or event query changes; skip rendering-only edits. Owned fixture DB,
// injected Core/CLI, no live resources; fixture closes Store before cleanup.

// Integration: Cross-module activity pagination/cache boundary; run for activity query/cache changes.
// Skip rendering-only edits. Owned temporary root/DB, injected Core/CLI; no live
// tmux/PM2/network. Fixture cleanup closes owned resources; auth timer is stopped.

// Loopback route and real snapshot activity. Run for activity validation,
// query scoping or caching changes. Owned fixture paths and injected event,
// C4 and Core readers keep this independent of PM2, tmux and live databases.

// Full read-only boundary: actual Dashboard Store and C4Reader on owned SQLite
// fixtures; Core readers/CLI are injected read-only adapters. Run for snapshot or
// activity read wiring; skip unrelated rendering. No tmux/PM2/network/children.
// Connections close before root cleanup; compare bytes instead of row diff dumps.

// Integration: source-envelope and row-enrichment boundaries. Run for Core input,
// privacy or snapshot changes; skip rendering-only changes. Owned temporary roots,
// injected CLI/reader adapters, no live tmux/PM2/network/children; fixture cleanup.

// Integration: malformed tool input and live-error privacy boundaries. Run when
// observation projection changes; skip rendering-only changes. Owned temporary
// roots, injected sources, no external resources; fixture cleanup.

// Integration: target configuration uses the same model descriptor for live and
// saved overrides. Run for launch/override projection changes; skip rendering-only
// edits. Temporary root and injected read-only sources; fixture cleanup.

// Integration: a running group whose launch configuration cannot be read carries an
// unknown model with a reason instead of the default. Run for launch/override
// projection changes; skip rendering-only edits. Temporary root and injected
// read-only sources; fixture cleanup.

// Integration: exact boolean envelope acceptance must fail only its own source.
// Run for Core CLI response changes; skip rendering-only edits. CLI execution is
// injected, never spawns; isolated temporary root and fixture lifecycle cleanup.

// Integration: C4 read failure preserves Dashboard cells, marks only inbound
// unavailable and is not cached. Run for inbound/error/cache changes; skip rendering-
// only changes. Owned temporary DB/root, no network/children; fixture cleanup.

// Integration: real Store queries plus snapshot-to-bucket projection. Run for
// activity lookback/display changes; skip rendering-only changes. Owned temporary
// SQLite/root, injected Core/CLI; no network, tmux, PM2 or children. Fixture closes
// the DB before removing its root.

// Integration: real Store ordering, bounded lookback and bucket projection.
// Run for activity history changes; skip rendering-only edits. Owned temporary
// SQLite/root, injected Core/CLI; no network/tmux/PM2/children; fixture closes DB.

// Integration: replaced-run lookback; same isolated Store fixture boundary.

// Integration: ingestion order differs from source time; same isolated fixture.

// Integration: cross-type source time and insertion-order ties; same isolated
// Store fixture. Run for turn lookback changes; skip rendering-only edits.

// Integration: stop fallback closes unmatched tools but not agents; same fixture.

// Integration: explicit display truncation and unmatched-end behavior; same fixture.

// Integration: no-event current/inactive projection. Run for activity baseline
// changes; skip rendering-only changes. Injected adapters, owned temporary root,
// no external resources or children; fixture owns cleanup.

// Integration: Origin error privacy in both collectStatus views; run for Origin
// response/merge changes, skip rendering-only edits. Owned roots, injected Core
// readers/CLI, no live resources or children; fixture cleanup is registered.

// Injected Core CLI and owned temporary root (fixture); no live DB/PM2/tmux/network. Run for changes to the
// per-group stored-message read or its route; skip rendering-only edits.
test('a group\'s stored message is read on request, for that exact group, redacted', async t => {
  const f = fixture(t), secret = 'sk-' + 'r'.repeat(32), reads = [];
  const snapshot = await f.service.getSnapshot();
  const stored = (sessionGroup, messageRaw) => ({ sessionGroup, preview: { message: 'x', messageSource: { kind: 'header' }, messageRaw } });
  // Key search puts the exact key first; without one, its single row is a newer group containing the key.
  const groups = { 'telegram:g1': stored('telegram:g1', '[Bot] line one\nuse ' + secret), origin: stored('origin', '[Scheduled Task: t1] check') };
  f.core.groups = async options => {
    reads.push(options);
    return { ok: true, readAt: f.now(), data: [groups[options.keyMatch] ?? stored(options.keyMatch + '0', 'other group')] };
  };
  const value = await f.service.raw('telegram:g1', snapshot);
  assert.deepEqual(value, { raw: '[Bot] line one\nuse [REDACTED]' });
  assert.deepEqual(reads, [{ keyMatch: 'telegram:g1', limit: 1, raw: true }]);
  assert.deepEqual(await f.service.raw('telegram:g2', snapshot), { raw: null }, 'a group not found has no stored message');
  // Scheduled tasks often land in the origin group, whose key is not a channel key.
  assert.deepEqual(await f.service.raw('origin', snapshot), { raw: '[Scheduled Task: t1] check' });
  f.core.groups = async options => { reads.push(options); return { ok: false, reason: 'c4_groups_failed', readAt: f.now() }; };
  await assert.rejects(f.service.raw('telegram:g1', snapshot), { statusCode: 502, code: 'group_raw_failed' });
  const before = reads.length;
  for (const bad of ['%E0%A4%A', '--x', 'a%20b', 'tg%3A']) {
    assert.throws(() => { let key; try { key = decodeURIComponent(bad); } catch {} groupKey(key); }, { statusCode: 400, code: 'SESSION_GROUP_INVALID' });
  }
  assert.equal(reads.length, before, 'invalid keys never reach Core');
  // The polled snapshot never asks for stored messages.
  const polled = [];
  f.core.groups = async options => { polled.push(options); return { ok: true, readAt: f.now(), data: { groups: [], hasOlder: false } }; };
  f.advance(5000);
  await f.service.getSnapshot();
  assert.ok(polled.length > 0 && polled.every(options => !options?.raw));
});

// Integration: actual event Store plus snapshot/API and activity projection, on
// owned temporary roots/DBs with injected Core/CLI. Run for working/freshness or
// source-time query changes; skip unrelated rendering. No live resources,
// network, PM2, tmux or children; fixture closes Store before removing its root.
// Times below are written against a 30-minute TTL; pin it so the Core default can change.

// Real private Store and snapshot duration fallback. Run for current-run event
// aliases or duration changes; skip UI-only edits. Injected Core/CLI observations,
// no live tmux/PM2/network; fixture closes the DB and removes its owned root.

// Integration boundary: supervisor records imported by the real importer into a private Store, read by the real
// snapshot. Run for no-response or automatic-restart changes; skip rendering-only edits. No tmux/network/children.

// Same owned Store/snapshot fixture as the working cases above. Source offsets
// must use the same instant for the visible window and its lookback boundary.

// Real Store, snapshot and activity fixture above; no live resources. Keep
// lifetime transitions visible even when a child emits many tool pairs.

// Real Store/API and activity fixtures: a busy sibling cannot evict another
// child's own freshness, either now or when seeding the visible window.

test('activity seeds the first bucket with a historical child tool', async t => {
  const f = fixture(t, { hotTtlSeconds: 1800 });
  const store = new Store(':memory:');
  f.addCleanup(() => store.close());
  f.store.queryEvents = store.queryEvents.bind(store);
  const group = 'telegram:g0';
  const start = Math.floor(f.now() / 60_000) * 60_000 - 59 * 60_000;
  const historicalRun = 'completed-run';
  function event(id, event_type, offset, agent_id) {
    store.insertEvent({ id, ingest_id: id, event_type, category: 'activity',
      timestamp: new Date(start + offset).toISOString(), session_group: group,
      run_id: historicalRun, metadata: agent_id ? { agent_id } : {} });
  }

  // The start is too old to keep the child busy on its own. The latest
  // unscoped seed is a sibling's tool, so only the per-child read finds ours.
  event('child-start', 'subagent_start', -31 * 60_000, 'child');
  event('child-tool', 'pre_tool_use', -2_000, 'child');
  event('sibling-tool', 'pre_tool_use', -1_000, 'sibling');
  event('child-stop', 'subagent_stop', 45_000, 'child');
  event('run-stop', 'stop', 60_000);

  const firstCell = async () => (await f.service.activity('60m', [group])).groups[group].cells[0];
  assert.equal(await firstCell(), 'busy');
  store.db.prepare('DELETE FROM runtime_events WHERE id = ?').run('child-tool');
  f.advance(31_000); // Expire the cache without moving the window.
  assert.equal(await firstCell(), 'idle');
});

// Private Store/Core fixtures only: run for working terminal-event queries or
// reduction changes; skip unrelated UI changes. No live runtime/channel starts.

test('launch defaults are retried after missing, stale, or invalid process records', async t => {
  const f = fixture(t);
  const group = 'telegram:g0';
  const identity = f.live.get(group).identity;
  const dir = groupRunDir(group, { ZYLOS_DIR: f.root });
  const saved = { model: 'gemini-helium', effort: null };
  const record = { runId: identity.runId, runtime: 'agy', panePid: 42, paneStart: '123', launchDefault: saved };
  Object.assign(identity, { runtime: 'agy', launchConfig: { runtime: 'agy', mode: 'default' } });
  const snapshot = async () => (await f.service.getSnapshot(undefined, { fresh: true })).rows.find(row => row.sessionGroup === group);
  assert.equal((await snapshot()).launchDefault, null);
  writePaneProcess(dir, { ...record, runId: 'older' });
  assert.equal((await snapshot()).launchDefault, null);
  writePaneProcess(dir, { ...record, runtime: 'claude' });
  assert.equal((await snapshot()).launchDefault, null);
  fs.writeFileSync(path.join(dir, PANE_PROCESS_FILE), '{');
  assert.equal((await snapshot()).launchDefault, null);
  writePaneProcess(dir, record);
  assert.deepEqual((await snapshot()).launchDefault, saved);
  fs.writeFileSync(path.join(dir, PANE_PROCESS_FILE), '{');
  assert.deepEqual((await snapshot()).launchDefault, saved, 'a valid record for this run is cached');
  identity.runId = 'replacement';
  assert.equal((await snapshot()).launchDefault, null, 'a replacement cannot reuse the old cache');
  writePaneProcess(dir, { ...record, runId: 'replacement' });
  assert.deepEqual((await snapshot()).launchDefault, saved);

  identity.runId = 'legacy';
  writePaneProcess(dir, { ...record, runId: 'legacy', launchDefault: undefined });
  assert.equal((await snapshot()).launchDefault, null);
  // Replacing the fixture for the same run makes a second read observable.
  writePaneProcess(dir, { ...record, runId: 'legacy' });
  assert.equal((await snapshot()).launchDefault, null, 'a matching legacy record is cached without a default');
});

test('group detail projects default model state into the header and configuration card', async t => {
  const { runtimeInfoText } = await import('../public/js/wb/detail.js');
  const { configStatus } = await import('../public/js/wb/detail-overview.js');
  const cases = [
    { name: 'unchanged with fallback', observed: 'Gemini 4 Neon (High)', match: false, status: 'mismatch' },
    { name: 'unchanged and applied', observed: 'Gemini Helium', match: true, status: 'applied' },
    { name: 'unchanged without observation', match: null, status: 'unknown' },
    { name: 'unset default without a comparison', unset: true, match: null, status: 'unknown' },
    { name: 'changed and observation matches new default', changed: true, observed: 'Gemini Helium', match: false, status: 'pending', restart: true },
    { name: 'effort changed and observation matches new default', effortChanged: true, observed: 'Gemini Helium', match: false, status: 'pending', restart: true },
    { name: 'changed without observation', changed: true, match: false, status: 'pending', restart: true },
    { name: 'legacy launch still uses observed state', legacy: true, observed: 'Gemini 4 Neon (High)', match: false, status: 'pending', restart: true },
    { name: 'missing override list uses legacy state', overrideError: true, observed: 'Gemini 4 Neon (High)', match: false, status: 'pending', restart: true },
    { name: 'desired runtime differs from running runtime', desiredRuntime: 'claude', observed: 'Gemini 4 Neon (High)', match: false, status: 'pending', restart: true },
    { name: 'single Origin still detects fallback', single: true, observed: 'Gemini 4 Neon (High)', match: false, status: 'mismatch' },
    { name: 'version restart remains independent of mismatch', update: true, observed: 'Gemini 4 Neon (High)', match: false, status: 'mismatch', restart: true },
  ];
  for (const scenario of cases) await t.test(scenario.name, async t => {
    const f = fixture(t, { overrideError: scenario.overrideError, groupKeys: ['telegram:g0'] });
    const group = scenario.single ? null : 'telegram:g0';
    const id = group ?? 'origin';
    const launchConfig = { runtime: 'agy', mode: 'default' };
    const observation = f.live.get('telegram:g0');
    Object.assign(observation.identity, { runtime: 'agy', launchConfig });
    if (scenario.observed) {
      observation.usage = { valid: true, value: { model: scenario.observed, version: '1.6.3' } };
    }
    if (scenario.single) {
      f.setMode('single');
      f.live.set(null, observation);
    }
    if (!scenario.overrideError) {
      f.core.readOverrides = async () => ({ ok: true, data: {
        baseline: { runtime: scenario.desiredRuntime ?? 'agy' }, runtime: [], model: [],
      } });
    }
    fs.mkdirSync(path.join(f.root, '.zylos'));
    fs.writeFileSync(path.join(f.root, '.zylos/config.json'), JSON.stringify(scenario.unset ? {} : { agy_session_model: 'gemini-helium' }));
    if (!scenario.legacy) {
      writePaneProcess(groupRunDir(id, { ZYLOS_DIR: f.root }), {
        ...observation.identity, panePid: 42, paneStart: '123',
        launchDefault: { model: scenario.unset ? null : scenario.changed ? 'gemini-4-neon' : 'gemini-helium',
          effort: scenario.effortChanged ? 'high' : null },
      });
    }
    const api = createGroupsApi({ workbench: f.service,
      getRuntimeInfo: row => groupRuntimeInfo(row, { zylosDir: f.root,
        runtimeVersionRecord: () => ({ installed: scenario.update ? '1.6.4' : '1.6.3', update: null }),
      }) });
    const detail = await api.detail(id);
    assert.equal(detail.runtimeInfo.modelMatches, scenario.match);
    assert.equal(detail.runtimeInfo.modelMismatch, scenario.status === 'mismatch');
    assert.equal(detail.runtimeInfo.pendingRestart, scenario.restart === true);
    assert.equal(runtimeInfoText(detail.runtimeInfo).includes('wb.detail.pendingRestart'), scenario.restart === true);
    assert.equal(configStatus(detail), scenario.status);
    const list = await api.list();
    assert.equal(Object.hasOwn(list.items.find(item => item.id === id), 'launchDefault'), false);
  });
});

// Per-session engine credentials through the real snapshot into the waiting reason, the list flags and
// the pending restart. Run for credential health or expected-credential changes. Injected Core reads, private
// runner root; no DB, processes or sockets.
test('each session waits on its own credential and pending restarts compare the expected credential', async t => {
  const B = 'bbbbbbbbbbbb', X = 'xxxxxxxxxxxx', Y = 'yyyyyyyyyyyy', Z = 'zzzzzzzzzzzz', GONE = 'gggggggggggg';
  const meta = { [B]: { runtime: 'claude', name: 'Team B' }, [X]: { runtime: 'claude', name: 'Group X' },
    [Y]: { runtime: 'claude', name: 'Default Y' }, [Z]: { runtime: 'codex', name: 'Codex Z' } };
  let metaFails = false;
  const keys = ['telegram:run-b', 'telegram:run-old', 'telegram:run-plain', 'telegram:start-b', 'telegram:off-x', 'telegram:off-y',
    'telegram:off-gone', 'telegram:run-unread'];
  let overrides;
  const f = fixture(t, { groupKeys: keys, statusConfig: () => ({ state: 'ok', config: { default_credentials: overrides.defaultCredentials ?? {} } }),
    readCredentialMeta: async () => {
    if (metaFails) throw new Error('store unreadable');
    return id => { if (!meta[id]) throw Object.assign(new Error('gone'), { code: 'CREDENTIAL_NOT_FOUND' }); return meta[id]; };
  } });
  const claude = credential => ({ runtime: 'claude', mode: 'default', ...(credential && { credential }) });
  const running = launchConfig => ({ identity: { present: true, ready: true, runtime: 'claude', runId: 'run-' + Math.random(),
    createdAt: f.now() / 1000 - 10, launchConfig }, status: { valid: true, sampledAt: f.now(), value: { state: 'busy' } }, usage: { valid: false } });
  f.live.set('telegram:run-b', running(claude(B)));
  f.live.set('telegram:run-old', running(claude()));
  f.live.set('telegram:run-plain', running(claude()));
  f.live.set('telegram:start-b', { identity: { present: true, ready: false, runtime: 'claude', runId: 'run-start', createdAt: f.now() / 1000 - 1 },
    target: { present: true, ready: false, runtime: 'claude', launchConfig: claude(B) }, status: { valid: false, reason: 'not_ready' }, usage: { valid: false } });
  for (const key of ['telegram:off-x', 'telegram:off-y', 'telegram:off-gone']) f.live.delete(key);
  const unread = running(claude());
  delete unread.identity.launchConfig;
  f.live.set('telegram:run-unread', unread);
  overrides = { baseline: { runtime: 'claude' }, runtime: [], model: [],
    credential: [{ sessionGroup: 'telegram:off-x', runtime: 'claude', credentialId: X }, { sessionGroup: 'telegram:off-x', runtime: 'codex', credentialId: Z },
      { sessionGroup: 'telegram:run-old', runtime: 'claude', credentialId: B }, { sessionGroup: 'telegram:off-gone', runtime: 'claude', credentialId: GONE },
      { sessionGroup: 'telegram:run-plain', runtime: 'claude', credentialId: 'builtin' }],
    defaultCredentials: { claude: Y, codex: Z } };
  f.core.readOverrides = async () => ({ ok: true, readAt: f.now(), data: overrides });
  // Readable, empty pool: a healthy offline session falls through to no_rule rather than an unreadable pool.
  f.c4Reader.listSlotOccupancy = () => [];
  f.core.groupQueues = async () => ({ ok: true, readAt: f.now(), data: { globalFence: null, groups: keys.map(sessionGroup => ({ sessionGroup,
    pending: { count: 1, oldestAt: f.now() / 1000 - 5, head: null }, running: { count: 0 }, fence: null })) } });
  let health = {};
  const healthReads = [];
  f.reader.readRuntimeHealth = async (runtime, credential) => {
    healthReads.push(runtime + '.' + credential);
    const value = health[runtime + '.' + credential];
    return value ? { health: value, cooldownUntil: value === 'rate_limited' ? Math.floor(f.now() / 1000) + 600 : 0 } : { missing: true };
  };
  const read = async () => {
    f.advance(60000);
    const api = createGroupsApi({ workbench: f.service });
    const list = (await api.list()).items.concat((await api.list(new URLSearchParams('side=offline'))).items);
    const out = {};
    for (const key of keys) {
      const detail = await api.detail(key);
      const item = list.find(item => item.id === key);
      out[key] = { wait: detail.wait, blocked: item?.flags?.blocked ?? null, desired: detail.desired, detail, item };
    }
    return out;
  };
  const verdict = ({ wait, blocked }) => {
    // The waiting reason and the list flag read the same target, so they agree on the cause and the credential.
    const waits = { auth_wait: 'auth_failed', rate_wait: 'rate_limited' };
    assert.equal(blocked?.reason ?? null, waits[wait?.kind] ?? null);
    if (blocked) assert.deepEqual([blocked.runtime, blocked.credential, blocked.credentialName], [wait.runtime, wait.credential, wait.credentialName]);
    return wait?.kind === 'unknown' ? 'unknown:' + wait.reason : waits[wait?.kind] ? wait.kind + ':' + wait.credential : 'other';
  };

  health = { 'claude.builtin': 'auth_failed', ['claude.' + B]: 'ok', ['claude.' + X]: 'ok', ['claude.' + Y]: 'ok' };
  let rows = await read();
  assert.deepEqual(Object.fromEntries(keys.map(key => [key, verdict(rows[key])])), {
    'telegram:run-b': 'other', 'telegram:run-old': 'auth_wait:builtin', 'telegram:run-plain': 'auth_wait:builtin', 'telegram:start-b': 'other', 'telegram:off-x': 'unknown:no_rule',
    'telegram:off-y': 'unknown:no_rule', 'telegram:off-gone': 'unknown:credential_target_unknown', 'telegram:run-unread': 'unknown:launch_config_unreadable' });
  assert.equal(rows['telegram:run-old'].wait.credentialName, null);
  assert.equal(healthReads.some(key => key.endsWith('.' + GONE)), false);

  health = { 'claude.builtin': 'ok', ['claude.' + B]: 'auth_failed', ['claude.' + X]: 'rate_limited', ['claude.' + Y]: 'auth_failed' };
  rows = await read();
  assert.deepEqual(Object.fromEntries(keys.map(key => [key, verdict(rows[key])])), {
    'telegram:run-b': 'auth_wait:' + B, 'telegram:run-old': 'other', 'telegram:run-plain': 'other', 'telegram:start-b': 'auth_wait:' + B, 'telegram:off-x': 'rate_wait:' + X,
    'telegram:off-y': 'auth_wait:' + Y, 'telegram:off-gone': 'unknown:credential_target_unknown', 'telegram:run-unread': 'unknown:launch_config_unreadable' });
  assert.equal(rows['telegram:off-x'].wait.credentialName, 'Group X');
  // Core's status reads each engine at its default credential through the snapshot's callback: Y is failing here.
  assert.equal((await f.service.getSnapshot()).instance.runtimeHealth.claude.health, 'auth_failed');
  assert.equal(rows['telegram:off-x'].blocked.recoveryAt, new Date((Math.floor(f.now() / 1000) + 600) * 1000).toISOString());

  // Expected credential: the group setting before the engine default before the built-in login, per engine; a gone
  // reference is unknown, not built-in or the default.
  const desired = key => [rows[key].desired.credential, rows[key].desired.credentialSource, rows[key].desired.credentialName];
  assert.deepEqual(desired('telegram:off-x'), [X, 'group', 'Group X']);
  assert.deepEqual(desired('telegram:off-y'), [Y, 'default', 'Default Y']);
  assert.deepEqual(desired('telegram:off-gone'), [null, null, null]);
  assert.deepEqual(desired('telegram:run-b'), [Y, 'default', 'Default Y']);
  assert.deepEqual(desired('telegram:run-plain'), ['builtin', 'group', null]);
  // A run without a credential field ran on the built-in login: run-old expects B, so a restart is pending although
  // the model is unchanged. run-b runs B but expects Y from the default.
  const { configStatus } = await import('../public/js/wb/detail-overview.js');
  const pending = row => configStatus(row) === 'pending';
  assert.equal(pending(rows['telegram:run-old'].detail), true);
  assert.equal(pending(rows['telegram:run-b'].detail), true);
  const info = row => groupRuntimeInfo(row, { zylosDir: f.root, runtimeVersionRecord: () => ({ installed: null, update: null }) });
  assert.equal(info(rows['telegram:run-old'].detail).pendingRestart, true);
  // A run without a credential field that is expected on the built-in login has nothing pending.
  assert.equal(pending(rows['telegram:run-plain'].detail), false);
  assert.equal(info(rows['telegram:run-plain'].detail).pendingRestart, false);

  // The default moves to the credential run-b already runs on, and run-old's setting points at a gone credential: no
  // credential restart is pending for either.
  overrides = { ...overrides, credential: overrides.credential.map(row => row.sessionGroup === 'telegram:run-old' ? { ...row, credentialId: GONE } : row),
    defaultCredentials: { claude: B, codex: Z } };
  rows = await read();
  for (const key of ['telegram:run-b', 'telegram:run-old']) {
    assert.equal(pending(rows[key].detail), false, key);
    assert.equal(info(rows[key].detail).pendingRestart, false, key);
  }
  assert.equal(rows['telegram:run-old'].desired.credential, null);

  // An unknown expected credential still lets a model difference count.
  overrides = { ...overrides, model: [{ sessionGroup: 'telegram:run-old', runtime: 'claude', model: 'claude-opus-x', effort: 'high' }] };
  rows = await read();
  assert.equal(pending(rows['telegram:run-old'].detail), true);

  // Unreadable credential settings or store: every expected credential is unknown, and nothing waits on a guess.
  metaFails = true;
  rows = await read();
  assert.deepEqual(keys.filter(key => key.includes('off-')).map(key => rows[key].desired.credential), [null, null, null]);
  assert.deepEqual(verdict(rows['telegram:off-x']), 'unknown:credential_target_unknown');
  assert.equal(rows['telegram:run-b'].wait.credential, B);
  metaFails = false;
  const readableOverrides = overrides;
  overrides = { ...overrides, credential: null, defaultCredentials: null };
  rows = await read();
  assert.deepEqual(keys.map(key => rows[key].desired.credential), keys.map(() => null));
  assert.equal(pending(rows['telegram:run-b'].detail), false);

  // An idle session still reports its own credential health, even when the engine default is healthy.
  overrides = { ...readableOverrides, defaultCredentials: { claude: Y, codex: Z } };
  health['claude.' + Y] = 'ok';
  f.live.get('telegram:run-b').status.value.state = 'idle';
  f.core.groupQueues = async () => ({ ok: true, readAt: f.now(), data: { globalFence: null, groups: [] } });
  rows = await read();
  assert.equal((await f.service.getSnapshot()).instance.runtimeHealth.claude.health, 'ok');
  const idle = rows['telegram:run-b'];
  assert.equal(idle.item.state.kind, 'idle');
  assert.equal(idle.wait, null);
  assert.equal(idle.blocked, null);
  assert.equal(idle.item.health, 'auth_failed');
  assert.equal(idle.detail.health, 'auth_failed');
  const offline = rows['telegram:off-x'];
  assert.equal(offline.item.health, 'rate_limited');
  assert.equal(offline.detail.health, 'rate_limited');
});

// #2459: list items carry no presence, launchConfig or desired, so the board cannot tell that a running group will
// change model on restart. The board row shows no pending note for any row, including the located row the board
// builds from the group detail; the pending state stays on the detail configuration card.
test('board rows show no pending note while the detail keeps the pending configuration', async t => {
  const { renderRow } = await import('../public/js/wb/board.js');
  const { configStatus } = await import('../public/js/wb/detail-overview.js');
  const { createDocument } = await import('./fixtures/workbench-dom.js');
  const f = fixture(t, { groupKeys: ['telegram:g0'] });
  Object.assign(f.live.get('telegram:g0').identity, { runtime: 'agy', launchConfig: { runtime: 'agy', mode: 'default' } });
  f.core.readOverrides = async () => ({ ok: true, data: { baseline: { runtime: 'claude' }, runtime: [], model: [] } });
  const api = createGroupsApi({ workbench: f.service });
  const detail = await api.detail('telegram:g0');
  assert.equal(configStatus(detail), 'pending', 'the detail still reports the change that waits for a restart');
  const listRow = (await api.list()).items.find(item => item.id === 'telegram:g0');
  for (const [name, row] of [['list row', listRow], ['located row from detail', detail]]) {
    const node = renderRow({ ...row, sessionGroup: 'telegram:g0' }, { document: createDocument(), level: 'technical' });
    assert.ok(node.querySelectorAll('.wb-model').length === 1, `${name}: the model cell is rendered`);
    assert.equal(node.querySelectorAll('.wb-pend').length, 0, `${name}: no pending note`);
    assert.equal(node.textContent.includes('wb.pending'), false, `${name}: no pending text`);
  }
});
