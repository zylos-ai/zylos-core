import { healthTarget } from '../../../../cli/lib/runtime-credential.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MessageRouter, validRouteRequest } from '../message-router.js';

const request = (overrides = {}) => ({ version: 2, type: 'route', requestId: 'req-1', channel: 'telegram', endpoint: 'ep1',
  componentName: 'telegram', sessionGroup: 'telegram:one', noReply: false, receivedAt: 1792000000000, ...overrides });
function fixture(t, overrides = {}) {
  const cacheDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'route-test-'));
  t.after(() => fs.rmSync(cacheDirectory, { recursive: true, force: true }));
  const states = { claude: { health: 'ok', reason: '', scheduling: {} }, codex: { health: 'unavailable', reason: 'heartbeat_timeout', scheduling: {} } };
  const calls = { probes: [], notify: [], targets: [] };
  const coordinator = { store: ({runtime}) => ({ read: () => states[runtime] }), notifyUserMessage: ({runtime}) => { calls.notify.push(runtime); return false; } };
  const router = new MessageRouter({ healthCoordinator: coordinator, cacheDirectory,
    resolveHealthTarget: group => { calls.targets.push(group); return healthTarget(group === 'telegram:two' ? 'codex' : 'claude'); },
    requestProbe: async ({runtime}) => calls.probes.push(runtime), ...overrides });
  return { router, states, calls, coordinator, cacheDirectory };
}

test('v2 route requests require valid routing fields', () => {
  for (const field of ['componentName', 'sessionGroup', 'channel', 'endpoint', 'receivedAt', 'noReply']) {
    const input = request(); delete input[field]; assert.equal(validRouteRequest(input), false, field);
  }
  assert.equal(validRouteRequest(request({ coreSide: true })), false);
  assert.equal(validRouteRequest(request({ coreSide: true, coreSource: 'scheduler' })), true);
  assert.equal(validRouteRequest(request({ sessionGroup: '../bad' })), false);
});
test('transition holds before target resolution or probe', async t => {
  const f = fixture(t, { getModeTransition: () => ({ phase: 'gating' }) });
  const result = await f.router.route(request());
  assert.equal(result.decision, 'pending'); assert.equal(result.transitionHold, true);
  assert.deepEqual(f.calls.targets, []); assert.deepEqual(f.calls.probes, []);
});
test('a saved credential login notification accelerates its rate-limit check without inbound traffic', async t => {
  const f = fixture(t);
  const target = healthTarget('codex', 'fixture00001');
  f.states[target.runtime] = { health: 'rate_limited', reason: 'rate_limit_detected',
    scheduling: { cooldownUntil: Date.now() + 60_000 } };
  const notify = t.mock.method(f.coordinator, 'notifyUserMessage', () => true);
  await f.router.notifyAuthCompleted({ version: 1, type: 'auth_completed', requestId: 'replacement',
    runtime: target.runtime, credential: target.credential });
  assert.equal(notify.mock.callCount(), 1);
  assert.deepEqual(notify.mock.calls[0].arguments, [target, { force: true }]);
  assert.deepEqual(f.calls.targets, []);
});

test('rate limit is pending; non-noReply acceleration runs before cache', async t => {
  const f = fixture(t); f.states.claude.health = 'rate_limited'; f.states.claude.reason = 'rate_limit_detected';
  f.coordinator.notifyUserMessage = ({runtime}) => { assert.equal(runtime, 'claude'); f.calls.notify.push(runtime); return true; };
  f.router.writeNegativeCache(healthTarget('claude'), 'rate_limited', 'rate_limit_detected');
  const result = await f.router.route(request());
  assert.deepEqual(f.calls.probes, ['claude']); assert.deepEqual(f.calls.notify, ['claude']);
  assert.equal(result.decision, 'pending'); assert.equal(result.recovered, true); assert.equal(result.userMessage, undefined);
});
test('unavailable and legacy health states queue and still accelerate recovery', async t => {
  const f = fixture(t);
  for (const health of ['unavailable', 'recovering', 'down']) {
    f.states.codex.health = health;
    const result = await f.router.route(request({ sessionGroup: 'telegram:two' }));
    assert.equal(result.health, 'unavailable', health);
    assert.equal(result.decision, 'pending', health);
    assert.equal(result.userMessage, undefined, health);
  }
  assert.deepEqual(f.calls.notify, ['codex', 'codex', 'codex']);
});
test('auth failure queues immediately without waiting for the adapter, even on rejection', { timeout: 1000 }, async t => {
  let checks = 0;
  let reject;
  const held = new Promise((_resolve, fail) => { reject = fail; });
  const logs = [];
  const f = fixture(t, { checkAuth: () => { checks++; return held; }, log: message => logs.push(message) });
  f.states.claude.health = 'auth_failed';
  const result = await f.router.route(request());
  assert.equal(result.decision, 'pending'); assert.equal(result.health, 'auth_failed');
  assert.equal(result.auth, undefined);
  assert.equal((await f.router.route(request({ coreSide: true, coreSource: 'scheduler' }))).decision, 'pending');
  assert.equal((await f.router.route(request({ noReply: true, channel: 'system', componentName: null, sessionGroup: 'origin' }))).decision, 'pending');
  assert.equal(checks, 1);
  reject(new Error('adapter failed'));
  await new Promise(resolve => setImmediate(resolve));
  assert.match(logs[0], /authentication check failed/);
});

for (const outcome of [{ status: 'failure' }, { status: 'uncertain' }, { timedOut: true }, { status: 'success' }]) {
  test(`auth route queues regardless of check result ${JSON.stringify(outcome)}`, async t => {
    const f = fixture(t, { checkAuth: () => outcome });
    f.states.claude.health = 'auth_failed';
    const result = await f.router.route(request());
    assert.equal(result.decision, 'pending');
    assert.equal(result.auth, undefined);
  });
}

