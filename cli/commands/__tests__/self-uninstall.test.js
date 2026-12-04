import assert from 'node:assert/strict';
import test from 'node:test';
import { confirmDataRemoval } from '../self-uninstall.js';

test('forced self-uninstall preserves data unless purge is requested', async () => {
  assert.equal(await confirmDataRemoval({ force: true, purge: false }), false);
  assert.equal(await confirmDataRemoval({ force: true, purge: true }), true);
});
