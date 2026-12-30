import assert from 'node:assert/strict';
import { once } from 'node:events';
import { unlinkSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sandboxGatewayRequest } from '../sandbox/gateway.js';

const linux = { skip: process.platform !== 'linux', timeout: 6000 };

async function fixture(t, status, respond = res => res.writeHead(status).end()) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'reg-'));
  const socket = path.join(root, 'sandbox/admin.sock');
  const received = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    received.push([req.method, req.url, body]);
    respond(res);
  });
  t.after(async () => {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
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

test('register retries a stale socket after connect is refused', linux, async t => {
  const { root, socket, server, received } = await fixture(t, 200);
  const stale = http.createServer();
  stale.listen(socket);
  await once(stale, 'listening');
  // Closing the listener unlinks its original path. Preserve the socket inode.
  await rename(socket, socket + '.stale');
  await new Promise(resolve => stale.close(resolve));
  await rename(socket + '.stale', socket);

  const request = http.request;
  const failures = [];
  t.mock.method(http, 'request', (...args) => {
    const pending = request(...args);
    pending.once('error', error => {
      failures.push(error.code);
      if (error.code === 'ECONNREFUSED') {
        unlinkSync(socket);
        server.listen(socket);
      }
    });
    return pending;
  });

  await sandboxGatewayRequest(root, 'register', 'run-stale', { retryWindowMs: 500, retryDelayMs: 25 });
  assert.deepEqual(failures, ['ECONNREFUSED']);
  assert.deepEqual(received, [['POST', '/admin/register', '{"id":"run-stale"}']]);
});

test('register reports the last connect error without retrying past its deadline', linux, async t => {
  const { root, socket } = await fixture(t, 200);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const request = http.request;
  const failures = [];
  const attemptedAt = [];
  t.mock.method(http, 'request', (...args) => {
    attemptedAt.push(now);
    const pending = request(...args);
    pending.once('error', error => {
      failures.push(error);
      if (failures.length === 2) {
        // The second attempt fails with less than one retry interval left.
        now = 25;
        setImmediate(() => { now = 30; });
      }
      if (failures.length === 3) now = 2000;
    });
    return pending;
  });

  await assert.rejects(sandboxGatewayRequest(root, 'register', 'run-missing', {
    retryWindowMs: 30, retryDelayMs: 10,
  }), error => {
    assert.equal(error, failures.at(-1));
    assert.equal(error.code, 'ENOENT');
    assert.equal(error.message, 'connect ENOENT ' + socket);
    return true;
  });
  assert.deepEqual(attemptedAt, [0, 0]);
  assert.equal(now, 30);
  const [first, second] = timeout.mock.calls;
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[5000], [5000]]);
  assert.notEqual(first.result, second.result);
});

test('register stops during the retry delay with the original reason', linux, async t => {
  const { root, socket, server, received } = await fixture(t, 200);
  const stop = new AbortController();
  const reason = new Error('Stop during registration retry');
  const request = http.request;
  let attempts = 0;
  t.mock.method(http, 'request', (...args) => {
    attempts++;
    const pending = request(...args);
    if (attempts === 1) pending.once('error', () => {
      // Give the error handler a turn to enter its retry delay before aborting.
      setImmediate(() => {
        stop.abort(reason);
        server.listen(socket);
      });
    });
    return pending;
  });

  await assert.rejects(sandboxGatewayRequest(root, 'register', 'run-wait', {
    signal: stop.signal, retryWindowMs: 500, retryDelayMs: 100,
  }), error => error === reason);
  assert.equal(attempts, 1);
  assert.deepEqual(received, []);
});

test('register checks the stop reason after an in-flight request succeeds', linux, async t => {
  const stop = new AbortController();
  const reason = new Error('Stop during registration request');
  const request = t.mock.method(http, 'request');
  let abortedInFlight;
  const { root, socket, server, received } = await fixture(t, 200, res => {
    stop.abort(reason);
    const { signal } = request.mock.calls[0].arguments[0];
    abortedInFlight = signal.aborted;
    res.writeHead(200).end();
  });
  server.listen(socket);
  await once(server, 'listening');

  await assert.rejects(sandboxGatewayRequest(root, 'register', 'run-in-flight', { signal: stop.signal }),
    error => error === reason);
  assert.equal(abortedInFlight, false);
  assert.deepEqual(received, [['POST', '/admin/register', '{"id":"run-in-flight"}']]);
});
