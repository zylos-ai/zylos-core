import http from 'node:http';
import { tunnel } from './gateway-http.js';

const hopHeaders = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'proxy-connection'];

function forwardHeaders(input) {
  const headers = { ...input };
  const connectionHeaders = String(headers.connection ?? '').toLowerCase().split(',').map(value => value.trim());
  for (const key of [...hopHeaders, ...connectionHeaders]) delete headers[key];
  return headers;
}

export async function forwardPublicWeb(req, { res, head, socketPath, check }) {
  const headers = forwardHeaders(req.headers);
  delete headers['x-zylos-public-route'];
  if (head) Object.assign(headers, { connection: 'Upgrade', upgrade: 'websocket' });
  const client = req.socket;
  const upstream = http.request({ socketPath, method: req.method, path: req.url, headers, agent: false });
  const disconnect = () => upstream.destroy();
  client.once('close', disconnect);
  try {
    await new Promise((resolve, reject) => {
      upstream.once('error', reject);
      upstream.once('upgrade', (response, socket, firstBytes) => {
        try {
          check();
          if (!head || response.headers.upgrade?.toLowerCase() !== 'websocket') throw new Error('Invalid upgrade');
          const lines = ['HTTP/1.1 101 Switching Protocols'];
          for (let i = 0; i < response.rawHeaders.length; i += 2) {
            lines.push(response.rawHeaders[i] + ': ' + response.rawHeaders[i + 1]);
          }
          tunnel(client, socket, head, Buffer.concat([Buffer.from(lines.join('\r\n') + '\r\n\r\n'), firstBytes]));
          resolve();
        } catch (error) {
          socket.destroy();
          reject(error);
        }
      });
      upstream.once('response', response => {
        try {
          check();
          if (!res) throw new Error('Upgrade rejected by component');
          res.writeHead(response.statusCode, forwardHeaders(response.headers));
          response.once('error', error => { res.destroy(); reject(error); });
          response.once('end', resolve);
          response.pipe(res);
        } catch (error) {
          response.destroy();
          reject(error);
        }
      });
      upstream.once('close', resolve);
      client.gatewayReady();
      upstream.setTimeout(30_000, () => upstream.destroy(new Error('Component response timed out')));
      if (head) upstream.end();
      else req.pipe(upstream);
    });
  } finally {
    client.off('close', disconnect);
  }
}
