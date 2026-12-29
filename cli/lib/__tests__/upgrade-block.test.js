import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { readUpgradeBlock, assertNoUpgrade } from '../upgrade-block.js';
import { upgradeRestartState } from '../../../test/helpers/upgrade-restart-state.js';
import { submitGroupStart } from '../group-start.js';
import { RestartRequestStore } from '../../../skills/activity-monitor/scripts/restart-request-store.js';

function fixture(t) {
  const zylosDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-block-'));
  t.after(() => fs.rmSync(zylosDir, { recursive: true, force: true }));
  const marker = path.join(zylosDir, '.zylos/upgrade/active.json');
  const file = path.join(zylosDir, 'activity-monitor/restart-requests.json');
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return { zylosDir, marker, file, store: new RestartRequestStore({ file }) };
}

test('active marker blocks all phases, then restart records count distinct runs', t => {
  const f = fixture(t);
  assert.deepEqual(readUpgradeBlock(f), { blocked: false });
  fs.writeFileSync(f.marker, '{}');
  assert.deepEqual(readUpgradeBlock(f), { blocked: true, phase: 'install' });
  assert.throws(() => assertNoUpgrade(f), { code: 'UPGRADE_IN_PROGRESS', persisted: [] });
  fs.unlinkSync(f.marker);
  f.store.write([
    { requestId: 'one', reason: 'upgrade', acceptedAt: 1, runIds: ['a', 'b'] },
    { requestId: 'two', reason: 'upgrade', acceptedAt: 2, runIds: ['b', 'c'] },
  ]);
  assert.deepEqual(readUpgradeBlock(f), { blocked: true, phase: 'restart', waiting: 3 });
  assert.throws(() => assertNoUpgrade(f), { code: 'UPGRADE_IN_PROGRESS', message: /3 session/ });
  f.store.write([{ requestId: 'manual', reason: 'manual_restart', acceptedAt: 1, runIds: ['a'], expectedRunId: 'a', mode: 'multi' }]);
  assert.deepEqual(readUpgradeBlock(f), { blocked: false });
});

test('unreadable marker or requests fail closed', t => {
  const f = fixture(t);
  assert.throws(() => readUpgradeBlock({ ...f, lstat() { throw Object.assign(new Error('fixture'), { code: 'EACCES' }); } }), { code: 'UPGRADE_STATE_UNREADABLE', persisted: [] });
  fs.writeFileSync(f.file, '{broken');
  assert.throws(() => assertNoUpgrade(f), { code: 'UPGRADE_STATE_UNREADABLE', persisted: [] });
});

test('configured group start refuses before submission, plain start is allowed', async t => {
  const f = fixture(t);
  const calls = [];
  const submit = request => { calls.push(request); return { kind: 'accepted' }; };
  const options = { submit, deadlineAt: 100, zylosDir: f.zylosDir };
  for (const phase of ['install', 'restart']) {
    if (phase === 'install') fs.writeFileSync(f.marker, '{}');
    else {
      fs.unlinkSync(f.marker);
      f.store.write([{ requestId: 'upgrade', reason: 'upgrade', acceptedAt: 1, runIds: ['a'] }]);
    }
    for (const config of [{ runtime: 'codex' }, { model: 'model' }, { effort: 'high' }]) {
      await assert.rejects(submitGroupStart({ sessionGroup: 'chat:a', ...config }, options), { code: 'UPGRADE_IN_PROGRESS' });
    }
    assert.equal(calls.length, 0);
  }
  await submitGroupStart({ sessionGroup: 'chat:a' }, options);
  assert.equal(calls.length, 1);
});

test('global runtime and binary updates are rejected before adapter work', async t => {
  const f = fixture(t);
  const { executeRuntimeSwitch, executeRuntimeUpgrade } = await import('../../commands/runtime.js');
  const guard = () => assertNoUpgrade(f);
  const deps = { guard, runtimeFor: () => assert.fail('adapter must not be called') };
  for (const phase of ['install', 'restart']) {
    if (phase === 'install') fs.writeFileSync(f.marker, '{}');
    else {
      fs.unlinkSync(f.marker);
      f.store.write([{ requestId: 'upgrade', reason: 'upgrade', acceptedAt: 1, runIds: ['a'] }]);
    }
    for (const execute of [executeRuntimeSwitch, executeRuntimeUpgrade]) {
      const result = await execute('codex', ['--yes'], deps);
      assert.deepEqual(result, { ok: false, error: {
        code: 'UPGRADE_IN_PROGRESS', persisted: [], phase,
        message: phase === 'install' ? 'Core upgrade is installing. Retry after it finishes.'
          : 'Core upgrade is waiting for 1 session(s) to restart. Retry after it finishes.',
        ...(phase === 'restart' && { waiting: 1 }),
      } });
    }
  }
});

test('generic config set and existing init runtime selection reject upgrade state', async t => {
  const { configCommand } = await import('../../commands/config.js');
  const { initCommand } = await import('../../commands/init.js');
  const root = process.env.ZYLOS_DIR;
  const marker = path.join(root, '.zylos/upgrade/active.json');
  const file = path.join(root, '.zylos/config.json');
  const requests = path.join(root, 'activity-monitor/restart-requests.json');
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.mkdirSync(path.dirname(requests), { recursive: true });
  const original = JSON.stringify({ runtime: 'claude', agy_session_model: 'gemini-4-neon' });
  fs.writeFileSync(file, original);
  t.after(() => { fs.rmSync(marker, { force: true }); fs.rmSync(requests, { force: true }); });
  for (const phase of ['install', 'restart']) {
    if (phase === 'install') fs.writeFileSync(marker, '{}');
    else {
      fs.unlinkSync(marker);
      fs.writeFileSync(requests, JSON.stringify([{ requestId: 'upgrade', reason: 'upgrade', acceptedAt: 1, runIds: ['a'] }]));
    }
    await assert.rejects(configCommand(['set', 'runtime', 'codex']), { code: 'UPGRADE_IN_PROGRESS' });
    await assert.rejects(configCommand(['set', 'agy_session_model', 'gemini-pro']), { code: 'UPGRADE_IN_PROGRESS' });
    await assert.rejects(initCommand(['--runtime', 'codex', '--yes'], { withUpstream: () => assert.fail('init must not proceed') }), { code: 'UPGRADE_IN_PROGRESS' });
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  }
});

test('group runtime set checks before looking up or installing the runtime', async t => {
  const { groupCommand } = await import('../../commands/group.js');
  const marker = path.join(process.env.ZYLOS_DIR, '.zylos/upgrade/active.json');
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, '{}');
  const previousExitCode = process.exitCode;
  t.after(() => { fs.unlinkSync(marker); process.exitCode = previousExitCode; });
  let result;
  const code = await groupCommand(['runtime', 'set', '--group', 'chat:a', '--runtime', 'codex', '--json'], {
    runtimeFor: () => assert.fail('runtime lookup must not be called'),
    run: () => assert.fail('handler must not be called'),
    io: { stdout: { write: text => { result = JSON.parse(text); } } },
  });
  assert.equal(code, 1);
  assert.deepEqual(result, { ok: false, error: {
    code: 'UPGRADE_IN_PROGRESS', message: 'Core upgrade is installing. Retry after it finishes.',
    persisted: [], phase: 'install',
  } });
});

test('group model CLI reports the full JSON when Core restarts are pending', async t => {
  const { groupCommand } = await import('../../commands/group.js');
  const clear = upgradeRestartState(process.env.ZYLOS_DIR);
  const previousExitCode = process.exitCode;
  t.after(() => { clear(); process.exitCode = previousExitCode; });
  let result;
  await groupCommand(['model', 'set', '--group', 'chat:a', '--runtime', 'codex', '--model', 'gpt-5.5', '--json'], {
    io: { stdout: { write: text => { result = JSON.parse(text); } } },
  });
  assert.equal(process.exitCode, 1);
  assert.deepEqual(result, { ok: false, error: {
    code: 'UPGRADE_IN_PROGRESS',
    message: 'Core upgrade is waiting for 2 session(s) to restart. Retry after it finishes.',
    persisted: [], phase: 'restart', waiting: 2,
  } });
});

test('group config checks again after observation and before the store write', async () => {
  const { createConfigHandler, configFailure } = await import('../../../skills/comm-bridge/scripts/c4-config-handler.js');
  let checks = 0;
  const handle = createConfigHandler({
    store: { setSessionRuntimeConfig: () => assert.fail('configuration write must not run') },
    readSessionMode: () => 'multi',
    observeRunning: () => ({ hasProcess: false }),
    restart: () => assert.fail('restart must not run'),
    guard() {
      if (++checks === 2) throw Object.assign(new Error('upgrade started'), {
        code: 'UPGRADE_IN_PROGRESS', persisted: [], phase: 'restart', waiting: 2,
      });
    },
  });
  const result = await handle('runtime', { action: 'set', sessionGroup: 'chat:a', runtime: 'codex' }).catch(error => configFailure(error));
  assert.deepEqual(result.error, { code: 'UPGRADE_IN_PROGRESS', message: 'upgrade started', persisted: [], phase: 'restart', waiting: 2 });
});

test('init rechecks after preflight and before checking prerequisites', async t => {
  const { initCommand } = await import('../../commands/init.js');
  const file = path.join(process.env.ZYLOS_DIR, '.zylos/config.json');
  const original = JSON.stringify({ runtime: 'claude' });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, original);
  let checks = 0;
  const blocked = Object.assign(new Error('upgrade started'), { code: 'UPGRADE_IN_PROGRESS' });
  // Stop before any prerequisite work if the post-preflight guard is removed.
  t.mock.method(console, 'log', message => {
    if (message.includes('Checking prerequisites...')) assert.fail('init must stop before checking prerequisites');
  });
  await assert.rejects(initCommand(['--runtime', 'codex', '--yes'], {
    guard() { if (++checks === 2) throw blocked; },
  }), error => error === blocked);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('init guards the shared baseline write for an existing runtime', async () => {
  const { persistInitRuntime } = await import('../../commands/init.js');
  const blocked = Object.assign(new Error('upgrade started'), { code: 'UPGRADE_IN_PROGRESS' });
  assert.throws(() => persistInitRuntime('claude', 'codex', {
    guard() { throw blocked; },
    write: () => assert.fail('baseline write must not run'),
  }), { code: 'UPGRADE_IN_PROGRESS' });
  const writes = [];
  persistInitRuntime(undefined, 'codex', { guard: () => assert.fail('fresh install must be allowed'), write: update => writes.push(update) });
  assert.deepEqual(writes, [{ set: { runtime: 'codex' } }]);
});
