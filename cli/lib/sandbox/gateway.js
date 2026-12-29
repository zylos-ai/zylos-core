import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const REGISTER_RETRY_WINDOW_MS = 2000;
const REGISTER_RETRY_DELAY_MS = 100;

export function sandboxGatewayRequest(root, action, id) {
  const data = action === 'health' ? undefined : JSON.stringify({ id });
  const signal = AbortSignal.timeout(5000);
  const send = () => new Promise((resolve, reject) => {
    const request = http.request({
      socketPath: path.join(root, 'sandbox/admin.sock'),
      path: '/admin/' + action,
      method: data ? 'POST' : 'GET', signal,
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
  return action === 'register' ? registerWhenReady(send, signal) : send();
}

// PM2 can start the runner before admin.sock is listening. The runner does
// not pass its stop signal, so keep the retry window short.
async function registerWhenReady(send, signal) {
  const deadline = performance.now() + REGISTER_RETRY_WINDOW_MS;
  for (;;) {
    try {
      return await send();
    } catch (error) {
      // Only a failed connect guarantees the gateway never received the POST.
      if (error.syscall !== 'connect' || !['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
      if (performance.now() + REGISTER_RETRY_DELAY_MS >= deadline) throw error;
      await delay(REGISTER_RETRY_DELAY_MS, undefined, { signal });
      if (performance.now() >= deadline) throw error;
    }
  }
}
