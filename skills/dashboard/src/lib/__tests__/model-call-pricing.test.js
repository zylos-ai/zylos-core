import assert from 'node:assert/strict';
import test from 'node:test';
import { getDashboardRuntime } from '../runtime/index.js';

const price = { input: 2, output: 10, cacheRead: 1, cacheCreation: 4 };
const config = { runtimeModelPrices: {
  claude: { sonnet: price, haiku: { ...price, input: 1 } },
  agy: { gemini: price },
  codex: { terra: { ...price, longContext: { ...price, input: 20, inputTokenThreshold: 20000 } } },
} };
const closeTo = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} != ${expected}`);

test('model-call pricing applies Claude per-model rates and cache TTLs', async () => {
  const { collector } = await getDashboardRuntime('claude');
  const usage = { input_tokens: 4, output_tokens: 141, cache_read_input_tokens: 17682,
    cache_creation_input_tokens: 18070 };
  const sonnet = collector.callUsageDims({ model: 'sonnet', usage: { ...usage,
    cache_creation: { ephemeral_5m_input_tokens: 18070, ephemeral_1h_input_tokens: 0 } } }, config);
  assert.equal(sonnet.total_input, 35756);
  assert.equal(sonnet.cache_creation_5m, 18070);
  closeTo(sonnet.cost, (4 * 2 + 141 * 10 + 17682 + 18070 * 2.5) / 1e6);
  const haiku = collector.callUsageDims({ model: 'haiku', usage: {
    input_tokens: 2, output_tokens: 9, cache_creation_input_tokens: 11630,
  } }, config);
  assert.equal(haiku.cache_creation_5m, undefined);
  closeTo(haiku.cost, (2 + 9 * 10 + 11630 * 4) / 1e6);
});

test('Codex cumulative input uses standard context rates and preserves its cache split', async () => {
  const { collector } = await getDashboardRuntime('codex');
  const dims = collector.callUsageDims({ model: 'terra', usage: { input_tokens: 71903,
    cached_input_tokens: 57784, cache_write_input_tokens: 0, output_tokens: 102 } }, config);
  assert.equal(dims.uncached_input, 14119);
  assert.equal(dims.cost_estimation_note, 'cannot_determine_request_context');
  closeTo(dims.cost, (14119 * 2 + 57784 + 102 * 10) / 1e6);
});

test('Antigravity adds cache reads to input and charges reported output once', async () => {
  const { collector } = await getDashboardRuntime('agy');
  const dims = collector.callUsageDims({ model: 'gemini', usage: { input_tokens: 21389,
    cache_read_tokens: 29638, output_tokens: 111, thinking_tokens: 106 } }, config);
  assert.equal(dims.total_input, 51027);
  assert.equal(dims.uncached_input, 21389);
  assert.equal(dims.output, 111);
  closeTo(dims.cost, (21389 * 2 + 29638 + 111 * 10) / 1e6);
});
