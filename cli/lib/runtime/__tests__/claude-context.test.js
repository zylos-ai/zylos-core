import assert from 'node:assert/strict';
import test from 'node:test';
import { getRuntime } from '../index.js';

test('Claude 5.6 models have a one-million-token context window', async () => {
  const { context } = await getRuntime('claude');
  assert.deepEqual({
    opus: context.contextWindowFor('claude-opus-5-6'),
    sonnet: context.contextWindowFor('claude-sonnet-5-6'),
  }, {
    opus: 1_000_000,
    sonnet: 1_000_000,
  });
});
