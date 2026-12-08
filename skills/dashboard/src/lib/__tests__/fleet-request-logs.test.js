import assert from 'node:assert/strict';
import test from 'node:test';
import { FleetPoller } from '../fleet-poller.js';

function fixture(t) {
  const name = 'peer';
  const requests = [];
  const warnings = [];
  const timers = new Map();
  let now = 0;
  let reply = () => Response.json({ token: 'fixture-token' });
  const poller = new FleetPoller({
    fleet: { agents: [{ name, base_url: 'https://peer.example.test', read_api_key: 'fixture-key' }] },
  }, {
    now: () => now,
    setTimeout: (callback, delay) => {
      const timer = Symbol();
      timers.set(timer, { callback, at: now + delay });
      return timer;
    },
    clearTimeout: timer => timers.delete(timer),
    fetch: (url, options) => {
      requests.push({ url, id: options.headers['X-Request-Id'] });
      return reply(options);
    },
    log: (level, line) => { if (level === 'warn') warnings.push(line); },
  });
  t.after(() => poller.stop());
  return {
    poller, agent: poller.agents[0], requests, warnings, timers,
    respond: handler => { reply = handler; },
    advance: milliseconds => {
      now += milliseconds;
      for (const { callback, at } of [...timers.values()]) {
        if (at <= now) callback();
      }
    },
  };
}

test('every Fleet transport sends a fresh request ID', async t => {
  const { poller, agent, requests, warnings } = fixture(t);
  await poller._ensureToken(agent);
  await poller._fetchObject(agent, 'token', '/api/instance');
  await poller._fetchHealth(agent, 'Bearer token');
  await poller._fetchChat(agent, 'token');
  await poller._fetchStream(agent, 'token');
  assert.deepEqual(requests.map(request => new URL(request.url).pathname), [
    '/api/auth/token', '/api/instance', '/api/health', '/api/conversations', '/api/stream',
  ]);
  for (const { id } of requests) assert.match(id, /^[0-9a-f]{12}$/);
  assert.equal(new Set(requests.map(request => request.id)).size, 5);
  assert.equal(warnings.length, 0);
});

test('Fleet warnings correlate slow responses, HTTP failures and network deadlines with the sent IDs', async t => {
  const f = fixture(t);
  const { poller, agent, requests, warnings } = f;
  f.respond(() => {
    f.advance(1000);
    return new Response();
  });
  await poller._fetchObject(agent, 'token', '/api/instance?private=1');
  f.respond(() => new Response(null, { status: 503 }));
  await poller._fetchHealth(agent, 'Bearer token');
  f.respond(() => { throw new TypeError('fixture transport error'); });
  await assert.rejects(poller._fetchObject(agent, 'token', '/api/groups'));
  f.respond(({ signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    f.advance(poller.timeoutMs);
  }));
  await assert.rejects(poller._fetchStream(agent, 'token'), { reason: 'timeout' });
  assert.equal(warnings.length, 4);
  assert.match(warnings[0], /request slow .*path=\/api\/instance status=200 duration_ms=1000 /);
  assert.match(warnings[1], /request failed .*path=\/api\/health status=503 /);
  assert.match(warnings[2], /request failed .*path=\/api\/groups reason=unreachable /);
  assert.match(warnings[3], /request failed .*path=\/api\/stream reason=timeout /);
  for (const [i, warning] of warnings.entries()) assert.ok(warning.endsWith(`req_id=${requests[i].id}`));
});

test('Fleet warning windows group by agent, path and outcome and clear on stop', async t => {
  const f = fixture(t);
  const { poller, agent, warnings, timers } = f;
  f.respond(() => new Response(null, { status: 503 }));
  await poller._fetchObject(agent, 'token', '/api/instance?first=1');
  await poller._fetchObject(agent, 'token', '/api/instance?second=1');
  await poller._fetchHealth(agent, 'Bearer token');
  f.respond(() => new Response(null, { status: 401 }));
  await poller._fetchObject(agent, 'token', '/api/instance');
  assert.equal(warnings.length, 3);
  f.advance(59_999);
  assert.equal(warnings.length, 3);
  f.advance(1);
  assert.equal(warnings.length, 4);
  assert.match(warnings[3], /repeated requests .*path=\/api\/instance status=503 repeats=1 /);
  assert.doesNotMatch(warnings[3], /req_id=/);
  await poller._fetchObject(agent, 'token', '/api/instance');
  assert.equal(timers.size, 1);
  poller.stop();
  assert.equal(timers.size, 0);
});

test('a late request completion cannot restart a warning window after Fleet stops', async t => {
  const f = fixture(t);
  let finish;
  f.respond(() => new Promise(resolve => { finish = resolve; }));
  const request = f.poller._fetchObject(f.agent, 'token', '/api/instance');
  f.poller.stop();
  finish(new Response(null, { status: 503 }));
  await request;
  assert.equal(f.timers.size, 0);
  assert.equal(f.warnings.length, 0);
});
