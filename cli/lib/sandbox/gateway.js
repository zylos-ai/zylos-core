import http from 'node:http';
import path from 'node:path';

export function sandboxGatewayRequest(root, action, id) {
  const data = action === 'health' ? undefined : JSON.stringify({ id });
  return new Promise((resolve, reject) => {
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
}
