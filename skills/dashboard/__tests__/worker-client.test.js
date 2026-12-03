import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkerClient } from '../src/lib/worker-client.js';

test('a worker is replaced after a timeout or crash and subsequent requests succeed', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = createWorkerClient({
    workerURL: new URL('./fixtures/worker-client-probe.js', import.meta.url),
    timeoutMs: 1000,
    failure: () => null,
  });
  t.after(() => client.close());

  const first = await client.run({ action: 'reply' });
  assert.ok(first > 0);
  const stalled = client.run({ action: 'wait' });
  t.mock.timers.tick(1000);
  assert.equal(await stalled, null);
  const second = await client.run({ action: 'reply' });
  assert.ok(second > 0);
  assert.notEqual(second, first);

  const crashed = client.run({ action: 'crash' });
  const queued = client.run({ action: 'reply' });
  assert.equal(await crashed, null);
  const third = await queued;
  assert.ok(third > 0);
  assert.notEqual(third, second);
  assert.equal(await client.run({ action: 'reply' }), third);
});
