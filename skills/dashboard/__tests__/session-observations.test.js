import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionObservations, createInstancePayloadReader } from '../src/lib/session-observations.js';

test('instance reads reuse the real sample age and coalesce one expired observation', async () => {
  let clock = 0, reads = 0;
  let finish;
  const observation = () => {
    reads++;
    return new Promise(resolve => { finish = () => resolve(new Map([['origin', {}]])); });
  };
  const provider = createSessionObservations({ now: () => clock, loadCoreModule: async name => name === 'config.js'
    ? { readSessionMode: () => ({ mode: 'multi' }) }
    : { readSessionStates: observation } });
  const tick = async () => { while (reads === 0 || !finish) await new Promise(resolve => setImmediate(resolve)); };
  const initial = provider.get();
  await tick();
  finish();
  const first = await initial;
  finish = null;
  clock = 5000;
  for (const result of await Promise.all([provider.get({ maxAgeMs: 5000 }), provider.get({ maxAgeMs: 5000 })])) {
    assert.equal(result, first);
  }
  assert.equal(reads, 1);
  clock++;
  const expired = [provider.get({ maxAgeMs: 5000 }), provider.get({ maxAgeMs: 5000 }), provider.get()];
  await tick();
  assert.equal(reads, 2);
  finish();
  const [next, second, third] = await Promise.all(expired);
  assert.equal(next.sampledAt, 5001);
  assert.equal(next, second);
  assert.equal(next, third);
});

test('instance response assembles current operations per request with reused observation', async () => {
  let operation = null;
  const batches = [];
  const read = createInstancePayloadReader({
    refreshDashboardState: async options => { batches.push(options); },
    scheduleTz: async () => {},
    buildInstancePayload: () => ({ operation_in_progress: operation }),
  });
  assert.equal((await read()).operation_in_progress, null);
  operation = { action: 'switch-runtime', runtime: 'codex' };
  assert.deepEqual((await read()).operation_in_progress, operation);
  operation = null;
  assert.equal((await read()).operation_in_progress, null);
  assert.deepEqual(batches, Array(3).fill({ maxAgeMs: 5000 }));
});
