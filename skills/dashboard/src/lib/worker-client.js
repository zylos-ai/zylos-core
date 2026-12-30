import { Worker } from 'node:worker_threads';

// One worker handles requests in order. Each deadline covers queue time and
// execution. A stuck worker is replaced before the next queued request starts.
export function createWorkerClient({ workerURL, workerData, timeoutMs, failure, waitForExit = false }) {
  let worker;
  let recycleTarget;
  let active;
  let retiring;
  let sequence = 0;
  let closed = false;
  const queue = [];

  function retire() {
    const previous = worker;
    worker = undefined;
    if (!previous) return;
    if (recycleTarget === previous) recycleTarget = undefined;
    const termination = previous.terminate();
    if (waitForExit) {
      retiring = termination.then(() => {
        retiring = undefined;
        pump();
      });
    }
  }

  function finish(job, result) {
    if (job.done) return;
    job.done = true;
    clearTimeout(job.timer);
    if (active === job) active = undefined;
    else {
      const index = queue.indexOf(job);
      if (index !== -1) queue.splice(index, 1);
    }
    job.resolve(result);
  }

  function startWorker() {
    const current = new Worker(workerURL, { workerData });
    worker = current;
    current.on('message', (message) => {
      if (worker !== current || !active || message.id !== active.id) return;
      finish(active, message.result);
      if (recycleTarget === current) retire();
      pump();
    });
    const failed = () => {
      if (worker !== current) return;
      retire();
      if (active) finish(active, failure());
      pump();
    };
    current.on('messageerror', failed);
    current.on('error', failed);
    current.on('exit', failed);
  }

  function pump() {
    if (closed || active || retiring) return;
    if (queue.length === 0) {
      worker?.unref();
      return;
    }
    active = queue.shift();
    try {
      if (!worker) startWorker();
      worker.ref();
      worker.postMessage({ ...active.payload, id: active.id });
    } catch {
      retire();
      finish(active, failure());
      pump();
    }
  }

  return {
    run(payload) {
      if (closed)
        return Promise.resolve(failure());
      return new Promise((resolve) => {
        const job = { id: ++sequence, payload, resolve, done: false };
        job.timer = setTimeout(() => {
          if (job.done) return;
          if (active === job) retire();
          finish(job, failure());
          pump();
        }, timeoutMs);
        queue.push(job);
        pump();
      });
    },
    recycle() {
      if (!worker) return;
      if (active) recycleTarget = worker;
      else retire();
    },
    close() {
      closed = true;
      retire();
      if (active) finish(active, failure());
      while (queue.length) finish(queue[0], failure());
      return retiring;
    },
  };
}
