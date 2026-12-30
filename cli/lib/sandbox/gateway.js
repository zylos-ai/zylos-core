import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export function sandboxGatewayRequest(root, action, id, {
  signal, retryWindowMs = 5000, retryDelayMs = 100,
} = {}) {
  const data = action === 'health' ? undefined : JSON.stringify({ id });
  const send = () => new Promise((resolve, reject) => {
    const request = http.request({
      socketPath: path.join(root, 'sandbox/admin.sock'),
      path: '/admin/' + action,
      method: data ? 'POST' : 'GET', signal: AbortSignal.timeout(5000),
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {},
    }, response => {
      response.on('error', reject);
      response.resume();
      response.on('end', () => {
        if (response.statusCode === 200 || (action === 'unregister' && [204, 404].includes(response.statusCode))) resolve();
        else reject(new Error('Sandbox gateway ' + action + ' returned HTTP ' + response.statusCode));
      });
    });
    request.on('error', reject);
    request.end(data);
  });
  return action === 'register' ? registerWhenReady(send, { signal, retryWindowMs, retryDelayMs }) : send();
}

// PM2 can start the runner before admin.sock is listening. The stop signal
// cancels the retry wait while each request keeps its own timeout.
async function registerWhenReady(send, { signal, retryWindowMs, retryDelayMs }) {
  const deadline = performance.now() + retryWindowMs;
  for (;;) {
    signal?.throwIfAborted();
    try {
      await send();
    } catch (error) {
      signal?.throwIfAborted();
      // Only a failed connect guarantees the gateway never received the POST.
      if (error.syscall !== 'connect' || !['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw error;
      try {
        await delay(Math.min(retryDelayMs, remaining), undefined, { signal });
      } catch (delayError) {
        signal?.throwIfAborted();
        throw delayError;
      }
      signal?.throwIfAborted();
      if (performance.now() >= deadline) throw error;
      continue;
    }
    signal?.throwIfAborted();
    return;
  }
}
