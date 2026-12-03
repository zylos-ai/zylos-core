import { parentPort, threadId } from 'node:worker_threads';

parentPort.on('message', ({ action, id }) => {
  if (action === 'crash') throw new Error('worker crash for test');
  if (action === 'reply') parentPort.postMessage({ id, result: threadId });
});
