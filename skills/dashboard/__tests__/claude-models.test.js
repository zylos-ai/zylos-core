import assert from 'node:assert/strict';
import test from 'node:test';
import { getDashboardRuntime } from '../src/lib/runtime/index.js';
import { loadConfig } from '../src/lib/config.js';
import { ConversationCollector } from '../src/lib/runtime/claude/collector.js';

test('Claude 5.6 models resolve to their own prices', async () => {
  const { pricing } = await getDashboardRuntime('claude');
  const config = loadConfig({ pricing: { claude: pricing } });
  const collector = new ConversationCollector(null, config, { transcripts: {} });
  assert.deepEqual({
    opus: collector._resolveModelPrice('claude-opus-5-6'),
    sonnet: collector._resolveModelPrice('claude-sonnet-5-6'),
  }, {
    opus: { input: 4, output: 20, cacheRead: 0.20, cacheCreation: 8 },
    sonnet: { input: 2, output: 10, cacheRead: 0.10, cacheCreation: 4 },
  });
});

test('Claude 5.6 models are listed in the Dashboard catalog', async () => {
  const { modelCatalog } = await getDashboardRuntime('claude');
  const ids = new Set(modelCatalog.models().map(({ id }) => id));
  assert.deepEqual(['claude-opus-5-6', 'claude-sonnet-5-6'].filter(id => !ids.has(id)), []);
});
