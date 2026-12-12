import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { dream } from '../cli/lib/runtime/agy/dream.js';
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

const stageTwo = { diary: '', rule_candidates: [], pages_changed: [], pages_created: [], skipped: [] };

async function runWithEvidence(t, attemptTool) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-checkpoints-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'invocation');
  fs.mkdirSync(cwd);
  const group = 'origin';
  let coverage = 1;
  const row = { id: 2, content: 'Unprocessed message', direction: 'out', timestamp: '2026-11-23 00:00:00' };
  const db = {
    getDreamConversations: () => coverage < row.id ? [{ group, rows: [row] }] : [],
    getCoverageEnd: () => coverage,
    createCheckpoint: (_group, end) => { coverage = end; },
  };
  const result = await runDream({
    root, date: '2026-11-24', timezone: 'Asia/Singapore', config: {},
    database: () => db, send: () => {}, enqueue: () => assert.fail('unexpected review'),
    newModel: () => async ({ stage, reportToolStats }) => {
      if (stage === 'stage1') {
        return JSON.stringify({ groups: [{ group, summary: 'Processed range', items: [] }] });
      }
      assert.equal(stage, 'stage2');
      if (attemptTool) {
        const stdin = new PassThrough();
        t.after(() => stdin.destroy());
        const response = guardDreamTool(stdin, {
          memoryMode: true, evidence: path.join(cwd, 'dream-tool-access.jsonl'), now: Date.now,
        });
        stdin.write(toolInput);
        await setImmediate();
        t.mock.timers.tick(5000);
        assert.equal((await response).decision, 'deny');
      }
      reportToolStats(await dream.inspectToolAccess({ cwd, toolCalls: 0 }));
      return JSON.stringify(stageTwo);
    },
  });
  const record = JSON.parse(fs.readFileSync(path.join(root, 'activity-monitor/memory-dreaming/2026-11-23/run.json')));
  return { result, record, coverage, pending: db.getDreamConversations() };
}

// Run for guard-evidence, Stage 2 result handling, or checkpoint changes.
// Skip for prompt- or memory-content-only edits. Use the repository's integration
// isolation. All inputs here are injected, with no live services or runtime.
test('Stage 2 records failure and preserves coverage when every memory tool was denied', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const { result, record, coverage, pending } = await runWithEvidence(t, true);
  assert.equal(result.failed, true);
  assert.equal(record.status, 'failed');
  assert.equal(coverage, 1);
  assert.equal(pending[0].rows[0].id, 2);
  const attempt = record.stats.calls.find(call => call.stage === 'stage2');
  assert.equal(attempt.ok, false);
  assert.ok(attempt.outputBytes > 0, 'the runtime returned a result');
});

// Run for Stage 2 result handling, denial detection, or checkpoint changes.
// Skip for prompt- or memory-content-only edits. Use the repository's integration
// isolation. All inputs here are injected, with no live services or runtime.
test('a legitimate Stage 2 no-op completes and advances coverage', async t => {
  const { result, record, coverage, pending } = await runWithEvidence(t, false);
  assert.equal(result.failed, false);
  assert.equal(record.status, 'ok');
  assert.equal(coverage, 2);
  assert.equal(pending.length, 0);
});
