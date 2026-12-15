import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { getRuntime } from '../index.js';
import { rotationThresholdWarning } from '../../model-rotation-thresholds.js';
import { groupRunDir } from '../../session-group-paths.js';
import { publishContextSample } from '../../../../skills/activity-monitor/scripts/context-monitor.js';

function fixture(t, id) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-context-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ZYLOS_DIR: root, ZYLOS_RUN_ID: 'recorded-sample', ZYLOS_MODEL_CONFIG: JSON.stringify({ runtime: id }) };
  return { dir: groupRunDir('origin', env), env };
}

function recorded(file) {
  return fs.readFileSync(new URL(`samples/${file}`, import.meta.url), 'utf8');
}

test('Claude publishes native statusLine fields and reads its context sample', async t => {
  const { context } = await getRuntime('claude');
  const { dir, env } = fixture(t, 'claude');
  const raw = recorded('claude/context/statusline.json');
  const native = JSON.parse(raw);
  assert.deepEqual(context.statusLine.normalize(native), native);
  assert.equal(Object.hasOwn(native, 'contextUsage'), false);

  const capturedAt = 1_795_248_216_000;
  const published = await publishContextSample(raw, { env, now: capturedAt });
  const sample = context.readUsageSample({ dir });
  assert.equal(sample.error, null);
  assert.equal(sample.sampledAt, capturedAt);
  assert.deepEqual(sample.value, published);
  const facts = context.usageFacts(sample.value);
  assert.equal(facts.model, 'claude-sonnet-4-6');
  assert.equal(facts.contextWindow, 200_000);
  assert.equal(facts.usedPercent, 0.225);
  assert.equal(facts.usedTokens, native.context_window.total_input_tokens);
  assert.equal(facts.version, '2.1.179');

  const missingTokens = { ...sample.value.context_window };
  delete missingTokens.total_input_tokens;
  assert.equal(context.usageFacts({ ...sample.value, context_window: missingTokens }).usedPercent, null);

  const zeroWindow = { ...sample.value.context_window, context_window_size: 0 };
  assert.equal(context.usageFacts({ ...sample.value, context_window: zeroWindow }).usedPercent, null);
});

test('check-context and the legacy statusline show the model-window percentage or unknown', async t => {
  const { env } = fixture(t, 'claude');
  const native = {
    session_id: 'test-session', model: { id: 'claude-opus-5-5', display_name: 'Opus' }, version: '2.1.337',
    context_window: { context_window_size: 1_000_000, total_input_tokens: 200_000, total_output_tokens: 100, used_percentage: 50 },
    cost: { total_cost_usd: 0.125 },
  };
  const report = (overrides = {}) => JSON.parse(execFileSync(process.execPath, ['skills/check-context/scripts/context-usage.js'], {
    env: { ...process.env, ...env, ...overrides }, encoding: 'utf8',
  }));
  const legacy = () => execFileSync(process.execPath, ['skills/dashboard/src/lib/statusline-ingest.cjs'], {
    input: JSON.stringify(native), encoding: 'utf8',
  }).trim();
  await publishContextSample(native, { env });
  const expected = {
    modelWindowUsedPercent: 20, modelWindowRemainingPercent: 80,
    inputTokens: 200_000, modelWindowTokens: 1_000_000, model: 'claude-opus-5-5',
  };
  fs.mkdirSync(path.join(env.ZYLOS_DIR, '.zylos'));
  const config = path.join(env.ZYLOS_DIR, '.zylos/config.json');
  fs.writeFileSync(config, JSON.stringify({ runtime: 'agy' }));
  assert.deepEqual(report(), expected);
  assert.equal(report({ ZYLOS_MODEL_CONFIG: '' }).modelWindowUsedPercent, 20);
  fs.writeFileSync(config, '{}');
  assert.deepEqual(report({ ZYLOS_MODEL_CONFIG: '' }), expected, 'the registry default applies when config has no runtime');
  assert.deepEqual(report({ ZYLOS_RUN_ID: 'different-run' }), {
    modelWindowUsedPercent: null, modelWindowRemainingPercent: null,
    inputTokens: null, modelWindowTokens: null, model: null,
  });
  assert.equal(legacy(), 'Opus | 20% of model window | $0.1250');
  delete native.context_window.total_input_tokens;
  await publishContextSample(native, { env });
  fs.writeFileSync(config, JSON.stringify({ runtime: 'agy' }));
  assert.equal(report().modelWindowUsedPercent, null, 'the session runtime takes precedence over instance config');
  assert.equal(report({ ZYLOS_MODEL_CONFIG: '' }).modelWindowUsedPercent, 50, 'the instance config selects the AGY adapter');
  assert.equal(report().modelWindowRemainingPercent, null);
  assert.equal(legacy(), 'Opus | Context unknown | $0.1250');
});

test('Claude derives compaction from the native percentage only for usable samples', async () => {
  const { context } = await getRuntime('claude');
  const sample = (window, tokens, pct, version = '2.1.336') => ({
    version, context_window: { context_window_size: window, total_input_tokens: tokens, used_percentage: pct },
  });
  assert.equal(context.compactionTriggerTokens(sample(1_000_000, 200_000, 50)), 367_000);
  assert.equal(context.compactionTriggerTokens(sample(1_000_000, 200_000, 25)), 767_000);
  assert.equal(context.compactionTriggerTokens(sample(200_000, 150_000, 75)), 167_000);
  assert.equal(context.compactionTriggerTokens(sample(200_000, 150_000, 74)), 167_000);
  assert.equal(context.compactionTriggerTokens(sample(1_000_000, 200_000, 20, '2.1.335')), null);
  for (const bad of [sample(0, 100, 50), sample(1_000_000, 0, 50), sample(1_000_000, 200_000, 0),
    sample(1_000_000, 200_000, '50'), sample(1_000_000, 200_000, 101), sample(1_000_000, undefined, 50)]) {
    assert.equal(context.compactionTriggerTokens(bad), null);
  }
});

test('Antigravity publishes the native conversation identity and reads its context sample', async t => {
  const { context } = await getRuntime('agy');
  const { dir, env } = fixture(t, 'agy');
  // Reviewer-recorded Antigravity CLI 1.5.13 sample, with provenance in busy/manifest.json.
  const raw = recorded('agy/busy/idle.json');
  const native = JSON.parse(raw);
  assert.equal(typeof native.model, 'object');
  assert.equal(typeof native.model.id, 'string');
  assert.ok(native.transcript_path);

  const published = await publishContextSample(raw, { env });
  assert.equal(published.session_id, native.conversation_id);
  assert.equal(Object.hasOwn(published, 'transcript_path'), false);
  assert.equal(published.context_window.total_input_tokens, native.context_window.total_input_tokens);
  const sample = context.readUsageSample({ dir });
  assert.equal(sample.error, null);
  assert.deepEqual(sample.value, published);
  assert.deepEqual(context.usageFacts(sample.value), {
    model: native.model.id,
    contextWindow: native.context_window.context_window_size,
    usedPercent: native.context_window.used_percentage,
    usedTokens: native.context_window.total_input_tokens,
    effort: native.model.effort,
    version: native.version,
  });
  assert.ok(Number.isFinite(native.context_window.used_percentage));
});

// Context fields observed in an isolated Antigravity 1.5.31 TUI session.
const agyCompactionSample = {
  version: '1.5.31',
  context_window: {
    context_window_size: 1_048_576, total_input_tokens: 13_196, used_percentage: 2.57734375,
    current_usage: { input_tokens: 9_289 },
  },
};

test('Antigravity reports physical window usage and falls back for older stored samples', async () => {
  const { context } = await getRuntime('agy');
  const facts = context.usageFacts(agyCompactionSample);
  assert.equal(facts.usedTokens, 13_196);
  assert.equal(facts.usedPercent, 1.2584686279296875);

  const legacy = { context_window: { context_window_size: 1_048_576, used_percentage: 50 } };
  const legacyFacts = context.usageFacts(legacy);
  assert.equal(legacyFacts.usedTokens, null);
  assert.equal(legacyFacts.usedPercent, 50);
});

test('Antigravity estimates compaction from usable samples at or above version 1.5.30', async () => {
  const { context } = await getRuntime('agy');
  const { context_window: window } = agyCompactionSample;
  const estimate = (fields, version = agyCompactionSample.version) => context.compactionTriggerTokens({
    version, context_window: { ...window, ...fields },
  });

  const trigger = estimate({});
  assert.ok(Math.abs(trigger - 512_000) < 1e-6);
  assert.equal(estimate({}, '1.5.30'), trigger);
  assert.equal(estimate({ used_percentage: 1 }), 1_048_576);
  assert.equal(estimate({}, '1.5.29'), null);
  assert.equal(context.compactionTriggerTokens({ context_window: window }), null);
  for (const invalid of [{ total_input_tokens: undefined }, { context_window_size: undefined }, { used_percentage: 0 }]) {
    assert.equal(estimate(invalid), null);
  }

  assert.equal(rotationThresholdWarning(35, window.context_window_size, trigger), null);
  assert.deepEqual(rotationThresholdWarning(50, window.context_window_size, trigger), {
    thresholdTokens: 524_288, compactionTriggerTokens: 512_000,
  });
});

test('Codex reads context from a recorded rollout bound to its Zylos session start', async t => {
  const { context } = await getRuntime('codex');
  const { dir, env } = fixture(t, 'codex');
  const start = JSON.parse(recorded('codex/context/session-start.jsonl'));
  fs.mkdirSync(dir, { recursive: true });
  const transcriptPath = path.join(dir, 'rollout.jsonl');
  fs.writeFileSync(transcriptPath, recorded('codex/context/rollout.jsonl'));
  fs.writeFileSync(path.join(dir, 'events.jsonl'), JSON.stringify({ ...start, transcript_path: transcriptPath }) + '\n');
  const identity = { present: true, ready: true, runtime: 'codex', runId: start.run_id, sessionId: start.session_id };
  const sample = context.readUsageSample({ dir, env, identity, sessionGroup: start.session_group });
  assert.equal(sample.error, undefined);
  assert.deepEqual(sample.identity, { runId: identity.runId, sessionId: identity.sessionId });
  assert.deepEqual(sample.value.contextUsage, { used: 450, ceiling: 258_400 });
  assert.deepEqual(context.usageFacts(sample.value), {
    model: 'gpt-5.4-mini', contextWindow: 258_400, usedPercent: null, usedTokens: 450, effort: null, version: null,
  });
});
