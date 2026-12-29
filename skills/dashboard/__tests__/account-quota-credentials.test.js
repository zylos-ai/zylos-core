import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadCoreModule as realLoadCoreModule } from '../src/lib/core-modules.js';
import { createSessionObservations } from '../src/lib/session-observations.js';
import { createGroupSnapshot } from '../src/lib/workbench/group-snapshot.js';
import { CoreState } from '../src/lib/core-state.js';
import { AccountUsageCache } from '../src/lib/account-usage-cache.js';
import { groupRunDir } from '../../../cli/lib/session-group-paths.js';

// Module tests over the real Dashboard observation, cache and snapshot projection
// with the real Claude quota adapter reading fixture files. Only tmux observation and
// status collection are injected. The fixture root is private and removed afterwards;
// no tmux, PM2, database or network is used.

const A = 'cred0000000a', B = 'cred0000000b';
const NOW = 1_900_000_000_000;
const RESETS = Math.floor(NOW / 1000) + 86400;

function fixture(t, { mode = 'multi' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-credentials-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ZYLOS_DIR: root };
  let clock = NOW;
  const live = new Map();
  const writeMeta = (id, { updatedAt, rev }) => {
    const dir = path.join(root, '.zylos', 'credentials', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ v: 1, id, runtime: 'claude', name: id, kind: 'api_key',
      baseUrl: null, account: null, last4: null, rev, createdAt: new Date(updatedAt).toISOString(), updatedAt: new Date(updatedAt).toISOString() }));
  };
  const writeDefaults = defaults => {
    fs.mkdirSync(path.join(root, '.zylos'), { recursive: true });
    fs.writeFileSync(path.join(root, '.zylos', 'config.json'), JSON.stringify({ session_mode: mode, default_credentials: defaults }));
  };
  /** A running group whose statusline sample carries the weekly percentage and the producing credential. */
  const run = (group, { credential, percent, capturedAt, mtime = capturedAt ?? clock }) => {
    const runId = 'run-' + group + '-' + percent, sessionId = 'session-' + group;
    const zylos = { v: 1, runId, ...(capturedAt === undefined ? {} : { capturedAt }), ...(credential ? { credential } : {}) };
    const dir = groupRunDir(group, env);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'statusline.json');
    fs.writeFileSync(file, JSON.stringify({ session_id: sessionId, zylos,
      rate_limits: { seven_day: { used_percentage: percent, resets_at: RESETS } } }));
    fs.utimesSync(file, mtime / 1000, mtime / 1000);
    live.set(group, { present: true, ready: true, runtime: 'claude', runId, sessionId, createdAt: 1,
      launchConfig: { runtime: 'claude', mode: 'default', ...(credential ? { credential } : {}) } });
  };
  const loadCoreModule = async name => {
    if (name === 'config.js') return { readSessionMode: () => ({ mode }) };
    if (name === 'status-view.js') return { collectStatus: () => { throw new Error('status is not under test'); } };
    if (name === 'session-state-reader.js') return {
      readRuntimeHealth: async () => ({ missing: true }),
      async readSessionStates(groups, { sampleTarget }) {
        const entries = [...new Set([...groups, ...live.keys()])].map(group => [group, live.get(group) ?? { present: false }]);
        return new Map(await Promise.all(entries.map(async ([group, identity]) => [group, { identity,
          status: { valid: true, reason: null, value: { state: 'idle' }, sampledAt: clock }, usage: { valid: false }, sampled: await sampleTarget(group, identity) }])));
      },
    };
    return realLoadCoreModule(name);
  };
  const observations = createSessionObservations({ zylosDir: root, loadCoreModule, now: () => clock });
  // Count finished Claude account scans (a snapshot also scans the other engines) and
  // optionally hold a finished scan before it returns.
  const scan = observations.reader.readAccountUsageSnapshot;
  let scans = 0, gate = null;
  observations.reader.readAccountUsageSnapshot = async runtime => {
    const value = await scan(runtime);
    if (runtime === 'claude') scans++;
    await gate?.promise;
    return value;
  };
  return { root, env, live, observations, loadCoreModule, writeMeta, writeDefaults, run,
    now: () => clock, advance: ms => { clock += ms; }, scans: () => scans,
    holdScans() { let release; gate = { promise: new Promise(resolve => { release = resolve; }) };
      return () => { gate = null; release(); }; } };
}

// Recorded selections wrap the sample value; live selections are the value itself.
const percentOf = record => (record?.value ?? record)?.seven_day?.used_percentage ?? null;

// A credential's samples recorded before its replacement time never count.
test('dashboard account snapshot drops samples recorded before the credential was replaced', async t => {
  const f = fixture(t);
  const replacedAt = NOW - 60000;
  f.writeMeta(A, { updatedAt: replacedAt, rev: '0123456789abcdef' });
  // Old-account samples whose files were rewritten after the replacement: mtime must not stand in for the sample time.
  f.run('telegram:old', { credential: A, percent: 81, capturedAt: replacedAt - 1, mtime: replacedAt + 1000 });
  f.run('telegram:untimed', { credential: A, percent: 82, mtime: replacedAt + 1000 });
  // The same old time is still valid for the built-in login, which has no replacement time.
  f.run('telegram:builtin', { percent: 17, capturedAt: replacedAt - 1 });
  await f.observations.get({ fresh: true });
  const { reader } = f.observations;
  for (const allowRecorded of [false, true]) {
    assert.equal(await reader.readAccountUsage('claude', { allowRecorded, credential: A }), null);
    assert.equal(percentOf(await reader.readAccountUsage('claude', { allowRecorded })), 17);
  }
  // A sample recorded at the replacement time counts, so the filter is not dropping everything.
  f.run('telegram:new', { credential: A, percent: 40, capturedAt: replacedAt });
  await f.observations.get({ fresh: true });
  assert.equal(percentOf(await reader.readAccountUsage('claude', { credential: A })), 40);
  assert.equal(percentOf(await reader.readAccountUsage('claude', { allowRecorded: true, credential: A })), 40);
  // An unreadable version is not treated as "never replaced".
  fs.writeFileSync(path.join(f.root, '.zylos', 'credentials', A, 'meta.json'), '{');
  assert.equal(await reader.readAccountUsage('claude', { credential: A }), null);
  assert.equal(await reader.readAccountUsage('claude', { allowRecorded: true, credential: A }), null);
});

function snapshotService(f) {
  const store = { latestEventByType: () => null, queryEvents: () => [] };
  const core = {
    groups: async () => ({ ok: true, readAt: f.now(), data: { groups: [], hasOlder: false } }),
    groupQueues: async () => ({ ok: true, readAt: f.now(), data: { groups: [], globalFence: null } }),
    readOverrides: async () => ({ ok: true, readAt: f.now(), data: { baseline: { runtime: 'claude' }, runtime: [], model: [] } }),
  };
  return createGroupSnapshot({ zylosDir: f.root, store, core, c4Reader: { getInboundTimes: () => [], getGroupSortMessages: () => new Map() },
    now: f.now, sessionObservations: f.observations, loadCoreModule: f.loadCoreModule, readChannels: () => [] });
}

// The top bar shows the engine's default credential and follows a default change at once.
test('the overview quota follows the default credential and the Origin card follows the running credential', async t => {
  const f = fixture(t);
  f.writeMeta(A, { updatedAt: NOW - 600000, rev: 'aaaaaaaaaaaaaaaa' });
  f.writeMeta(B, { updatedAt: NOW - 600000, rev: 'bbbbbbbbbbbbbbbb' });
  f.writeDefaults({ claude: A });
  f.run('origin', { credential: A, percent: 30, capturedAt: NOW - 5000 });
  // B's sample is newer: selecting by engine alone would show it.
  f.run('telegram:b', { credential: B, percent: 70, capturedAt: NOW - 1000 });
  f.run('telegram:builtin', { percent: 90, capturedAt: NOW - 500 });
  const service = snapshotService(f);
  assert.equal((await service.getSnapshot(f.now(), { fresh: true })).instance.accounts.claude.used_percentage, 30);
  // Within the 30-second account cache, a default change applies to the next snapshot.
  f.writeDefaults({ claude: B });
  f.advance(5000);
  const scans = f.scans();
  assert.equal((await service.getSnapshot(f.now())).instance.accounts.claude.used_percentage, 70);
  f.writeDefaults({});
  f.advance(5000);
  assert.equal((await service.getSnapshot(f.now())).instance.accounts.claude.used_percentage, 90);
  assert.equal(f.scans(), scans, 'a default change reuses the cached per-credential records');
  // An unreadable configuration names no default, so the top bar shows no credential's quota.
  fs.writeFileSync(path.join(f.root, '.zylos', 'config.json'), '{ not json');
  f.advance(5000);
  const unreadable = await service.getSnapshot(f.now());
  assert.equal(unreadable.instance.accounts.claude, null);
  assert.equal(unreadable.sources.accounts.claude.ok, false);
  f.writeDefaults({});

  // Origin still runs A, so its card keeps A's quota whatever the default is.
  const state = new CoreState({ zylosDir: f.root, sessionObservations: f.observations,
    accountUsageCache: new AccountUsageCache({ now: f.now }) });
  await state.refresh({ fresh: true });
  assert.equal(state.accountUsage.seven_day.used_percentage, 30);
  // An Origin run whose credential cannot be read shows no quota rather than another credential's.
  f.live.get('origin').launchConfig = { runtime: 'claude', mode: 'default', credential: 'Not A Valid Id' };
  await state.refresh({ fresh: true });
  assert.equal(state.accountUsage, null);
});

// After a replacement, both account caches drop a replaced credential's quota after the
// whole-snapshot reuse window, including a build that started before the replacement.
test('a replaced credential stops showing its old quota once the snapshot reuse window passes', async t => {
  const f = fixture(t);
  f.writeMeta(A, { updatedAt: NOW - 600000, rev: 'aaaaaaaaaaaaaaaa' });
  f.writeDefaults({ claude: A });
  f.run('telegram:a', { credential: A, percent: 30, capturedAt: NOW - 5000 });
  const service = snapshotService(f);
  const cache = new AccountUsageCache({ now: f.now });
  const { reader } = f.observations;
  assert.equal((await service.getSnapshot(f.now(), { fresh: true })).instance.accounts.claude.used_percentage, 30);
  assert.equal(percentOf(await cache.read('claude', { allowRecorded: true, credential: A }, reader)), 30);

  // After the account TTL a snapshot build and a cache read both scan; each reads the credential
  // versions, then the credential is replaced before the scans finish.
  f.advance(31000);
  const scans = f.scans();
  const release = f.holdScans();
  const before = service.getSnapshot(f.now());
  const cachedBefore = cache.read('claude', { allowRecorded: true, credential: A }, reader);
  for (let waited = 0; waited < 5000 && f.scans() < scans + 2; waited += 5) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(f.scans(), scans + 2);
  f.writeMeta(A, { updatedAt: f.now(), rev: 'cccccccccccccccc' });
  // A request after the replacement may join the old build; its value is not asserted.
  const joined = service.getSnapshot(f.now());
  release();
  await Promise.all([before, cachedBefore, joined]);

  // Once the in-flight work ends and the short snapshot TTL passes, neither cache returns the old quota.
  f.advance(5000);
  assert.equal((await service.getSnapshot(f.now())).instance.accounts.claude, null);
  assert.equal(await cache.read('claude', { allowRecorded: true, credential: A }, reader), null);
  // A sample the new account records after the replacement is shown once the caches expire.
  f.run('telegram:a', { credential: A, percent: 12, capturedAt: f.now() });
  f.advance(31000);
  assert.equal((await service.getSnapshot(f.now())).instance.accounts.claude.used_percentage, 12);
  assert.equal(percentOf(await cache.read('claude', { allowRecorded: true, credential: A }, reader)), 12);
});
