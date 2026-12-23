import test from 'node:test';
import assert from 'node:assert/strict';
import { checkModelAvailability } from '../model-availability.js';

test('live model availability distinguishes missing choices from unavailable catalogs', async () => {
  const root = '/unused';
  const loadForSave = async () => ({
    models: [{ id: 'model-a' }, { id: 'model-b' }],
    effortsByModel: { 'model-a': ['high'], 'model-b': [] },
  });
  const catalog = { loadForSave };
  const check = (model, effort, source = catalog) => checkModelAvailability(source, root, model, effort);
  assert.deepEqual(await check('missing', 'high'), { available: false });
  assert.deepEqual(await check('model-a', 'low'), { available: false });
  assert.deepEqual(await check('model-a', 'high'), { available: true });
  assert.deepEqual(await check('model-b', 'not_applicable'), { available: true });
  assert.deepEqual(await check('model-b', 'high'), { available: false });
  assert.deepEqual(await check('model-a', 'high', {}), { available: null });
  const error = Object.assign(new Error('Catalog timed out'), { code: 'timeout' });
  const fail = async () => { throw error; };
  const unavailable = { available: null, catalog_error: { code: 'timeout', message: 'Catalog timed out' } };
  assert.deepEqual(await check('model-a', 'high', { loadForSave: fail }), unavailable);

  const roles = [
    { models: [{ variants: [{ id: 'variant-a' }] }] },
    { models: [{ variants: [{ id: 'variant-b' }] }] },
  ];
  const custom = (selections, choices = async () => roles) => ({
    sessionModel: { describe: () => ({ selections }), choices, effort: 'not_applicable' },
    loadForSave: fail,
  });
  assert.deepEqual(await check('custom', 'not_applicable', custom(['variant-a', ''])), { available: true });
  assert.deepEqual(await check('custom', 'not_applicable', custom(['variant-b', ''])), { available: false });
  assert.deepEqual(await check('custom', 'high', custom(['variant-a', 'variant-b'])), { available: false });
  assert.deepEqual(await check('custom', 'not_applicable', custom(['variant-a', ''], async () => null)), { available: false });
  assert.deepEqual(await check('custom', 'not_applicable', custom(['variant-a', ''], fail)), unavailable);
});
