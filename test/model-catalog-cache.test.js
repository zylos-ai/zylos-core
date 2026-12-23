import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { currentCatalog, refreshCatalog } from '../cli/lib/model-catalog.js';
import { loadConfig, modelPricesForRuntime } from '../skills/dashboard/src/lib/config.js';
import claudePricing from '../skills/dashboard/src/lib/runtime/claude/pricing.js';
import { ConversationCollector } from '../skills/dashboard/src/lib/runtime/claude/collector.js';
import { handleAction } from '../skills/dashboard/src/lib/actions.js';

const root = process.env.ZYLOS_DIR;
const file = path.join(root, '.zylos', 'model-catalog-cache.json');
const snapshot = JSON.parse(fs.readFileSync(new URL('../cli/lib/model-catalog/models.json', import.meta.url)));
const updated = () => ({ ...structuredClone(snapshot), revision: snapshot.revision + 1 });

function write(catalog) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const next = file + '.test-tmp';
  fs.writeFileSync(next, JSON.stringify({ schemaVersion: 1, catalog }));
  fs.renameSync(next, file);
}

function reply(status, value, etag) {
  return { status, body: Buffer.from(JSON.stringify(value)), headers: new Map(etag ? [['etag', etag]] : []) };
}

test('monitor refresh serializes writers and preserves the last validated catalog', async () => {
  const value = updated();
  value.futureField = true;
  const response = reply(200, value, '"fresh"');
  const results = await Promise.all([
    refreshCatalog({ fetch: async () => response }),
    refreshCatalog({ fetch: async () => response }),
  ]);
  assert.deepEqual(results.map(({ status }) => status).sort(), ['unchanged', 'updated']);
  assert.equal(currentCatalog().revision, value.revision);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(file, 'utf8')).catalog, 'futureField'), false);

  const before = fs.statSync(file);
  const unchanged = await refreshCatalog({ fetch: async (url, etag) => {
    assert.equal(url, 'https://zylos.ai/models.json');
    assert.equal(etag, '"fresh"');
    return reply(304, null);
  } });
  assert.equal(unchanged.status, 'unchanged');
  assert.equal((await refreshCatalog({ fetch: async () => reply(200, snapshot) })).status, 'unchanged');
  value.revision++;
  const [rate] = Object.values(value.runtimes.claude.pricing);
  rate.input = -1;
  assert.equal((await refreshCatalog({ fetch: async () => reply(200, value) })).reason, 'invalid');
  assert.equal((await refreshCatalog({ fetch: async () => reply(500, null) })).reason, 'http_500');
  assert.equal((await refreshCatalog({ fetch: async () => { throw new Error('sensitive transport detail'); } })).reason, 'network');
  assert.equal(fs.statSync(file).ino, before.ino);
  assert.equal(currentCatalog().revision, value.revision - 1);
});

test('Dashboard prices follow cache replacement while retaining configured row overrides', () => {
  const entries = Object.entries(snapshot.runtimes.claude.pricing);
  const [[defaultKey, defaultRate], [customKey, baseRate]] = entries;
  const customRate = { ...baseRate, input: 123 };
  const data = path.join(root, 'components', 'dashboard');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ modelPrices: { [customKey]: customRate } }));

  write({ ...snapshot, revision: snapshot.revision - 1 || snapshot.revision });
  assert.equal(currentCatalog().revision, snapshot.revision);
  const config = loadConfig({ pricing: { claude: claudePricing } });
  const prices = () => modelPricesForRuntime(config, claudePricing);
  assert.equal(prices()[defaultKey].input, defaultRate.input);
  assert.equal(prices()[customKey].input, customRate.input);
  const cache = updated();
  cache.runtimes.claude.pricing[defaultKey].input = 97;
  cache.runtimes.claude.pricing[customKey].input = 98;
  write(cache);
  const collector = new ConversationCollector(null, config, { transcripts: {} });
  const cost = model => collector._calculateCost({ input_tokens: 1_000_000 }, collector._resolveModelPrice(model));
  assert.equal(cost(defaultKey), 97);
  assert.equal(cost(customKey), customRate.input);
  assert.deepEqual(prices()[customKey], customRate);
  assert.strictEqual(prices(), config.modelPrices);
  assert.strictEqual(prices(), prices());
});

test('Dashboard model selection rejects a deprecated model from the live cache', async () => {
  const value = updated();
  const model = value.runtimes.claude.models.find(({ id }) => id === 'claude-opus-5-6');
  model.deprecated = true;
  write(value);
  const result = await handleAction('switch-model', { runtime: 'claude', model: model.id }, { zylosDir: root });
  assert.equal(result.error, 'invalid_model');
  assert.match(result.message, /deprecated/);
});
