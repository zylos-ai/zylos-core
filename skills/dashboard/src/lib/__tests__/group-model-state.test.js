import test from 'node:test';
import assert from 'node:assert/strict';
import { hasModelMismatch, groupRestartState } from '../group-model-state.js';

test('a confirmed mismatch for the same launched override does not require restart', () => {
  const override = { mode: 'override', runtime: 'example', model: 'model-a', effort: 'high' };
  const row = { presence: 'running', side: 'running', launchConfig: override, desired: { ...override } };
  assert.deepEqual(groupRestartState(row, false, true, false),
    { modelMismatch: true, pendingRestart: false });
  assert.deepEqual(groupRestartState(row, false, true, true),
    { modelMismatch: true, pendingRestart: true });
  for (const desired of [
    { ...override, model: 'model-b' },
    { ...override, effort: 'low' },
    { ...override, runtime: 'other' },
    { mode: 'default', runtime: 'example' },
    null,
  ]) {
    assert.deepEqual(groupRestartState({ ...row, desired }, false, true, false),
      { modelMismatch: false, pendingRestart: true });
  }
  assert.equal(hasModelMismatch('starting', override, override, false), false);
  assert.equal(hasModelMismatch('running', null, override, false), false);
  assert.equal(hasModelMismatch('running', { mode: 'default' }, override, false), false);
  for (const match of [null, undefined, true]) {
    assert.equal(hasModelMismatch('running', override, override, match), false);
  }
});
