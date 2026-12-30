import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { openReadStore } from '../cli/lib/c4-read-store.js';
import { createConfigHandler, parseConfigArgs } from '../skills/comm-bridge/scripts/c4-config-handler.js';
import { fixture as c4Fixture } from '../skills/comm-bridge/scripts/__tests__/c4-v2-test-helpers.js';
import { createGroupConfig, projectCredentialConfig } from '../skills/dashboard/src/lib/workbench/group-config.js';
import { createGroupSnapshot } from '../skills/dashboard/src/lib/workbench/group-snapshot.js';
import { createGroupsApi } from '../skills/dashboard/src/lib/workbench/groups-api.js';

// Cross-module group detail, C4 configuration and save/readback boundary.
// Run for changes to group config reads, snapshot identity or readback. Skip
// unrelated presentation changes. The runner isolates HOME, ZYLOS_DIR, PM2_HOME
// and TMPDIR. The fixture owns its SQLite DB and starts no sockets or child processes.
test('group detail reuses Core config reads and its captured running state after a save', { timeout: 5000 }, async t => {
  const engine = 'telegram:engine', model = 'telegram:model', inherited = 'telegram:inherited';
  const keys = [engine, model, inherited];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-group-config-'));
  let db;
  t.after(() => {
    if (db?.open) db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(root, '.zylos'));
  fs.mkdirSync(path.join(root, 'comm-bridge'));
  fs.writeFileSync(path.join(root, '.zylos/config.json'), JSON.stringify({ runtime: 'claude', session_mode: 'multi' }));
  const fixture = c4Fixture(t, {}, path.join(root, 'comm-bridge/c4.db'));
  db = fixture.db;
  const { store } = fixture;
  for (const key of keys) store.insertConversation('in', 'telegram', 'fixture', 'hello', { groupName: key.slice(9) });
  store.setSessionRuntimeConfig({ sessionGroup: engine, runtime: 'codex' });
  store.setSessionModelConfig({ sessionGroup: model, runtime: 'claude', model: 'fixture-model', effort: 'high' });

  const identity = { present: true, ready: false, runtime: 'claude', runId: 'fixture-run',
    launchConfig: { runtime: 'claude', mode: 'default' } };
  const starting = { hasProcess: true, identityVerified: true, ready: false, runId: identity.runId, launchConfig: identity.launchConfig };
  const batch = { mode: 'multi', sessionMode: 'multi', observations: new Map([
    [engine, { identity, target: { ...identity, rawF2: { ZYLOS_SESSION_GROUP: engine } },
      status: { valid: false, reason: 'starting' }, usage: { valid: false } }],
    ['origin', { identity: { present: false }, status: { valid: false, reason: 'not_running' }, usage: { valid: false } }],
  ]) };
  const workbench = createGroupSnapshot({ zylosDir: root, store: { latestEventByType: () => null, queryEvents: () => [] },
    sessionObservations: { get: async () => batch,
      reader: { readRuntimeHealth: async () => ({ missing: true }), readAccountUsage: async () => null } },
    readEvents: async () => ({ groups: new Map(), restarts: 0 }),
  });
  const handle = createConfigHandler({ store, readSessionMode: () => 'multi',
    observeRunning: ({ sessionGroup }) => sessionGroup === engine ? starting : { hasProcess: false } });
  const commands = [];
  const groupConfig = createGroupConfig({ zylosDir: root, loadCoreModule: async name =>
    name === 'config.js' ? { readSessionMode: () => ({ mode: 'multi' }) } : { openReadStore },
  // Core's list always has the engine's built-in login; a saved credential of another engine must not be offered.
  loadCredentials: async () => ({ listCredentials: async ({ runtime }) => ({ ok: true, data: [
    { id: 'builtin', runtime, name: 'Built-in', kind: 'builtin', builtin: true },
    { id: 'otherengine1', runtime: runtime === 'claude' ? 'codex' : 'claude', name: 'Other', kind: 'api-key', builtin: false },
  ] }) }),
  execute: async (command, args) => {
    commands.push([command, ...args]);
    const { request } = parseConfigArgs(args[1], args.slice(2));
    return { stdout: JSON.stringify(await handle(args[1], request)) };
  } });
  const api = createGroupsApi({ workbench, groupConfig });
  const read = key => api.detail(key, new URLSearchParams('include=config'));
  const compare = async key => {
    const { config: { credential, credentialError, ...config }, launchConfig } = await read(key);
    const runtime = await handle('runtime', { action: 'get', sessionGroup: key });
    const model = await handle('model', { action: 'get', sessionGroup: key, runtime: runtime.data.resolved.runtime });
    const core = await handle('credential', { action: 'get', sessionGroup: key, runtime: runtime.data.resolved.runtime });
    // The detail shows Core's credential read for the resolved engine, offering only that engine's credentials.
    assert.equal(credentialError, undefined);
    assert.deepEqual(credential, projectCredentialConfig(core.data, [{ id: 'builtin', name: 'Built-in', kind: 'builtin' }]));
    assert.deepEqual([credential.configured, credential.resolved], [null, { id: 'builtin', source: 'builtin' }]);
    assert.deepEqual(config, { runtime, model, modelOverrides: store.listOverridesForGroups([key]).model
      .map(({ runtime, model, effort }) => ({ runtime, model, effort })) });
    if (key === engine) {
      assert.equal(launchConfig, null);
      assert.deepEqual(config.runtime.data.running, { status: 'pending', runId: starting.runId, launchConfig: starting.launchConfig });
    }
    return config;
  };
  for (const key of [...keys, 'origin']) await compare(key);
  assert.deepEqual(commands, []);

  assert.equal((await groupConfig.submit(model, { kind: 'model', runtime: 'claude', model: 'updated', effort: 'low' })).ok, true);
  await workbench.getSnapshot(undefined, { fresh: true });
  assert.equal((await compare(model)).model.data.desired.model, 'updated');
  assert.deepEqual(commands.map(command => command.slice(0, 4)), [['zylos', 'group', 'model', 'set']]);

  const missing = await groupConfig.get('telegram:missing');
  assert.equal(missing.runtime.error.code, 'SESSION_GROUP_NOT_FOUND');
  assert.equal(missing.model, null);
  assert.equal(commands.length, 1);
});
