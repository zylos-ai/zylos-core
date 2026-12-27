import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import runtime from '../cli/lib/runtime/agy/index.js';
import { guardDreamTool } from '../cli/lib/runtime/agy/dream-tool-guard.js';
import { runDream } from '../skills/zylos-memory/scripts/dream.js';

const toolInput = JSON.stringify({ toolCall: {
  name: 'call_mcp_tool', args: { ServerName: 'dream', ToolName: 'read_memory' },
} });

test('the dream hook allows a valid memory tool when EOF arrives after one second', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const stdin = new PassThrough();
  t.after(() => stdin.destroy());
  const response = guardDreamTool(stdin, { memoryMode: true, now: Date.now });
  stdin.write(toolInput);
  await setImmediate();
  t.mock.timers.tick(1400);
  stdin.end();
  assert.equal((await response).decision, 'allow');
});

async function runWithEvidence(t, hookInput) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-checkpoints-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const executable = fileURLToPath(new URL('./fixtures/dream-checkpoint-runtime.mjs', import.meta.url));
  fs.writeFileSync(path.join(root, '.env'), [
    'ZYLOS_TMUX_ENV=AGY_BIN,DREAM_FIXTURE_HOOK_INPUT,GEMINI_API_KEY',
    `AGY_BIN=${JSON.stringify(executable)}`,
    `DREAM_FIXTURE_HOOK_INPUT=${hookInput}`,
    'GEMINI_API_KEY=fixture',
    '',
  ].join('\n'));
  const stateDir = path.join(root, 'activity-monitor', 'memory-dreaming');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'weekly-tidy.json'),
    JSON.stringify({ rules_last_date: '2026-11-22', tidy_last_date: '2026-11-22' }));
  const group = 'origin';
  let coverage = 1;
  const row = { id: 2, content: 'Unprocessed message', direction: 'out', timestamp: '2026-11-23 00:00:00' };
  const db = {
    getDreamConversations: () => coverage < row.id ? [{ group, rows: [row] }] : [],
    getCoverageEnd: () => coverage,
    createCheckpoint: (_group, end) => { coverage = end; },
  };
  const result = await runDream({
    root, date: '2026-11-24', timezone: 'Asia/Singapore', config: { runtime: runtime.id },
    signal: AbortSignal.timeout(15_000),
    database: () => db, send: () => {}, enqueue: () => assert.fail('unexpected review'),
  });
  const record = JSON.parse(fs.readFileSync(path.join(root, 'activity-monitor/memory-dreaming/2026-11-23/run.json')));
  return { result, record, coverage, pending: db.getDreamConversations() };
}

// Run for guard evidence, dream model launcher wiring, Stage 2 result handling,
// or checkpoint changes. Skip for prompt-only or memory-content-only edits.
// Use a dedicated system user, isolated HOME, ZYLOS_DIR, PM2_HOME and short TMPDIR,
// a private tmux socket, a dedicated test database and TZ=Asia/Singapore.
// Verify paths, targets and a time limit before starting, and confirm test services
// have stopped before cleanup. A stand-in runtime launches the configured guard
// and supplies model responses and tool receipt metrics. It starts no live runtime services.
test('Stage 2 records failure and preserves coverage when every memory tool was denied', async t => {
  const { result, record, coverage, pending } = await runWithEvidence(t, 'missing-eof');
  assert.equal(result.failed, true);
  assert.equal(record.status, 'failed');
  assert.equal(coverage, 1);
  assert.equal(pending[0].rows[0].id, 2);
  const attempt = record.stats.calls.find(call => call.stage === 'stage2');
  assert.equal(attempt.ok, false);
  assert.ok(attempt.outputBytes > 0, 'the runtime returned a result');
});

// Run for guard evidence, dream model launcher wiring, Stage 2 result handling,
// or checkpoint changes. Skip for prompt-only or memory-content-only edits.
// Use a dedicated system user, isolated HOME, ZYLOS_DIR, PM2_HOME and short TMPDIR,
// a private tmux socket, a dedicated test database and TZ=Asia/Singapore.
// Verify paths, targets and a time limit before starting, and confirm test services
// have stopped before cleanup. A stand-in runtime launches the configured guard
// and supplies model responses and tool receipt metrics. It starts no live runtime services.
test('Stage 2 can read memory, make no updates, and advance coverage', async t => {
  const { result, record, coverage, pending } = await runWithEvidence(t, 'complete');
  assert.equal(result.failed, false);
  assert.equal(record.status, 'ok');
  assert.equal(coverage, 2);
  assert.equal(pending.length, 0);
  assert.equal(record.stats.calls.find(call => call.stage === 'stage2').toolCalls, 1);
});
