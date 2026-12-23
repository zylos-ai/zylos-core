import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { dream as claude } from '../claude/dream.js';
import { dream as codex } from '../codex/dream.js';
import { dream as agy } from '../agy/dream.js';
import { runModel } from '../run-model.js';

const fixture = name => fs.readFileSync(new URL('./fixtures/' + name, import.meta.url), 'utf8');

function claudeUsage(input, output, read, write) {
  return {
    input_tokens: input, output_tokens: output, cache_read_input_tokens: read,
    cache_creation_input_tokens: write, cache_creation: { ephemeral_5m_input_tokens: write, ephemeral_1h_input_tokens: 0 },
    speed: 'standard', service_tier: 'standard',
  };
}

test('Claude Code 2.1.357 reports each model once and preserves model-specific cache TTLs', () => {
  // Captured with claude --print --output-format json. Fixtures retain accounting fields.
  const sonnet = 'claude-sonnet-5-6';
  assert.deepEqual(claude.decodeUsage(fixture('claude-print-json-2.1.357-subagent-haiku.json'), 'sonnet'), [
    { model: sonnet, usage: claudeUsage(4, 141, 17682, 18070) },
    { model: 'claude-haiku-5-5', usage: claudeUsage(2, 9, 0, 11630) },
  ]);
  assert.deepEqual(claude.decodeUsage(fixture('claude-print-json-2.1.357-dreamlike.json'), 'sonnet'), [
    { model: sonnet, usage: claudeUsage(438, 3, 0, 0) },
  ]);
  const control = fixture('claude-print-json-2.1.357-control.json');
  assert.deepEqual(claude.decodeUsage(control, 'sonnet'), [{ model: sonnet, usage: claudeUsage(2, 3, 0, 17657) }]);
  const fallback = JSON.stringify({ ...JSON.parse(control), modelUsage: {} });
  assert.deepEqual(claude.decodeUsage(fallback, 'sonnet'), [{ model: 'sonnet', usage: claudeUsage(2, 3, 0, 17657) }]);
});

test('Codex 0.166.0 exec JSON keeps only the cumulative usage record after three tool calls', async () => {
  const stdout = fixture('codex-0.166.0-3cmds-stdout.jsonl');
  const retained = await runModel(process.execPath, {
    args: ['-e', 'process.stdout.write(process.argv[1])', stdout],
    env: process.env, stdoutLinePrefix: '{"type":"turn.completed"',
  }, { timeout: 5000, outputLimit: 4096, label: 'Codex fixture' });
  assert.equal(retained, stdout.trimEnd().split('\n').at(-1) + '\n');
  assert.deepEqual(codex.decodeUsage(retained, 'gpt-6.1-terra'), [{
    model: 'gpt-6.1-terra', usage: { input_tokens: 71903, cached_input_tokens: 57784,
      cache_write_input_tokens: 0, output_tokens: 102, reasoning_output_tokens: 0 },
  }]);
});

test('Antigravity 1.6.3 preserves uncached input, cache reads, and output from both cache-hit results', () => {
  const model = 'gemini-4-neon-medium';
  assert.deepEqual(agy.decodeUsage(fixture('agy-1.6.3-cache-hit-turn1.jsonl'), model), [{
    model, usage: { input_tokens: 16212, output_tokens: 65, thinking_tokens: 62, cache_read_tokens: 9158 },
  }]);
  assert.deepEqual(agy.decodeUsage(fixture('agy-1.6.3-cache-hit-turn2.jsonl'), model), [{
    model, usage: { input_tokens: 21389, output_tokens: 111, thinking_tokens: 106, cache_read_tokens: 29638 },
  }]);
});
