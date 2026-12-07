import assert from 'node:assert/strict';
import * as childProcess from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';

import { AuthGate } from '../skills/dashboard/src/lib/auth.js';
import { EventLoopMonitor } from '../skills/dashboard/src/lib/event-loop-monitor.js';
import { StateEngine } from '../skills/dashboard/src/lib/state-engine.js';
import { VersionChecker } from '../skills/dashboard/src/lib/version-checker.js';

// Run for HTTP request correlation and timing changes. Uses the official runner's
// isolated directories, private Dashboard database and a random loopback port.
test('Dashboard request timing', { timeout: 10_000 }, async t => {
  let clock = 0;
  let engine, server, respond;
  const logs = [];
  const intervals = [];
  const originalInterval = globalThis.setInterval;
  t.after(async () => {
    server?.closeAllConnections();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await server?.closeAttachments?.();
    for (const timer of intervals) clearInterval(timer);
    engine?.stopSnapshotTimer();
    engine?.store.close();
  });
  t.mock.method(console, 'error', message => {
    if (message.startsWith('[http] slow')) logs.push(message);
  });
  t.mock.method(performance, 'now', () => clock);
  t.mock.method(globalThis, 'setInterval', (...args) => {
    const timer = originalInterval(...args);
    intervals.push(timer);
    return timer;
  });
  t.mock.method(EventLoopMonitor.prototype, 'start', function () { return this; });
  t.mock.method(VersionChecker.prototype, 'start', () => {});
  t.mock.module('node:child_process', { namedExports: { ...childProcess,
    execFileSync: () => '1.0.0', execFile: () => assert.fail('CLI child forbidden') } });
  t.mock.module('../skills/dashboard/src/lib/state-engine.js', { namedExports: {
    StateEngine: class extends StateEngine { constructor(...args) { super(...args); engine = this; } },
  } });
  t.mock.method(AuthGate.prototype, 'handle', (_req, res) => respond(res));
  const { createServer } = await import('../skills/dashboard/src/index.js');
  server = createServer();
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;

  function request(path, id, handle, { abortBeforeResponse = false } = {}) {
    let client, closed;
    return new Promise((resolve, reject) => {
      respond = res => {
        closed = once(res, 'close');
        handle(res);
        if (abortBeforeResponse) client.destroy();
        return true;
      };
      client = http.get(origin + path, { headers: { 'X-Request-Id': id } }, async response => {
        const result = { status: response.statusCode, id: response.headers['x-request-id'] };
        response.destroy();
        await closed;
        resolve(result);
      });
      client.setTimeout(1000, () => client.destroy(new Error('fixture request timed out')));
      client.on('error', error => {
        if (abortBeforeResponse && error.code === 'ECONNRESET' && closed) closed.then(resolve, reject);
        else reject(error);
      });
    });
  }

  await t.test('fast responses echo validated IDs without a warning', async () => {
    const response = await request('/api/instance', 'Peer_1.abc-2', res => {
      clock += 999;
      res.end('ok');
    });
    assert.deepEqual(response, { status: 200, id: 'Peer_1.abc-2' });
    assert.equal(logs.length, 0);
  });

  await t.test('slow closes log the pathname and distinguish completion from abort', async () => {
    const response = await request('/api/instance?private=1', 'bad:id', res => {
      clock += 1000;
      res.end('ok');
    });
    assert.deepEqual(response, { status: 200, id: undefined });
    assert.match(logs.at(-1), /path=\/api\/instance status=200 aborted=false duration_ms=1000 req_id=-$/);
    await request('/api/instance?private=2', 'a1b2c3d4e5f6', () => { clock += 1000; },
      { abortBeforeResponse: true });
    assert.match(logs.at(-1), /path=\/api\/instance status=0 aborted=true duration_ms=1000 req_id=a1b2c3d4e5f6$/);
    assert.equal(logs.length, 2);
  });

  await t.test('SSE measures the handshake and ignores the lifetime of an established stream', async () => {
    const establish = res => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': connected\n\n');
    };
    await request('/api/stream', 'stream-fast', res => {
      establish(res);
      clock += 5_000;
    });
    assert.equal(logs.length, 2);
    await request('/api/stream?chat=1', 'stream-slow', res => {
      clock += 1000;
      establish(res);
    });
    assert.match(logs.at(-1), /path=\/api\/stream status=200 aborted=false duration_ms=1000 req_id=stream-slow$/);
    await request('/api/stream', 'stream-abort', () => { clock += 1000; },
      { abortBeforeResponse: true });
    assert.match(logs.at(-1), /path=\/api\/stream status=0 aborted=true duration_ms=1000 req_id=stream-abort$/);
    assert.equal(logs.length, 4);
  });
});
