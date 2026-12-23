import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { currentCatalog, refreshCatalog } from '../cli/lib/model-catalog.js';
import { loadConfig, modelPricesForRuntime } from '../skills/dashboard/src/lib/config.js';
import codexPricing from '../skills/dashboard/src/lib/runtime/codex/pricing.js';
import claudePricing from '../skills/dashboard/src/lib/runtime/claude/pricing.js';
import { ConversationCollector } from '../skills/dashboard/src/lib/runtime/claude/collector.js';
import { handleAction } from '../skills/dashboard/src/lib/actions.js';

const root = process.env.ZYLOS_DIR;
const file = path.join(root, '.zylos', 'model-catalog-cache.json');
const snapshot = JSON.parse(fs.readFileSync(new URL('../cli/lib/model-catalog/models.json', import.meta.url)));
const updated = () => ({ ...structuredClone(snapshot), revision: snapshot.revision + 1 });

function write(catalog, schemaVersion = 1) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const next = file + '.test-tmp';
  fs.writeFileSync(next, JSON.stringify({ schemaVersion, catalog }));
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

  const equalRevision = structuredClone(snapshot);
  equalRevision.runtimes.claude.pricing[defaultKey].input = defaultRate.input + 1;
  write(equalRevision);
  assert.equal(currentCatalog().revision, snapshot.revision);
  assert.equal(currentCatalog().runtimes.claude.pricing[defaultKey].input, defaultRate.input);
  const config = loadConfig({ pricing: { claude: claudePricing, codex: codexPricing } });
  const prices = () => modelPricesForRuntime(config, claudePricing);
  assert.equal(prices()[defaultKey].input, defaultRate.input);
  assert.equal(prices()[customKey].input, customRate.input);
  // The settings handler replaces the edited runtime while spreading the other merged tables.
  config.runtimeModelPrices = { ...config.runtimeModelPrices, claude: { [customKey]: customRate } };
  config.modelPrices = config.runtimeModelPrices.claude;
  const cache = updated();
  const [codexKey, codexRate] = Object.entries(cache.runtimes.codex.pricing)[0];
  codexRate.input += 1;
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
  assert.equal(modelPricesForRuntime(config, codexPricing)[codexKey].input, codexRate.input);
});

test('invalid or unsupported cache files fall back to the bundled catalog', () => {
  const value = updated();
  const [key, price] = Object.entries(value.runtimes.claude.pricing)[0];
  price.input += 1;
  write(value, 2);
  assert.equal(currentCatalog().revision, snapshot.revision);
  assert.equal(currentCatalog().runtimes.claude.pricing[key].input, snapshot.runtimes.claude.pricing[key].input);
  price.input = -1;
  write(value);
  assert.equal(currentCatalog().revision, snapshot.revision);
  assert.equal(currentCatalog().runtimes.claude.pricing[key].input, snapshot.runtimes.claude.pricing[key].input);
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
