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

for (const waitForExit of [false, true]) {
  test(`recycle finishes the active request before handing off queued work (waitForExit=${waitForExit})`, { timeout: 5000 }, async t => {
    const started = Promise.withResolvers();
    const postMessage = Worker.prototype.postMessage;
    let oldWorker;
    let oldThread;
    let exited = false;
    let exitAtNextRequest;
    t.mock.method(Worker.prototype, 'postMessage', function (message) {
      if (message.action === 'hold') {
        oldWorker = this;
        oldThread = this.threadId;
        this.once('exit', () => { exited = true; });
        this.once('message', acknowledgment => {
          if (acknowledgment.held) started.resolve();
        });
      } else if (message.action === 'reply' && exitAtNextRequest === undefined) {
        exitAtNextRequest = exited;
      }
      return postMessage.call(this, message);
    });
    const client = createWorkerClient({
      workerURL: new URL('./fixtures/worker-client-probe.js', import.meta.url),
      timeoutMs: 4000,
      failure: () => null,
      waitForExit,
    });
    t.after(() => client.close());

    const active = client.run({ action: 'hold' });
    await started.promise;
    const queued = client.run({ action: 'reply' });
    client.recycle();
    postMessage.call(oldWorker, { action: 'release' });
    assert.equal(await active, oldThread);
    const nextThread = await queued;
    assert.ok(nextThread > 0);
    assert.notEqual(nextThread, oldThread);
    if (waitForExit) assert.equal(exitAtNextRequest, true);
    assert.equal(await client.run({ action: 'reply' }), nextThread);
  });
}

for (const action of ['wait', 'crash', 'close']) {
  test(`recycle pending when active work ends through ${action}`, { timeout: 5000 }, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const client = createWorkerClient({
      workerURL: new URL('./fixtures/worker-client-probe.js', import.meta.url),
      timeoutMs: 1000,
      failure: () => null,
    });
    t.after(() => client.close());
    const first = await client.run({ action: 'reply' });
    const active = client.run({ action: action === 'close' ? 'wait' : action });
    client.recycle();
    if (action === 'wait') t.mock.timers.tick(1000);
    if (action === 'close') {
      const queued = client.run({ action: 'reply' });
      client.close();
      assert.equal(await queued, null);
      assert.equal(await active, null);
      assert.equal(await client.run({ action: 'reply' }), null);
      return;
    }
    assert.equal(await active, null);
    const next = await client.run({ action: 'reply' });
    assert.ok(next > 0);
    assert.notEqual(next, first);
    assert.equal(await client.run({ action: 'reply' }), next);
  });
}
