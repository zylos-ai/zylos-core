import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import * as childProcess from 'node:child_process';
import test from 'node:test';
import { hashPassword } from '../src/lib/auth.js';
import { StateEngine } from '../src/lib/state-engine.js';
import { EventLoopMonitor } from '../src/lib/event-loop-monitor.js';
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
  let server, internal, engine;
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
  // Collects SSE events until `count` arrived, plus any that follow within a short settle window.
  const streamEvents = async (route, headers, count) => {
    const res = await open(route, headers);
    streams.push(res);
    assert.equal(res.statusCode, 200, route);
    const events = [];
    let buffer = '';
    let reached;
    const enough = new Promise(resolve => { reached = resolve; });
    res.setEncoding('utf8');
    res.on('data', chunk => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const name = /^event: (.+)$/m.exec(frame)?.[1];
        if (name) events.push({ name, data: JSON.parse(/^data: (.*)$/m.exec(frame)[1]) });
      }
      if (events.length >= count) reached();
    });
    await enough;
    await new Promise(resolve => setTimeout(resolve, 300));
    res.destroy();
    return events;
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

  await t.test('missing or malformed context and unregistered routes fail closed', async () => {
    await refusedWith('/api/instance', trusted(null), 'SANDBOX_CONTEXT_INVALID');
    await refusedWith('/api/instance', trusted('instance.read, groups.read'), 'SANDBOX_CONTEXT_INVALID');
    await refusedWith('/api/instance', trusted('instance.read', 'discord'), 'SANDBOX_CONTEXT_INVALID');
    const all = trusted('instance.read,groups.read,usage.read,schedules.read,stream.read');
    for (const route of ['/api/keys', '/api/sandbox/profiles', '/api/auth/token', '/api/groups/g/messages',
      '/api/components', '/api/observer/sessions', '/api/fleet', '/api/conversations']) {
      await refusedWith(route, all, 'API_NOT_REGISTERED');
    }
    await refusedWith('/api/usage/summary', trusted('instance.read'), 'API_NOT_ALLOWED');
    await refusedWith('/api/groups', trusted('groups.read', null), 'SANDBOX_CHANNEL_REQUIRED');
    await refusedWith('/api/stream', trusted('stream.read'), 'API_NOT_ALLOWED');
    await refusedWith('/api/stream?chat=x', trusted('instance.read,stream.read'), 'API_NOT_ALLOWED');
  });

  await t.test('instance reads return only the whitelisted view', async () => {
    const { status, body } = await internalJson('/api/instance', trusted('instance.read'));
    assert.equal(status, 200);
    assertInstanceView(body);
  });

  await t.test('stream events follow the granted combination', async () => {
    const instanceOnly = await streamEvents('/api/stream', trusted('instance.read,stream.read'), 1);
    assert.deepEqual(names(instanceOnly), ['instance']);
    for (const event of instanceOnly) assertInstanceView(event.data);
    const groupsOnly = await streamEvents('/api/stream', trusted('groups.read,stream.read'), 1);
    assert.deepEqual(names(groupsOnly), ['groups']);
    const both = await streamEvents('/api/stream', trusted('instance.read,groups.read,stream.read'), 2);
    assert.deepEqual(names(both), ['groups', 'instance']);
    for (const event of both.filter(entry => entry.name === 'instance')) assertInstanceView(event.data);
  });
});
