import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  DEFAULT_TOTAL_BUDGET_MS,
  EXIT_CRITICAL_GRACE_MS,
  SHARD_BACKSTOP_MARGIN_MS,
  STARTUP_PROMPT_BUDGET_MS,
  contentShardBackstopMs,
  contentShardDeadlinesMs,
  hookTimeoutSeconds,
  readyWindowMs,
  shardBackstopMs,
  startPromptBackstopMs,
  startPromptWaitMs,
} from '../startup-clock.js';
import { findLaunchSessionStart } from '../../../../cli/lib/event-log.js';
import { getRuntime } from '../../../../cli/lib/runtime/index.js';
import { readyWindowForRuntime } from '../../../comm-bridge/scripts/router/ready-window.js';

const linkMs = 1000;

test('generated hook deadlines and the READY window cover chains of 1 through 20 content shards', () => {
  const options = { linkMs };
  for (let length = 1; length <= 20; length++) {
    const waitMs = startPromptWaitMs(length, options);
    const startPromptBackstop = startPromptBackstopMs(length, options);
    const readyWindow = readyWindowMs(length, options);
    const tail = contentShardDeadlinesMs(length, length - 1, { ...options, fixedBoundaries: Math.min(4, length - 1) });
    assert.ok(tail.computeMs > 0);
    assert.equal(tail.resultMs, Math.max(tail.computeMs + length * 250, 16_000));
    assert.equal(waitMs, tail.gateMs + 250);
    assert.equal(readyWindow, startPromptBackstop + EXIT_CRITICAL_GRACE_MS);
    assert.ok(startPromptBackstop >= waitMs + STARTUP_PROMPT_BUDGET_MS + SHARD_BACKSTOP_MARGIN_MS);
    if (length >= 5) {
      const middle = contentShardDeadlinesMs(length, 2, { ...options, fixedBoundaries: 2 });
      const conversations = contentShardDeadlinesMs(length, length - 2, { ...options, fixedBoundaries: 3 });
      assert.equal(conversations.gateMs - middle.gateMs, (length - 4) * 500 + SHARD_BACKSTOP_MARGIN_MS);
    }
    for (let index = 0; index < length; index++) {
      const slot = { kind: 'content', before: index, chainLength: length };
      const deadlines = contentShardDeadlinesMs(length, index, options);
      const backstop = contentShardBackstopMs(length, index, options);
      assert.equal(deadlines.resultMs, tail.resultMs);
      assert.equal(deadlines.gateMs, deadlines.resultMs + index * 500);
      assert.equal(backstop, Math.max(DEFAULT_TOTAL_BUDGET_MS, deadlines.gateMs + SHARD_BACKSTOP_MARGIN_MS));
      assert.equal(shardBackstopMs(slot, options), backstop);
      assert.ok(readyWindow >= backstop + EXIT_CRITICAL_GRACE_MS);
    }
  }
  assert.equal(shardBackstopMs({ kind: 'side-effect' }, options), DEFAULT_TOTAL_BUDGET_MS);
});

test('each boundary gate is later than every predecessor backstop for 6 through 20 shards', () => {
  for (let length = 6; length <= 20; length++) {
    const stages = [
      { before: 0, fixedBoundaries: 0 },
      { before: 1, fixedBoundaries: 1 },
      { before: 2, fixedBoundaries: 2 },
      { before: length - 2, fixedBoundaries: 3 },
      { before: length - 1, fixedBoundaries: 4 },
    ];
    for (let index = 1; index < stages.length; index++) {
      const predecessor = stages[index - 1];
      const successor = stages[index];
      const backstop = contentShardBackstopMs(length, predecessor.before, predecessor);
      const { gateMs } = contentShardDeadlinesMs(length, successor.before, successor);
      const successorBackstop = contentShardBackstopMs(length, successor.before, successor);
      assert.equal(successorBackstop, gateMs + SHARD_BACKSTOP_MARGIN_MS);
      assert.ok(successorBackstop - backstop >= 1500);
      assert.ok(gateMs > backstop, `N=${length} boundary ${index}: gate ${gateMs} <= backstop ${backstop}`);
    }
  }
});

test('the default six-shard chain keeps the earlier backstop ahead of the next gate', () => {
  assert.deepEqual(contentShardDeadlinesMs(6, 0), {
    computeMs: 10_500, resultMs: 16_000, gateMs: 16_000,
  });
  assert.equal(contentShardBackstopMs(6, 0), 17_000);
  assert.equal(contentShardDeadlinesMs(6, 1, { fixedBoundaries: 1 }).gateMs, 17_500);
  assert.equal(contentShardBackstopMs(6, 1, { fixedBoundaries: 1 }), 18_500);
  assert.equal(readyWindowMs(6), 28_750);
});

test('the ten-shard chain uses the agreed compute and READY windows', () => {
  const options = { linkMs };
  assert.deepEqual(contentShardDeadlinesMs(10, 9, { ...options, fixedBoundaries: 4 }), {
    computeMs: 14_500, resultMs: 17_000, gateMs: 25_500,
  });
  assert.equal(startPromptWaitMs(10, options), 25_750);
  assert.equal(readyWindowMs(10, options), 31_750);
  assert.equal(hookTimeoutSeconds(contentShardBackstopMs(10, 0, options)), 21);
  assert.equal(hookTimeoutSeconds(contentShardBackstopMs(10, 9, { ...options, fixedBoundaries: 4 })), 30);
  assert.equal(hookTimeoutSeconds(startPromptBackstopMs(10, options)), 33);
});

test('the twenty-shard chain scales both the tail gate and READY window', () => {
  const options = { linkMs };
  assert.deepEqual(contentShardDeadlinesMs(20, 19, { ...options, fixedBoundaries: 4 }), {
    computeMs: 24_500, resultMs: 29_500, gateMs: 43_000,
  });
  assert.equal(startPromptWaitMs(20, options), 43_250);
  assert.equal(readyWindowMs(20, options), 49_250);
  assert.equal(hookTimeoutSeconds(contentShardBackstopMs(20, 19, { ...options, fixedBoundaries: 4 })), 47);
  assert.equal(hookTimeoutSeconds(startPromptBackstopMs(20, options)), 51);
});

test('a runtime hook timeout sits above the backstop plus the exit grace', () => {
  assert.equal(hookTimeoutSeconds(20_000), 23);
  assert.equal(hookTimeoutSeconds(20_500), 24);
});

test('READY window: start-prompt backstop + grace, or a whole-chain budget + grace', () => {
  assert.equal(readyWindowMs(24, { linkMs }), startPromptBackstopMs(24, { linkMs }) + EXIT_CRITICAL_GRACE_MS);
  assert.equal(readyWindowMs(0, { linkMs }), DEFAULT_TOTAL_BUDGET_MS + EXIT_CRITICAL_GRACE_MS);
  assert.equal(readyWindowMs(24, { linkMs, wholeChainBudgetMs: 55_000 }), 57_000);
});

test('the router window per runtime: Antigravity uses its adapter whole-chain budget, Claude the chain', async () => {
  const chainBuilder = () => ({ chain: Array.from({ length: 24 }, (_, chainIndex) => ({ chainIndex })) });
  const env = { ZYLOS_DIR: os.tmpdir() };
  const findRuntime = name => getRuntime(name);
  assert.equal((await getRuntime('agy')).hooks.sessionStartBudgetMs, 55_000);
  assert.equal(await readyWindowForRuntime('agy', { env, findRuntime, chainBuilder }), 57_000);
  assert.equal(await readyWindowForRuntime('claude', { env, findRuntime, chainBuilder }), readyWindowMs(24, { linkMs }));
  assert.equal(await readyWindowForRuntime('codex', { env, findRuntime, chainBuilder }), readyWindowMs(24, { linkMs }));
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
