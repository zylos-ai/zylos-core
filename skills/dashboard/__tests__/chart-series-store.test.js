import assert from 'node:assert/strict';
import test from 'node:test';
import { createChartSeriesStore } from '../public/js/wb/chart-series-store.js';

const prefix = 'zylos-dashboard-chart-series:';
const scope = { authRoot: '/dashboard', instance: 'local', conversationId: 'conversation', messageId: 42, blockId: 'chart' };
const seriesKeys = ['current', 'previous'];
const selection = new Set(['previous']);

function fixture() {
  const entries = new Map();
  const storage = {
    get length() { return entries.size; },
    key: index => [...entries.keys()][index] ?? null,
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value),
    removeItem: key => entries.delete(key)
  };
  return { store: createChartSeriesStore(() => storage), entries };
}

test('chart series selections require and isolate every identity part', () => {
  const { store, entries } = fixture();
  for (const part of Object.keys(scope)) {
    store.save({ ...scope, [part]: null }, selection);
  }
  assert.equal(entries.size, 0);

  store.save(scope, selection);
  assert.deepEqual(store.load(scope, seriesKeys), selection);
  for (const part of Object.keys(scope)) {
    assert.equal(store.load({ ...scope, [part]: 'other' }, seriesKeys).size, 0, part);
  }
  const key = prefix + JSON.stringify(['/dashboard', 'local', 'conversation', '42', 'chart']);
  assert.deepEqual(JSON.parse(entries.get(key)).hidden, ['previous']);
  store.save(scope, new Set());
  assert.equal(entries.size, 0);
});

test('invalid chart series records restore all series', () => {
  const { store, entries } = fixture();
  store.save(scope, selection);
  const [key] = entries.keys();
  const records = [
    '{',
    JSON.stringify({ hidden: 'previous', at: 1 }),
    JSON.stringify({ hidden: ['previous'] }),
    JSON.stringify({ hidden: ['previous', 'unknown'], at: 1 }),
    JSON.stringify({ hidden: seriesKeys, at: 1 })
  ];
  for (const record of records) {
    entries.set(key, record);
    assert.equal(store.load(scope, seriesKeys).size, 0, record);
  }
});

test('saving a chart series preference evicts the oldest of more than 200 records', () => {
  const { store, entries } = fixture();
  entries.set('unrelated-preference', 'keep');
  for (let index = 199; index >= 0; index--) {
    const key = prefix + JSON.stringify(['/dashboard', 'local', 'conversation', String(index), 'chart']);
    entries.set(key, JSON.stringify({ hidden: ['previous'], at: index }));
  }

  store.save({ ...scope, messageId: 200 }, selection);
  assert.equal(entries.size, 201);
  assert.equal(entries.get('unrelated-preference'), 'keep');
  assert.equal(store.load({ ...scope, messageId: 0 }, seriesKeys).size, 0);
  assert.deepEqual(store.load({ ...scope, messageId: 1 }, seriesKeys), selection);
  assert.deepEqual(store.load({ ...scope, messageId: 200 }, seriesKeys), selection);
});
