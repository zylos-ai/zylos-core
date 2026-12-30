import { parentPort, threadId } from 'node:worker_threads';

let heldId;
parentPort.on('message', ({ action, id }) => {
  if (action === 'hold') {
    heldId = id;
    parentPort.postMessage({ held: true });
  }
  if (action === 'release') parentPort.postMessage({ id: heldId, result: threadId });
  if (action === 'crash') throw new Error('worker crash for test');
  if (action === 'reply') parentPort.postMessage({ id, result: threadId });
});
