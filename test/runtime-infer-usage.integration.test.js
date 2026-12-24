// Run under a dedicated test user with isolated HOME, ZYLOS_DIR, PM2_HOME,
// short TMPDIR and TZ=Asia/Singapore. Uses fixture-owned SQLite without PM2 or tmux.
// Covers runtime inference, model-calls.jsonl, import, SQLite, and usage and cost queries.
// Run for changes to infer-runtime.js, model-call-usage.js, model-call import in
// core-log-importer.js, or workbench/cost-query.js.
// Skip for changes unrelated to this accounting path.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { appendCallUsage } from '../cli/lib/model-call-usage.js';
import { legacyRunDir, RUN_FILES } from '../cli/lib/session-group-paths.js';
import { CoreLogImporter } from '../skills/dashboard/src/lib/core-log-importer.js';
import { createRuntimeInfer } from '../skills/dashboard/src/lib/infer-runtime.js';
import { Store } from '../skills/dashboard/src/lib/store.js';
import { costRows, otherCostByCaller, summarizeOtherCost, usageTokenRows } from '../skills/dashboard/src/lib/workbench/cost-query.js';

test('runtime inference usage contributes to instance and Other totals', async t => {
  const config = { runtimeModelPrices: { codex: { fixture: { input: 2, output: 10, cacheRead: 1, cacheCreation: 3 } } } };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-infer-usage-'));
  let store;
  let importer;
  t.after(async () => {
    await importer?.stop();
    store?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  store = new Store(path.join(root, 'dashboard.db'));
  importer = new CoreLogImporter({ store, zylosDir: root, config });
  const env = { ZYLOS_DIR: root };
  const file = path.join(legacyRunDir(env), RUN_FILES.MODEL_CALLS);
  const rows = () => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trimEnd().split('\n') : [];
  const usage = { input_tokens: 100, output_tokens: 5 };
  const runtimeInfer = createRuntimeInfer({
    loadCore: name => ({
      'runtime/run-model.js': { runModel: async () => 'answer' },
      'model-call-usage.js': { appendCallUsage },
    })[name],
    log() {},
  });
  const plan = { env, runtime: { id: 'codex', infer: {
    prepare: () => ({ decode: text => ({
      text, usage, entries: [{ model: 'fixture', usage: { ...usage, cached_input_tokens: 20 } }],
    }) }),
  } } };
  const bounds = { since: '1970-01-01T00:00:00Z', until: '2099-01-01T00:00:00Z', bucket: 'total' };
  const totals = scope => {
    const query = { ...bounds, ...scope };
    const [tokens] = usageTokenRows(store, query);
    return {
      input: tokens?.inputTokens ?? 0,
      output: tokens?.outputTokens ?? 0,
      cost: costRows(store, query)[0]?.value ?? 0,
    };
  };
  const scopes = [{}, { other: true }, { group: 'origin' }, { group: 'another' }];
  const before = scopes.map(totals);
  const beforeCount = rows().length;
  const caller = 'infer:fixture-client';
  assert.deepEqual(await runtimeInfer.run(plan, { model: 'fixture' }, [], {
    signal: new AbortController().signal, deadline: Date.now() + 10000, caller,
  }), { ok: true, text: 'answer', backend: 'fixture', usage });
  assert.equal(rows().length - beforeCount, 1);
  const source = (await importer.discover()).find(source => source.stream === 'model-calls');
  assert.deepEqual(source, { stream: 'model-calls', file });
  await importer.importStream(source);
  const point = store.db.prepare("SELECT * FROM metric_points WHERE source = 'model_call'").get();
  assert.equal(point.metric_name, 'usage_event');
  assert.equal(JSON.parse(point.dimensions).caller, caller);
  const cost = (80 * 2 + 20 * 1 + 5 * 10) / 1e6;
  for (const [index, scope] of scopes.entries()) {
    const after = totals(scope);
    assert.deepEqual({
      input: after.input - before[index].input,
      output: after.output - before[index].output,
      cost: after.cost - before[index].cost,
    }, 'group' in scope ? { input: 0, output: 0, cost: 0 } : { input: 100, output: 5, cost });
  }
  // Other's breakdown names the calling component and adds up to the Other total.
  const other = summarizeOtherCost(otherCostByCaller(store, bounds));
  const item = other.breakdown.find(entry => entry.key === 'component:fixture-client');
  assert.equal(item?.name, 'fixture-client');
  assert.ok(Math.abs(item.cost - cost) < 1e-12, `${item.cost} ≈ ${cost}`);
  assert.ok(Math.abs(other.total - totals({ other: true }).cost) < 1e-12);
});
