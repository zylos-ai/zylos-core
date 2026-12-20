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
    const tail = contentShardDeadlinesMs(length, length - 1, options);
    assert.ok(tail.computeMs > 0);
    assert.equal(tail.resultMs - tail.computeMs, length * 250);
    assert.equal(waitMs, tail.gateMs + 250);
    assert.equal(readyWindow, startPromptBackstop + EXIT_CRITICAL_GRACE_MS);
    assert.ok(startPromptBackstop >= waitMs + STARTUP_PROMPT_BUDGET_MS + SHARD_BACKSTOP_MARGIN_MS);
    if (length >= 5) {
      const middle = contentShardDeadlinesMs(length, 2, options);
      const conversations = contentShardDeadlinesMs(length, length - 2, options);
      assert.equal(conversations.gateMs - middle.gateMs, (length - 4) * 500);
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

test('the ten-shard chain uses the agreed compute and READY windows', () => {
  const options = { linkMs };
  assert.deepEqual(contentShardDeadlinesMs(10, 9, options), {
    computeMs: 14_500, resultMs: 17_000, gateMs: 21_500,
  });
  assert.equal(startPromptWaitMs(10, options), 21_750);
  assert.equal(readyWindowMs(10, options), 27_750);
  assert.equal(hookTimeoutSeconds(contentShardBackstopMs(10, 0, options)), 21);
  assert.equal(hookTimeoutSeconds(contentShardBackstopMs(10, 9, options)), 26);
  assert.equal(hookTimeoutSeconds(startPromptBackstopMs(10, options)), 29);
});

test('the twenty-shard chain scales both the tail gate and READY window', () => {
  const options = { linkMs };
  assert.deepEqual(contentShardDeadlinesMs(20, 19, options), {
    computeMs: 24_500, resultMs: 29_500, gateMs: 39_000,
  });
  assert.equal(startPromptWaitMs(20, options), 39_250);
  assert.equal(readyWindowMs(20, options), 45_250);
  assert.equal(hookTimeoutSeconds(contentShardBackstopMs(20, 19, options)), 43);
  assert.equal(hookTimeoutSeconds(startPromptBackstopMs(20, options)), 47);
});

test('a runtime hook timeout sits above the backstop plus the exit grace', () => {
  assert.equal(hookTimeoutSeconds(20_000), 23);
  assert.equal(hookTimeoutSeconds(20_500), 24);
});

test('READY window: start-prompt backstop + grace, or a whole-chain budget + grace', () => {
  assert.equal(readyWindowMs(24, { linkMs }), startPromptBackstopMs(24, { linkMs }) + EXIT_CRITICAL_GRACE_MS);
  assert.equal(readyWindowMs(4, { linkMs }), 17_000 + 2_000);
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
