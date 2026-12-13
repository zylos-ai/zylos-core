import assert from 'node:assert/strict';
import test from 'node:test';
import { componentUpdate, updatesPayload } from '../catalog.js';

test('component update availability compares the saved target with the installed version', () => {
  const cached = { current: '2.40.2', latest: '2.41.0', updateAvailable: true };

  assert.equal(componentUpdate('2.40.2', cached).updateAvailable, true);
  assert.equal(componentUpdate('2.41.0', cached).updateAvailable, false);
  assert.equal(componentUpdate('2.42.0', cached).updateAvailable, false);
  assert.equal(componentUpdate('2.41.0-beta.6', { ...cached, updateAvailable: false }).updateAvailable, true);
});

test('component update availability falls back to the cached flag when versions cannot be compared', () => {
  assert.equal(componentUpdate('dev', { latest: '2.41.0', updateAvailable: true }).updateAvailable, true);
  assert.equal(componentUpdate('dev', { latest: '2.41.0', updateAvailable: false }).updateAvailable, false);
});

test('the available updates summary uses the live component registry', () => {
  const cached = { components: {
    openmax: { current: '2.39.0', latest: '2.41.0', updateAvailable: true },
    removed: { current: '1.0.0', latest: '1.1.0', updateAvailable: true },
  } };

  const { available } = updatesPayload(cached, { openmax: { version: '2.40.2' } });
  assert.deepEqual(available, [{ name: 'openmax', current: '2.40.2', latest: '2.41.0' }]);
  assert.equal(updatesPayload(cached, { openmax: { version: '2.41.0' } }).available.length, 0);
});
