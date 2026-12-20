import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../../../config.js';
import pricing, { usageCost } from '../pricing.js';

test('Helium usage includes input, cache reads and output at the model rates', () => {
  const tokens = { input: 1_000_000, cache_read: 1_000_000, output: 1_000_000, total_input: 2_000_000 };
  const config = loadConfig({ pricing: { agy: pricing } });
  assert.equal(usageCost(config, 'gemini-helium-medium', tokens), 9.075);
});

test('Gemini cache-write rates are stored separately from transcript usage', () => {
  for (const [model, rate] of Object.entries({
    'gemini-4-carbon': 5,
    'gemini-4-neon': 3.75,
    'gemini-4-hydrogen': 1.875,
    'gemini-helium': 1.875,
  })) {
    assert.equal(pricing.defaultModelPrices[model].cacheCreation, rate);
  }
});
