import http from 'node:http';
import { lstat, unlink } from 'node:fs/promises';
import { listenPrivate } from '../private-socket.js';
import { createConnection } from 'node:net';

export const bodyLimit = 32 * 1024;
export const requestTimeout = 5_000;

export function json(res, status, data) {
  if (res.destroyed || res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
  res.end(JSON.stringify(data));
}

export async function readBody(req, limit = bodyLimit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw rpcError(413, 'REQUEST_BODY_TOO_LARGE');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readJson(req, limit = bodyLimit) {
  const value = JSON.parse((await readBody(req, limit)).toString('utf8'));
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) throw new Error('Expected a JSON object');
  return value;
}

export function rpcError(status, code) {
  return Object.assign(new Error(code), { status, code });
}

export function makeServer(handler, {
  admit = () => true, connect, upgrade, keepAlive = false, bodyTimeout = requestTimeout,
} = {}) {
  const sockets = new Set();
  const server = http.createServer({
    headersTimeout: requestTimeout,
    requestTimeout: bodyTimeout,
    connectionsCheckingInterval: 1000,
    maxHeaderSize: 8192,
    keepAliveTimeout: keepAlive ? 5000 : 1000,
  }, (req, res) => {
    if (!req.socket.gatewayReady) return;
    Promise.resolve().then(() => handler(req, res)).catch(error => {
      json(res, error.status ?? 500, { code: error.status ? error.code : 'GATEWAY_ERROR' });
    });
  });
  if (!keepAlive) server.maxRequestsPerSocket = 1;
  server.on('connection', socket => {
    if (!admit(socket)) {
      socket.setTimeout(250, () => socket.destroy());
      socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    sockets.add(socket);
    const deadline = setTimeout(() => socket.destroy(), requestTimeout);
    socket.once('close', () => {
      clearTimeout(deadline);
      sockets.delete(socket);
    });
    // Handlers clear the setup deadline only once an authorized stream is ready.
    socket.gatewayReady = () => clearTimeout(deadline);
  });
  server.on('connect', (req, socket, head) => socket.gatewayReady && connect ? connect(req, socket, head) : socket.end());
  server.on('upgrade', (req, socket, head) => socket.gatewayReady && upgrade ? upgrade(req, socket, head) : socket.destroy());
  return {
    server,
    async close() {
      for (const socket of sockets) socket.destroy();
      if (server.listening) await new Promise(resolve => server.close(resolve));
    },
  };
}

export async function listen(server, file) {
  if (Buffer.byteLength(file) > 107) throw new Error('Sandbox gateway socket path is too long');
  const existing = await lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing) {
    if (!existing.isSocket() || existing.uid !== process.getuid()) throw new Error('Unsafe gateway socket path');
    await new Promise((resolve, reject) => {
      const probe = createConnection(file);
      probe.setTimeout(500, () => probe.destroy(new Error('Gateway socket probe timed out')));
      probe.once('connect', () => {
        probe.destroy();
        reject(new Error('Gateway socket already active'));
      });
      probe.once('error', error => error.code === 'ECONNREFUSED' ? resolve() : reject(error));
    });
    await unlink(file);
  }
  await listenPrivate(server, file);
}

export function tunnel(client, upstream, head, response) {
  client.once('error', () => upstream.destroy());
  upstream.once('error', () => client.destroy());
  client.once('close', () => upstream.destroy());
  upstream.once('close', () => client.destroy());
  client.gatewayReady();
  client.write(response);
  if (head.length) upstream.write(head);
  client.pipe(upstream).pipe(client);
}

export function write101AndTunnel(client, upstream, rawHeaders, head, firstBytes) {
  const lines = ['HTTP/1.1 101 Switching Protocols'];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    lines.push(rawHeaders[i] + ': ' + rawHeaders[i + 1]);
  }
  tunnel(client, upstream, head, Buffer.concat([Buffer.from(lines.join('\r\n') + '\r\n\r\n'), firstBytes]));
}
