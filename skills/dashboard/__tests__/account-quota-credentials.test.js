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

// Module tests over the real Dashboard observation and snapshot projection
// with the real Claude quota adapter reading fixture files. Only tmux observation and
// status collection are injected. The fixture root is private and removed afterwards;
// no tmux, PM2, database or network is used.

const A = 'cred0000000a', B = 'cred0000000b';
const NOW = 1_900_000_000_000;
const RESETS = Math.floor(NOW / 1000) + 86400;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-credentials-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ZYLOS_DIR: root }, mode = 'multi', clock = NOW;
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
  const run = (group, { credential, percent, capturedAt }) => {
    const runId = 'run-' + group + '-' + percent, sessionId = 'session-' + group;
    const zylos = { v: 1, runId, capturedAt, ...(credential ? { credential } : {}) };
    const dir = groupRunDir(group, env);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'statusline.json');
    fs.writeFileSync(file, JSON.stringify({ session_id: sessionId, zylos,
      rate_limits: { seven_day: { used_percentage: percent, resets_at: RESETS } } }));
    fs.utimesSync(file, capturedAt / 1000, capturedAt / 1000);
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
  return { root, observations, loadCoreModule, writeMeta, writeDefaults, run, now: () => clock };
}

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

// The top bar shows the engine's default credential; the Origin card shows the credential Origin runs.
test('the overview quota follows the default credential and the Origin card follows the running credential', async t => {
  const f = fixture(t);
  f.writeMeta(A, { updatedAt: NOW - 600000, rev: 'aaaaaaaaaaaaaaaa' });
  f.writeMeta(B, { updatedAt: NOW - 600000, rev: 'bbbbbbbbbbbbbbbb' });
  f.writeDefaults({ claude: B });
  f.run('origin', { credential: A, percent: 30, capturedAt: NOW - 5000 });
  f.run('telegram:b', { credential: B, percent: 70, capturedAt: NOW - 1000 });
  // The built-in sample is the newest: selecting by engine alone would show it in both places.
  f.run('telegram:builtin', { percent: 90, capturedAt: NOW - 500 });
  const service = snapshotService(f);
  assert.equal((await service.getSnapshot(f.now(), { fresh: true })).instance.accounts.claude.used_percentage, 70);
  const state = new CoreState({ zylosDir: f.root, sessionObservations: f.observations,
    accountUsageCache: new AccountUsageCache({ now: f.now }) });
  await state.refresh({ fresh: true });
  assert.equal(state.accountUsage.seven_day.used_percentage, 30);
});
