import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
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


test('a timed-out worker exits before the next request starts when waiting for exit', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const terminationGate = Promise.withResolvers();
  const originalTerminate = Worker.prototype.terminate;
  const originalPostMessage = Worker.prototype.postMessage;
  const client = createWorkerClient({
    workerURL: new URL('./fixtures/worker-client-probe.js', import.meta.url),
    timeoutMs: 1000,
    failure: () => null,
    waitForExit: true,
  });
  t.after(async () => {
    terminationGate.resolve();
    await client.close();
  });

  let oldWorker;
  let oldWorkerExited = false;
  let nextRequestSawExit;
  t.mock.method(Worker.prototype, 'postMessage', function (message) {
    if (message.action === 'wait') {
      oldWorker = this;
      this.once('exit', () => { oldWorkerExited = true; });
    }
    if (message.action === 'reply' && oldWorker) nextRequestSawExit = oldWorkerExited;
    return originalPostMessage.call(this, message);
  });
  t.mock.method(Worker.prototype, 'terminate', function () {
    // Hold the real worker alive to model a thread that cannot exit immediately.
    if (this === oldWorker) return terminationGate.promise.then(() => originalTerminate.call(this));
    return originalTerminate.call(this);
  });

  const firstThread = await client.run({ action: 'reply' });
  assert.ok(firstThread > 0);
  const stalled = client.run({ action: 'wait' });
  t.mock.timers.tick(1000);
  assert.equal(await stalled, null);
  const next = client.run({ action: 'reply' });
  assert.equal(nextRequestSawExit, undefined);

  terminationGate.resolve();
  const nextThread = await next;
  assert.equal(nextRequestSawExit, true);
  assert.ok(nextThread > 0);
  assert.notEqual(nextThread, firstThread);
});
