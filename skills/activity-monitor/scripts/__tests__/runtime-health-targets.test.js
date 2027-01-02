import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { healthTarget } from '../../../../cli/lib/runtime-credential.js';
import { readRuntimeHealth } from '../../../../cli/lib/session-state-reader.js';
import { RuntimeHealthCoordinator } from '../runtime-health.js';

const builtin = healthTarget('claude');
const alternate = healthTarget('claude', 'x');
const now = 1800000000000;
const groups = new Map([['telegram:a', builtin], ['telegram:b', alternate]]);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'credential-health-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scenes = [];
  const health = new RuntimeHealthCoordinator({
    zylosDir: root, now: () => now, resolveHealthTarget: group => groups.get(group),
    listScenes: () => scenes, probeInFlight: target => target.credential === 'builtin' && scenes.length > 0,
  });
  const setHealth = (target, status, cooldownUntil = 0) => {
    const store = health.store(target);
    const state = store.read();
    state.health = status;
    state.scheduling.cooldownUntil = cooldownUntil;
    store.write(state);
  };
  const request = (sessionGroup, fields = {}) => health.registerStartAttempt({
    version: 1, type: 'start_attempt', requestId: 'sa-1800000000000-123456789abc',
    runtime: 'claude', sessionGroup, runId: randomUUID(), ...fields,
  });
  return { root, scenes, health, setHealth, request };
}

test('builtin and alternate health files retain independent state and round-trip through the reader', t => {
  const f = fixture(t);
  const previousRoot = process.env.ZYLOS_DIR;
  process.env.ZYLOS_DIR = f.root;
  t.after(() => {
    if (previousRoot === undefined) delete process.env.ZYLOS_DIR;
    else process.env.ZYLOS_DIR = previousRoot;
  });
  f.setHealth(builtin, 'auth_failed');
  const directory = path.join(f.root, 'activity-monitor', 'runtime-health');
  const original = fs.readFileSync(path.join(directory, 'claude.json'), 'utf8');
  f.setHealth(alternate, 'rate_limited', now / 1000 + 60);
  assert.deepEqual(fs.readdirSync(directory).sort(), ['claude.json', 'claude.x.json']);
  assert.equal(fs.readFileSync(path.join(directory, 'claude.json'), 'utf8'), original);
  assert.equal(readRuntimeHealth('claude').health, 'auth_failed');
  assert.equal(readRuntimeHealth('claude', 'x').health, 'rate_limited');
});

test('startup admission isolates cooldowns, live scenes and recovery budgets by credential', async t => {
  const f = fixture(t);
  f.setHealth(builtin, 'rate_limited', now / 1000 + 60);
  assert.equal((await f.request('telegram:a')).code, 'rate_limit_cooldown');
  assert.equal((await f.request('telegram:b', { credential: 'x' })).result, 'not_restricted');
  assert.equal(f.health.store(alternate).read().health, 'ok');

  f.setHealth(alternate, 'unavailable');
  f.scenes.push({ ...builtin, sessionGroup: 'telegram:a', runId: randomUUID() });
  assert.equal((await f.request('telegram:b', { credential: 'x' })).result, 'registered');
  assert.equal((await f.request('telegram:a', { credential: 'builtin' })).code, 'scene_present');
  assert.equal(f.health.store(builtin).read().scheduling.restartFailureCount, 0);
  assert.equal(f.health.store(alternate).read().scheduling.restartFailureCount, 1);
  assert.equal(f.health.registeredAttempt(builtin), null);
  assert.equal(f.health.registeredAttempt(alternate).sessionGroup, 'telegram:b');
});

test('login recovery clears only the selected credential and its restart list', async t => {
  const f = fixture(t);
  const scenes = [...groups].map(([sessionGroup, target]) => ({ ...target, sessionGroup, runId: randomUUID() }));
  for (const [target, other] of [[builtin, alternate], [alternate, builtin]]) {
    for (const item of [target, other]) {
      f.setHealth(item, 'auth_failed');
      assert.equal(await f.health.beginAuthRecovery(item, { status: 'success' }, scenes), true);
    }
    const selected = scenes.filter(scene => scene.credential === target.credential);
    const untouched = scenes.filter(scene => scene.credential === other.credential);
    assert.deepEqual(f.health.authTargets(target), selected);
    assert.equal(await f.health.completeAuthRecovery(target, { isGone: scene => selected.some(item => item.runId === scene.runId) }), true);
    assert.equal(f.health.store(target).read().health, 'ok');
    assert.deepEqual(f.health.authTargets(target), []);
    assert.equal(f.health.store(other).read().health, 'auth_failed');
    assert.deepEqual(f.health.authTargets(other), untouched);
    await f.health.completeAuthRecovery(other, { isGone: () => true });
  }
});
