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

export function publicWebRequestPath(target) {
  if (target.includes('#') || target.includes('\\')) return null;
  if (target.startsWith('/')) return target.startsWith('//') ? null : target;
  const absolute = /^(https?:\/\/[^/?#]+)([/?].*)?$/i.exec(target);
  if (!absolute) return null;
  if (!URL.canParse(absolute[1])) return null;
  const origin = new URL(absolute[1]);
  if (!origin.hostname || origin.username || origin.password) return null;
  const suffix = absolute[2] ?? '/';
  if (suffix.startsWith('//')) return null;
  return suffix.startsWith('?') ? '/' + suffix : suffix;
}

export async function forwardPublicWeb(req, { res, head, socketPath, requestPath, check }) {
  const headers = forwardHeaders(req.headers);
  delete headers['x-zylos-public-route'];
  if (head) Object.assign(headers, { connection: 'Upgrade', upgrade: 'websocket' });
  const client = req.socket;
  const upstream = http.request({ socketPath, method: req.method, path: requestPath, headers, agent: false });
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
      if (head) upstream.end();
      else req.pipe(upstream);
    });
  } finally {
    client.off('close', disconnect);
  }
}
