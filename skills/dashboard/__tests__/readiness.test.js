import assert from 'node:assert/strict';
import test from 'node:test';
import { readReadiness } from '../src/lib/readiness.js';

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
