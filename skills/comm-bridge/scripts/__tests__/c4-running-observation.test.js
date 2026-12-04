import assert from 'node:assert/strict';
import test from 'node:test';
import { SUPPORTED_RUNTIMES } from '../../../../cli/lib/runtime/descriptors.js';
import { runningObservationFromTarget } from '../c4-runtime-observer.js';

test('a verified running observation requires matching scope, run ID and supported launch runtime', () => {
  const scope = { sessionGroup: 'origin', sessionMode: 'single' };
  const [runtime] = SUPPORTED_RUNTIMES;
  const target = { rawF2: { ZYLOS_SESSION_GROUP: 'origin' }, runId: 'fixture-run', ready: false,
    runtime, launchConfig: { runtime, mode: 'default' } };
  const observe = value => runningObservationFromTarget(value, scope, SUPPORTED_RUNTIMES);
  assert.deepEqual(observe(target), {
    hasProcess: true, identityVerified: true, ready: false, runId: target.runId, launchConfig: target.launchConfig,
  });
  assert.equal(observe({ ...target, runId: null }).identityVerified, false);
  assert.equal(observe({ ...target, runtime: 'unsupported', launchConfig: { runtime: 'unsupported', mode: 'default' } }).identityVerified, false);
  assert.equal(observe({ ...target, rawF2: { ZYLOS_SESSION_GROUP: 'chat:other' } }).identityVerified, false);
  assert.equal(observe({ ...target, launchConfig: { runtime: SUPPORTED_RUNTIMES[1], mode: 'default' } }).identityVerified, false);
});
