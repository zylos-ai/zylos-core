import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { credentialDirectory } from '../../../cli/lib/credentials/store.js';
import { checkRuntimeAuth, readReadiness } from '../src/lib/readiness.js';
import { CoreState } from '../src/lib/core-state.js';

test('Check sign-in probes the configured default independently of local login', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-auth-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtime = 'codex', id = 'fixture00001';
  const dir = credentialDirectory(root, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    v: 1, id, runtime, name: 'Fixture', kind: 'login', rev: '1111111111111111', baseUrl: null,
  }));
  const file = path.join(root, '.zylos', 'config.json');
  let local = 'failure', saved = true;
  const calls = [];
  const check = () => checkRuntimeAuth(runtime, root, async () => ({
    auth: { checkAuth: options => { calls.push(options); return { status: local }; } },
    credentials: { kinds: { login: {} }, verify: credential => { calls.push(credential.id); return { ok: saved }; } },
  }));
  fs.writeFileSync(file, JSON.stringify({ default_credentials: { [runtime]: id } }));
  assert.equal(await check(), 'success');
  local = 'success';
  saved = false;
  assert.equal(await check(), 'failure');
  fs.writeFileSync(file, JSON.stringify({ default_credentials: { [runtime]: 'builtin' } }));
  assert.equal(await check(), 'success');
  fs.writeFileSync(file, '{');
  assert.equal(await check(), 'uncertain');
  assert.deepEqual(calls, [id, id, { root }]);
});

function fixture({ mode = 'single', health = { missing: true }, responsive = true, config = { state: 'missing' } } = {}) {
  const calls = [], healthReads = [];
  return { calls, healthReads, load: async name => {
    calls.push(name);
    if (name === 'config.js') return { readSessionMode: () => ({ mode, keyPresent: mode !== null }), readZylosConfigStrict: () => config };
    if (name === 'am-sock-client.js') return { submit: async (request, options) => {
      assert.equal(request.version, 0);
      assert.equal(request.type, 'restart_all');
      assert.deepEqual(options, { replyMaxMs: 3000 });
      return responsive ? { kind: 'rejected', reply: { code: 'invalid_request' } } : { kind: 'timeout' };
    } };
    if (name === 'session-state-reader.js') return {
      readLiveIdentity: async () => { calls.push('identity'); return { present: false }; },
      readRuntimeHealth: async (runtime, credential) => {
        healthReads.push([runtime, credential]);
        return typeof health === 'function' ? health(runtime, credential) : health;
      },
    };
    throw new Error('Unexpected module');
  } };
}

test('health projection preserves known states and excludes every other record field', async () => {
  for (const health of ['ok', 'auth_failed', 'rate_limited', 'unavailable', 'down', 'recovering']) {
    const result = await readReadiness(fixture({ health: { health, pid: 123, reason: '/private/path', runId: 'secret-run', hook: { tool: 'private-tool' } } }));
    assert.equal(result.ready, true);
    assert.deepEqual(result.runtime_health, { claude: { source: 'record', health }, codex: { source: 'record', health }, agy: { source: 'record', health } });
    assert.deepEqual(Object.keys(result).sort(), ['ready', 'reason', 'runtime_health', 'session_mode', 'session_running']);
    assert.doesNotMatch(JSON.stringify(result), /private|secret|pid|hook|tool|runId/);
  }
});

// Each engine's readiness health is its default credential's, the one a new session starts with: the reader gets
// (engine, default) explicitly, and an engine without a default gets the built-in login.
test('readiness reads each engine at its default credential and treats an unreadable config as unknown', async () => {
  const health = (runtime, credential) => ({ health: credential === 'yyyyyyyyyyyy' ? 'ok' : 'auth_failed' });
  const f = fixture({ health, config: { state: 'ok', config: { default_credentials: { claude: 'yyyyyyyyyyyy' } } } });
  const result = await readReadiness(f);
  assert.deepEqual(f.healthReads, [['claude', 'yyyyyyyyyyyy'], ['codex', 'builtin'], ['agy', 'builtin']]);
  assert.deepEqual(result.runtime_health, { claude: { source: 'record', health: 'ok' },
    codex: { source: 'record', health: 'auth_failed' }, agy: { source: 'record', health: 'auth_failed' } });
  const broken = fixture({ health, config: { state: 'error', error: new Error('bad json') } });
  assert.deepEqual((await readReadiness(broken)).runtime_health, { claude: { source: 'unreadable', health: null },
    codex: { source: 'unreadable', health: null }, agy: { source: 'unreadable', health: null } });
  assert.deepEqual(broken.healthReads, []);
});

// Origin's health is that of its own run (its launch configuration's credential) or, with no process, of the target
// Core resolves for it; neither is the engine default the readiness above reads.
test('Origin reads the credential it runs on, or its resolved target when offline', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-health-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const reads = [];
  const reader = { readRuntimeHealth: async (runtime, credential) => { reads.push([runtime, credential]); return { health: 'ok' }; } };
  let observation = { identity: { present: true, ready: true, runtime: 'claude', runId: 'run-1', sessionId: 'session-1',
    launchConfig: { runtime: 'claude', mode: 'default', credential: 'bbbbbbbbbbbb' } }, status: { valid: false, reason: 'not_sampled' }, usage: { valid: false } };
  const sessionObservations = {
    get: async () => ({ mode: 'multi', sessionMode: 'multi', group: 'origin', observations: new Map([['origin', observation]]), reader }),
    resolveOfflineHealthTarget: async group => { assert.equal(group, 'origin'); return { runtime: 'codex', credential: 'cccccccccccc' }; },
  };
  const state = new CoreState({ zylosDir: root, sessionObservations, accountUsageCache: { read: async () => null } });
  await state.refresh({ fresh: true });
  observation = { identity: { present: false }, status: { valid: false, reason: 'not_running' }, usage: { valid: false } };
  await state.refresh({ fresh: true });
  assert.deepEqual(reads, [['claude', 'bbbbbbbbbbbb'], ['codex', 'cccccccccccc']]);
});
