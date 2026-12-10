import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import * as childProcess from 'node:child_process';
import test from 'node:test';
import Database from '../../comm-bridge/scripts/sqlite-driver.js';
import { hashPassword } from '../src/lib/auth.js';
import { StateEngine } from '../src/lib/state-engine.js';
import { EventLoopMonitor } from '../src/lib/event-loop-monitor.js';
import { SseHub } from '../src/lib/sse.js';
import { VersionChecker } from '../src/lib/version-checker.js';
import { listenSandboxInternal } from '../src/lib/sandbox/internal-channel.js';

// HTTP integration of the sandbox internal channel: the real createServer handlers behind the internal socket, and
// the TCP listener ignoring forged sandbox headers. Run for internal-channel, sandbox route table, instance view or
// stream projection changes. Private fixture root, random loopback port and a socket under the fixture; no CLI, PM2,
// tmux or production data. Requests have a 3s limit and the case a 20s limit.
test('the internal socket serves granted sandbox reads and TCP ignores sandbox headers', { timeout: 20000 }, async t => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-http-'));
  const data = path.join(fixtureRoot, 'components/dashboard');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({
    auth: { enabled: true, password: hashPassword('sandbox-test-password') },
  }));
  const previousRoot = process.env.ZYLOS_DIR;
  const timers = [], originalInterval = globalThis.setInterval;
  const streams = [];
  let server, internal, engine, hub;
  t.after(async () => {
    if (previousRoot === undefined) delete process.env.ZYLOS_DIR;
    else process.env.ZYLOS_DIR = previousRoot;
    for (const stream of streams) stream.destroy();
    internal?.closeAllConnections();
    if (internal?.listening) await new Promise(resolve => internal.close(resolve));
    server?.closeAllConnections();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await server?.closeAttachments?.();
    for (const timer of timers) clearInterval(timer);
    engine?.stopSnapshotTimer();
    engine?.store.close();
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  });
  t.mock.method(globalThis, 'setInterval', (...args) => {
    const timer = originalInterval(...args); timers.push(timer); return timer;
  });
  t.mock.method(EventLoopMonitor.prototype, 'start', function () { return this; });
  t.mock.method(VersionChecker.prototype, 'start', () => {});
  t.mock.module('node:child_process', { namedExports: { ...childProcess,
    execFileSync: () => '1.0.0', execFile: () => assert.fail('CLI child forbidden') } });
  t.mock.module('../src/lib/state-engine.js', { namedExports: {
    StateEngine: class extends StateEngine { constructor(...args) { super(...args); engine = this; } },
  } });
  t.mock.module('../src/lib/sse.js', { namedExports: {
    SseHub: class extends SseHub { constructor(...args) { super(...args); hub = this; } },
  } });
  const snapshot = {
    readAt: Date.now(), listKnown: true, instance: { pool: { used: 2, capacity: 4 } },
    rows: [
      { sessionGroup: 'telegram:own', c4: { componentName: 'telegram' }, presence: 'running',
        live: { status: { valid: true, state: 'idle' } } },
      { sessionGroup: 'openmax:foreign', c4: { componentName: 'openmax' }, presence: 'running',
        live: { status: { valid: true, state: 'busy' } }, working: { on: true } },
    ],
  };
  t.mock.module('../src/lib/workbench/group-snapshot.js', { namedExports: {
    createGroupSnapshot: () => ({ getSnapshot: async () => snapshot, getCachedSnapshot: () => snapshot }),
  } });
  process.env.ZYLOS_DIR = fixtureRoot;
  const { createServer } = await import(`../src/index.js?sandbox-internal=${Date.now()}`);
  server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  internal = await listenSandboxInternal(fixtureRoot, server.sandboxInternal);
  const socketPath = path.join(fixtureRoot, 'sandbox/dashboard-internal.sock');
  assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(socketPath)).mode & 0o777, 0o700);

  const trusted = (actions, channel = 'telegram') => ({
    'X-Zylos-Sandbox-Source': 'component:telegram',
    ...(channel ? { 'X-Zylos-Sandbox-Channel': channel } : {}),
    ...(actions === null ? {} : { 'X-Zylos-Sandbox-Actions': actions }),
  });
  const open = (route, headers) => new Promise((resolve, reject) => {
    const req = http.get({ socketPath, path: route, headers, timeout: 3000 }, resolve);
    req.once('timeout', () => req.destroy(new Error('request timed out: ' + route)));
    req.once('error', reject);
  });
  const internalJson = async (route, headers) => {
    const res = await open(route, headers);
    let body = '';
    for await (const chunk of res) body += chunk;
    return { status: res.statusCode, body: JSON.parse(body) };
  };
  const refusedWith = async (route, headers, code) => {
    const { status, body } = await internalJson(route, headers);
    assert.equal(status, 403, route);
    assert.equal(body.error.code, code, route);
  };
  const streamEvents = async (route, headers, initialCount, onInitial) => {
    const res = await open(route, headers);
    streams.push(res);
    assert.equal(res.statusCode, 200, route);
    const events = [];
    let buffer = '';
    let reached, reject;
    const published = new Promise((resolve, fail) => { reached = resolve; reject = fail; });
    const timeout = setTimeout(() => reject(new Error('stream publication timed out')), 3000);
    res.once('error', reject);
    res.setEncoding('utf8');
    res.on('data', chunk => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const name = /^event: (.+)$/m.exec(frame)?.[1];
        if (!name) continue;
        const data = JSON.parse(/^data: (.*)$/m.exec(frame)[1]);
        events.push({ name, data });
        if (events.length === initialCount) onInitial();
        if (name === 'instance' && data.agent?.name === 'Updated fixture') reached();
      }
    });
    try {
      await published;
      return events;
    } finally {
      clearTimeout(timeout);
      res.destroy();
    }
  };
  const names = events => [...new Set(events.map(event => event.name))].sort();
  const assertInstanceView = data => {
    assert.deepEqual(Object.keys(data).sort(), ['agent', 'default_runtime', 'defaults', 'resources', 'runtimeHealth',
      'services', 'session_mode', 'tz', 'versions']);
    assert.deepEqual(Object.keys(data.agent).sort(), ['avatar_version', 'color', 'name']);
    assert.deepEqual(Object.keys(data.session_mode), ['sessionMode']);
  };

  await t.test('TCP requests with forged sandbox headers still need a session', async () => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const res = await fetch(origin + '/api/instance', { signal: AbortSignal.timeout(3000), headers: trusted(
      'instance.read,groups.read,usage.read,schedules.read,stream.read') });
    assert.equal(res.status, 401);
    await res.arrayBuffer();
  });

  // The route table itself is covered by internal-channel.test.js; the chat refusal lives in the server's stream handler.
  await t.test('the stream handler refuses chat subscriptions', async () => {
    await refusedWith('/api/stream?chat=1', trusted('instance.read,stream.read'), 'API_NOT_ALLOWED');
  });

  await t.test('instance reads return only the whitelisted view', async () => {
    const { status, body } = await internalJson('/api/instance', trusted('instance.read'));
    assert.equal(status, 200);
    assertInstanceView(body);
  });

  await t.test('only the counts grant reads or subscribes to instance-wide counts', async () => {
    const { status, body } = await internalJson('/api/groups/counts', trusted('groups.counts', null));
    assert.equal(status, 200);
    assert.equal(body.running.states.working, 1);
    assert.equal(body.running.states.idle, 1);
    assert.deepEqual(body.pool, { used: 2, capacity: 4 });
    let initialClients = 0;
    const onInitial = () => {
      if (++initialClients !== 2) return;
      const updated = { ...snapshot, rows: [snapshot.rows[0], { ...snapshot.rows[1], working: { on: false } }] };
      hub.broadcast('groups', null, updated);
      hub.broadcast('instance', { agent: { name: 'Updated fixture' } });
    };
    const [instanceOnly, both] = await Promise.all([
      streamEvents('/api/stream', trusted('instance.read,groups.read,stream.read'), 1, onInitial),
      streamEvents('/api/stream', trusted('instance.read,groups.counts,stream.read'), 2, onInitial),
    ]);
    assert.deepEqual(names(instanceOnly), ['instance']);
    assert.deepEqual(names(both), ['groups', 'instance']);
    for (const event of [...instanceOnly, ...both].filter(event => event.name === 'instance')) assertInstanceView(event.data);
    const groupEvents = both.filter(event => event.name === 'groups').map(event => event.data);
    assert.deepEqual(groupEvents[0], body);
    assert.deepEqual(groupEvents.at(-1), { ...body, running: { ...body.running,
      states: { ...body.running.states, idle: 2, working: 0 } } });
  });

  await t.test('scheduled task history uses the same channel boundary as task detail', async () => {
    const scheduler = path.join(fixtureRoot, 'scheduler');
    fs.mkdirSync(scheduler);
    const db = new Database(path.join(scheduler, 'scheduler.db'));
    try {
      db.exec(`
        CREATE TABLE tasks (id TEXT PRIMARY KEY, session_component TEXT, session_group_name TEXT, reply_channel TEXT);
        CREATE TABLE task_history (id INTEGER PRIMARY KEY, task_id TEXT, status TEXT, executed_at INTEGER,
          completed_at INTEGER, duration_ms INTEGER, error TEXT);
        INSERT INTO tasks VALUES ('own', 'telegram', 'own', NULL), ('foreign', 'openmax', 'foreign', NULL);
        INSERT INTO task_history VALUES (1, 'own', 'completed', 1, 2, 1000, NULL),
          (2, 'foreign', 'failed', 1, 2, 1000, 'foreign history');
      `);
    } finally {
      db.close();
    }
    const headers = trusted('schedules.read');
    const history = await internalJson('/api/schedules/own/history', headers);
    assert.equal(history.status, 200);
    assert.deepEqual(history.body.items.map(item => item.id), [1]);
    for (const route of ['/api/schedules/foreign', '/api/schedules/foreign/history', '/api/schedules/missing/history']) {
      const denied = await internalJson(route, headers);
      assert.equal(denied.status, 403);
      assert.equal(denied.body.error.code, 'CROSS_CHANNEL_FORBIDDEN');
    }
  });
});
