import assert from 'node:assert/strict';
import { test } from 'node:test';
import { effortAfterModelChange } from '../public/js/runtime-ui.js';

test('changing models retains a compatible effort and restores the saved effort when returning', () => {
  const saved = ['low', 'medium', 'high', 'xhigh'];
  const alternate = ['low', 'medium', 'high'];
  const cleared = effortAfterModelChange(alternate, 'xhigh');
  assert.equal(cleared, '');
  assert.equal(effortAfterModelChange(saved, cleared, 'xhigh'), 'xhigh');
  assert.equal(effortAfterModelChange(saved, 'low', 'xhigh'), 'low');
});
