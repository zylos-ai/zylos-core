import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sandboxGatewayRequest } from '../sandbox/gateway.js';

const linux = { skip: process.platform !== 'linux', timeout: 6000 };

async function fixture(t, status) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'reg-'));
  const socket = path.join(root, 'sandbox/admin.sock');
  const received = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    received.push([req.method, req.url, body]);
    res.writeHead(status).end();
  });
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(path.dirname(socket));
  return { root, socket, server, received };
}

test('register waits for the gateway to start and sends the run ID once', linux, async t => {
  const { root, socket, server, received } = await fixture(t, 200);
  // Start listening only after the first real socket connection has failed.
  const request = http.request;
  t.mock.method(http, 'request', (...args) => {
    const pending = request(...args);
    pending.once('error', error => {
      if (error.code === 'ENOENT' && !server.listening) server.listen(socket);
    });
    return pending;
  });

  await sandboxGatewayRequest(root, 'register', 'run-1');
  assert.deepEqual(received, [['POST', '/admin/register', '{"id":"run-1"}']]);
});

test('register does not replay a request rejected by the gateway', linux, async t => {
  const { root, socket, server, received } = await fixture(t, 503);
  server.listen(socket);
  await once(server, 'listening');

  await assert.rejects(sandboxGatewayRequest(root, 'register', 'run-2'), /HTTP 503/);
  assert.equal(received.length, 1);
});

test('an unavailable gateway does not delay health checks or unregister', linux, async t => {
  const { root } = await fixture(t, 200);
  const request = t.mock.method(http, 'request');
  for (const action of ['health', 'unregister']) {
    await assert.rejects(sandboxGatewayRequest(root, action, 'run-3'), { code: 'ENOENT' });
  }
  assert.equal(request.mock.callCount(), 2);
});
