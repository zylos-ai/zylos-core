import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  DEFAULT_TOTAL_BUDGET_MS,
  contentShardBackstopMs,
  hookTimeoutSeconds,
  readyWindowMs,
  shardBackstopMs,
  startPromptBackstopMs,
} from '../startup-clock.js';
import { findLaunchSessionStart } from '../../../../cli/lib/event-log.js';
import { getRuntime } from '../../../../cli/lib/runtime/index.js';
import { readyWindowForRuntime } from '../../../comm-bridge/scripts/router/ready-window.js';
import { runSessionStartShard } from '../session-start-orchestrator.js';
import { SIDE_EFFECT_NAMES } from '../shard-registry.js';

const linkMs = 1000;

test('every shard backstop derives from the ladder, with the 17 s floor', () => {
  assert.equal(contentShardBackstopMs(0, { linkMs }), DEFAULT_TOTAL_BUDGET_MS);
  assert.equal(contentShardBackstopMs(10, { linkMs }), DEFAULT_TOTAL_BUDGET_MS);
  assert.equal(contentShardBackstopMs(12, { linkMs }), 12_000 + 5_500 + 1_000);
  assert.equal(contentShardBackstopMs(20, { linkMs: 2000 }), 40_000 + 5_500 + 1_000);
  assert.equal(startPromptBackstopMs(16, { linkMs }), 20_000);
  assert.equal(startPromptBackstopMs(30, { linkMs }), 34_000);
  assert.equal(shardBackstopMs({ kind: 'content', chainIndex: 14 }, { linkMs }), 20_500);
  assert.equal(shardBackstopMs({ kind: 'side-effect', startPrompt: true, chainLength: 16 }, { linkMs }), 20_000);
  assert.equal(shardBackstopMs({ kind: 'side-effect' }, { linkMs }), DEFAULT_TOTAL_BUDGET_MS);
});

test('a runtime hook timeout sits above the backstop plus the exit grace', () => {
  assert.equal(hookTimeoutSeconds(20_000), 23);
  assert.equal(hookTimeoutSeconds(20_500), 24);
});

test('READY window: start-prompt backstop + grace, or a whole-chain budget + grace', () => {
  assert.equal(readyWindowMs(24, { linkMs }), 28_000 + 2_000);
  assert.equal(readyWindowMs(4, { linkMs }), 17_000 + 2_000);
  assert.equal(readyWindowMs(24, { linkMs, wholeChainBudgetMs: 55_000 }), 57_000);
});

test('the router window per runtime: Antigravity uses its adapter whole-chain budget, Claude the chain', async () => {
  const chainBuilder = () => ({ chain: Array.from({ length: 24 }, (_, chainIndex) => ({ chainIndex })) });
  const env = { ZYLOS_DIR: os.tmpdir() };
  const findRuntime = name => getRuntime(name);
  assert.equal((await getRuntime('agy')).hooks.sessionStartBudgetMs, 55_000);
  assert.equal(await readyWindowForRuntime('agy', { env, findRuntime, chainBuilder }), 57_000);
  assert.equal(await readyWindowForRuntime('claude', { env, findRuntime, chainBuilder }), 30_000);
  assert.equal(await readyWindowForRuntime('codex', { env, findRuntime, chainBuilder }), 30_000);
});

test('the removed link override cannot alter shard waits, hook timeouts or router deadlines', async t => {
  // Assemble the legacy key so the retired name stays absent from the repository.
  const legacyKey = ['ZYLOS_SHARD', 'T_LINK_MS'].join('_');
  const previous = process.env[legacyKey];
  const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixed-shard-link-'));
  process.env[legacyKey] = '3000';
  t.after(() => {
    if (previous === undefined) delete process.env[legacyKey];
    else process.env[legacyKey] = previous;
    fs.rmSync(tmpdir, { recursive: true, force: true });
  });

  const chain = Array.from({ length: 24 }, (_, index) => ({ name: `shard-${index}` }));
  const name = SIDE_EFFECT_NAMES.startPrompt;
  let shardWaitMs;
  await runSessionStartShard(name, { session_id: 'fixed-link', source: 'startup' }, {
    tmpdir,
    resolveShardImpl: () => ({ kind: 'side-effect', name, chain }),
    waitForFlagImpl: async (_sessionId, _shardName, { deadlineMs }) => {
      shardWaitMs = deadlineMs;
      return { ok: true, waitedMs: 0 };
    },
    actions: { startupPrompt: async () => {} },
  });
  const routerWindowMs = await readyWindowForRuntime(null, { chainBuilder: () => ({ chain }) });
  assert.deepEqual({
    shardWaitMs,
    hookTimeoutSeconds: hookTimeoutSeconds(startPromptBackstopMs(chain.length)),
    routerWindowMs,
  }, {
    shardWaitMs: 24_000,
    hookTimeoutSeconds: 31,
    routerWindowMs: 30_000,
  });
});

test('findLaunchSessionStart: earliest launch row of this run, ignoring subagents, other runs and rows before the launch', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-session-start-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'events.jsonl');
  const rows = [
    { ts: 500, event: 'session_start', run_id: 'r1' }, // before the launch: an earlier activation
    { ts: 1_000, event: 'prompt', run_id: 'r0' },
    { ts: 1_200, event: 'session_start', run_id: 'r1', agent_id: 'sub' },
    { ts: 1_300, event: 'session_start', run_id: 'r2' },
    { ts: 1_500, event: 'session_start', run_id: 'r1' },
    { ts: 1_600, event: 'pre_tool', run_id: 'r1' },
    { ts: 9_000, event: 'session_start', run_id: 'r1' }, // later compact
  ];
  fs.writeFileSync(file, rows.map(row => JSON.stringify({ v: 1, ...row })).join('\n') + '\n{"v":1,"ts":');
  assert.equal(findLaunchSessionStart(file, { runId: 'r1', notBefore: 1_000 }), 1_500);
  assert.equal(findLaunchSessionStart(file, { runId: 'r2', notBefore: 1_000 }), 1_300);
  assert.equal(findLaunchSessionStart(file, { runId: 'r3', notBefore: 1_000 }), null);
  assert.equal(findLaunchSessionStart(path.join(dir, 'missing.jsonl'), { runId: 'r1' }), null);
});
