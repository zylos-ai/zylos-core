import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { SupervisorLifecycle } from '../skills/activity-monitor/scripts/supervisor-lifecycle.js';
import { groupCommand } from '../cli/commands/group.js';

const snapshot = JSON.parse(fs.readFileSync(new URL('../cli/lib/model-catalog/models.json', import.meta.url)));

// Covers group CLI saves through the C4 store and both runtime validation paths.
// Run for changes to catalog-backed selection or group model persistence. Skip
// unrelated UI changes. Use the dedicated test user, private tmux and test DB.
test('group model saves validate new selections against the refreshed catalog', { timeout: 10000 }, async t => {
  const root = process.env.ZYLOS_DIR;
  const state = path.join(root, '.zylos');
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ runtime: 'codex', session_mode: 'multi' }));
  const stub = path.join(root, 'codex-fixture');
  fs.writeFileSync(stub, '#!/bin/sh\ncase "$1" in\n--help) echo "  --model <MODEL>" ;;\n--version) echo "codex-cli 2.1.356" ;;\n*) exit 1 ;;\nesac\n', { mode: 0o700 });
  const previousBin = process.env.CODEX_BIN;
  const previousExit = process.exitCode;
  process.env.CODEX_BIN = stub;
  t.after(async () => {
    (await import('../skills/comm-bridge/scripts/c4-db.js')).close();
    if (previousBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = previousBin;
    process.exitCode = previousExit;
  });
  async function group(runtime, ...args) {
    let output = '';
    await groupCommand(['model', ...args, '--group', 'origin', '--runtime', runtime, '--json'], {
      io: { stdout: { write: text => { output += text; } }, stderr: { write: assert.fail } },
    });
    process.exitCode = previousExit;
    return JSON.parse(output);
  }
  const set = (runtime, model, effort) => group(runtime, 'set', '--model', model, '--effort', effort, '--yes');
  const saved = 'gpt-6.1-terra';
  const blocked = 'gpt-6.1-sol';
  const agy = 'gemini-4-carbon';
  const db = await import('../skills/comm-bridge/scripts/c4-db.js');
  const channel = 'catalog-fixture';
  const groupName = 'saved-model';
  fs.mkdirSync(path.join(root, '.claude', 'skills', channel), { recursive: true });
  const { namespace } = db.ensureChannelNamespace(channel);
  db.insertConversation('in', channel, 'fixture', 'fixture', { groupName, status: 'failed' });
  const sessionGroup = `${namespace}:${groupName}`;
  await db.loadModelValidation();
  db.setSessionModelConfig({ sessionGroup, runtime: 'codex', model: saved, effort: 'medium' });

  const first = await set('codex', saved, 'medium');
  assert.equal(first.ok, true, JSON.stringify(first.error));

  const catalog = structuredClone(snapshot);
  catalog.revision++;
  const entry = (runtime, id) => catalog.runtimes[runtime].models.find(model => model.id === id);
  entry('codex', saved).deprecated = true;
  entry('codex', blocked).minRuntimeVersion = '9.0.0';
  entry('agy', agy).deprecated = true;
  fs.writeFileSync(path.join(state, 'model-catalog-cache.json'), JSON.stringify({ schemaVersion: 1, catalog }));

  // The supervisor's real start admission writes the requested pair before the Router launches it.
  const lifecycle = new SupervisorLifecycle({ db });
  const started = await lifecycle.requestStart({
    sessionGroup, requestId: 'catalog-start', runtime: 'codex', model: saved, effort: 'high',
  }, { configuration: { mode: 'multi', capacity: 2 }, scenes: [] });
  assert.deepEqual(started, { ok: true, result: 'accepted' });
  assert.equal(db.getSessionModelConfig({ sessionGroup, runtime: 'codex' }).effort, 'high');

  const effortUpdate = await set('codex', saved, 'high');
  assert.equal(effortUpdate.ok, true, JSON.stringify(effortUpdate.error));
  assert.equal(effortUpdate.data.desired.effort, 'high');
  const tooNew = await set('codex', blocked, 'high');
  assert.equal(tooNew.error?.code, 'MODEL_CONFIG_INVALID', JSON.stringify(tooNew));
  assert.match(tooNew.error.message, /9\.0\.0/);
  const invalidAgy = await set('agy', agy, 'medium');
  assert.match(invalidAgy.error?.message ?? '', /deprecated/);

  const next = await set('codex', 'custom-model', 'high');
  assert.equal(next.ok, true, JSON.stringify(next.error));
  const retired = await set('codex', saved, 'high');
  assert.equal(retired.error?.code, 'MODEL_CONFIG_INVALID', JSON.stringify(retired));
  assert.match(retired.error.message, /deprecated/);
});
