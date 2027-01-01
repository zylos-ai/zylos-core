import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { guardDatabase } from '../../../skills/comm-bridge/scripts/sqlite-schema.js';
import * as schema from '../../../skills/comm-bridge/scripts/c4-schema.js';
import { createStore } from '../../../skills/comm-bridge/scripts/c4-v2-store.js';
import { openReadStore } from '../c4-read-store.js';
import { collectStatus } from '../status-view.js';
import { showStatus } from '../../commands/service.js';
import { collectDiagnostics } from '../../commands/doctor.js';
import { HealthStore } from '../../../skills/activity-monitor/scripts/health-store.js';
import { healthTarget } from '../runtime-credential.js';
import { UNSUPPORTED } from '../runtime/contract.js';
import { CONFIG_FILE, ZYLOS_DIR } from '../config.js';
import { assertIsolatedTestHome } from '../test-home-guard.js';
import { credentialDirectory } from '../credentials/store.js';
import { readOriginFacts, readOriginHealth, describeOrigin, formatOriginDescription } from '../origin-presence.js';

const base = { view: 'multi', origin: { presence: 'not_running' },
  originNeed: { inbound: 1, controls: 0, oldestAt: 600 }, runtimeHealth: {}, targetRuntime: 'codex', nowSec: 1000 };
for (const [name, input, state, failure] of [
  ['single absence', { view: 'single' }, 'not_running', false],
  ['single ignores need and auth', { view: 'single', runtimeHealth: { codex: { health: 'auth_failed' } } }, 'not_running', false],
  ['running survives an unreadable need', { origin: { presence: 'running' }, originNeed: { error: { message: 'locked' } } }, 'running', false],
  ['starting survives an unreadable need', { origin: { presence: 'starting' }, originNeed: { error: { message: 'locked' } } }, 'starting', false],
  ['unknown presence stays unknown', { origin: { presence: 'unknown' } }, 'unknown', false],
  ['present work waits for target authentication', { origin: { presence: 'running' }, runtimeHealth: { codex: { health: 'auth_failed' } } }, 'auth_wait', true],
  ['absent work waits for target authentication', { runtimeHealth: { codex: { health: 'auth_failed' } } }, 'auth_wait', true],
  ['unreadable absent need fails', { originNeed: { error: { message: 'locked' } } }, 'need_unreadable', true],
  ['no need sleeps even with failed auth', { originNeed: { inbound: 0, controls: 0, oldestAt: null }, runtimeHealth: { codex: { health: 'auth_failed' } } }, 'sleeping', false],
  ['ready control wakes', { originNeed: { inbound: 0, controls: 1, oldestAt: 701 } }, 'waking', false],
  ['demand at 299 seconds wakes', { originNeed: { inbound: 1, controls: 0, oldestAt: 701 } }, 'waking', false],
  ['demand at 300 seconds is overdue', { originNeed: { inbound: 1, controls: 0, oldestAt: 700 } }, 'wake_overdue', true],
  ['rate limit precedes overdue', { runtimeHealth: { codex: { health: 'rate_limited' } } }, 'rate_wait', false],
  ['present rate limit preserves presence', { origin: { presence: 'running' }, runtimeHealth: { codex: { health: 'rate_limited' } } }, 'running', false],
  ['missing target ignores unrelated auth', { targetRuntime: null, runtimeHealth: { codex: { health: 'auth_failed' } } }, 'wake_overdue', true],
  ['unavailable health keeps time based wake decision', { runtimeHealth: { codex: { health: 'unavailable' } } }, 'wake_overdue', true],
]) test(name, () => assert.deepEqual(describeOrigin({ ...base, ...input }), { state, failure }));

test('Origin authentication guidance gives a sign-in command for a saved login', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-login-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = 'fixture00001';
  const runtime = 'codex';
  const dir = credentialDirectory(root, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    v: 1, id, runtime, name: 'Saved subscription', kind: 'login', rev: '0000000000000001', baseUrl: null,
  }));
  const health = new HealthStore({ zylosDir: root, target: healthTarget(runtime, id) });
  health.write({ ...health.read(), health: 'auth_failed' });

  const origin = { presence: 'running' };
  const target = await readOriginHealth({ origin, launchConfig: { runtime, credential: id }, zylosDir: root });
  const description = describeOrigin({
    ...base, origin, targetRuntime: target.runtime, originCredential: target.credential, originHealth: target.record,
  });
  assert.ok(formatOriginDescription(description, target.runtime, base.originNeed)?.includes(
    'zylos credential add codex --replace fixture00001 --login',
  ));
});

// Covers the shared CLI/Dashboard reader against a temporary C4 database. Run
// when its connection or queries change; skip for presentation-only changes.
// The official runner isolates HOME/ZYLOS_DIR/PM2_HOME; no tmux or service runs.
test('shared reader opens only the supplied C4 read-only, preserving bytes and rows', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-facts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'comm-bridge'));
  const filename = path.join(root, 'comm-bridge', 'c4.db');
  const db = new Database(filename); guardDatabase(db, schema);
  const store = createStore(db, { now: () => 1_000_000 });
  store.insertControl('due', { sessionGroup: 'origin', availableAt: 1100, appendAckSuffix: false });
  store.insertControl('future', { sessionGroup: 'origin', availableAt: 1200, appendAckSuffix: false });
  store.setDrainFence('*', { reason: 'manual_restart', runId: 'restart' });
  db.close();
  const before = fs.readFileSync(filename);
  const opened = await openReadStore(root);
  assert.throws(() => opened.store.insertControl('forbidden', { sessionGroup: 'origin', appendAckSuffix: false }), error => error.code === 'DB_WRITE_FAILED' && /readonly/i.test(error.message));
  opened.close();
  assert.deepEqual(await readOriginFacts({ zylosDir: root, nowSec: 1099 }), { originNeed: { inbound: 0, controls: 0, continuation: false, oldestAt: null }, transitionOpen: false, fenced: true });
  assert.deepEqual(await readOriginFacts({ zylosDir: root, nowSec: 1100 }), { originNeed: { inbound: 0, controls: 1, continuation: false, oldestAt: 1100 }, transitionOpen: false, fenced: true });
  assert.deepEqual(fs.readFileSync(filename), before);
  const missing = await readOriginFacts({ zylosDir: path.join(root, 'missing'), nowSec: 1100 });
  assert.equal(missing.originNeed.error.code, 'READ_FAILED');
  assert.equal(fs.existsSync(path.join(root, 'missing')), false);
});

for (const sessionMode of ['single', 'multi']) {
  test(`status and doctor use the next Origin credential in ${sessionMode} mode`, async t => {
    const root = fs.mkdtempSync(path.join(process.env.ZYLOS_DIR, 'origin-health-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const saved = new HealthStore({ zylosDir: root, target: healthTarget('codex', 'fixture00001') });
    const builtin = new HealthStore({ zylosDir: root, target: healthTarget('codex') });
    const readCalls = [];
    let throwResolution = false;
    const open = async () => ({
      store: { resolveSessionLaunchConfig(request) {
        readCalls.push(request);
        if (throwResolution) throw new Error('fixture resolution failed');
        return { runtime: 'codex', mode: 'default', credential: 'fixture00001' };
      } },
      close() {},
    });
    const collect = () => collectStatus({
      mode: () => ({ mode: sessionMode }), list: () => [],
      session: () => ({ identity: { present: false }, status: { valid: false } }),
      facts: () => ({ originNeed: { inbound: 1, controls: 0, oldestAt: 1000 } }),
      originHealth: input => readOriginHealth({ ...input, zylosDir: root, open }),
      configIssue: () => null, config: () => ({}), requests: () => [], runtimes: [],
      now: () => 1_060_000,
    });
    const output = [];
    t.mock.method(console, 'log', text => output.push(text));
    // Exercise both built-in login and a configured default distinct from Origin.
    const id = sessionMode === 'single' ? 'builtin' : 'fixture00002';
    if (id !== 'builtin') {
      assertIsolatedTestHome();
      const dir = credentialDirectory(ZYLOS_DIR, id);
      fs.mkdirSync(dir, { recursive: true });
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
        v: 1, id, runtime: 'codex', name: 'Default login', kind: 'login', rev: '1111111111111111', baseUrl: null,
      }));
      const read = fs.readFileSync;
      t.mock.method(fs, 'readFileSync', (file, ...args) => file === CONFIG_FILE
        ? JSON.stringify({ default_credentials: { codex: id } }) : read(file, ...args));
    }
    const authCalls = [];
    const diagnostics = () => collectDiagnostics(new Map(), {
      collect, resolve: () => ({
        runtime: 'codex', sessionGroup: 'origin', runtimeImpl: {
          install: { probeVersion: () => ({ installed: true, version: 'fixture' }) },
          auth: { checkAuth: (...args) => { authCalls.push(args); return { status: 'success' }; } },
          credentials: { kinds: { login: {} }, verify: credential => { authCalls.push(credential.id); return { ok: true }; } },
          launch: { checkAutonomous: UNSUPPORTED },
        },
      }),
      tmuxCheck: () => ({ installed: false }), pm2Check: () => ({ installed: false }),
      psCheck: () => ({ installed: true }), modeStatus: () => ({}), sandboxCheck: () => ({}),
    });
    const healthy = async expected => {
      output.length = 0;
      await showStatus([], { collect, host: () => ({ services: [] }), alertNotice: () => ({ kind: 'ready' }) });
      assert.equal(output.some(line => /waiting for codex \/ fixture00001 authentication.*zylos credential add codex --replace fixture00001/.test(line)), expected);
      const result = await diagnostics();
      assert.equal(result.origin.state === 'auth_wait', expected);
      assert.equal(result.ai.authStatus, 'success');
    };
    builtin.write({ ...builtin.read(), health: 'ok' });
    saved.write({ ...saved.read(), health: 'auth_failed' });
    await healthy(true);
    builtin.write({ ...builtin.read(), health: 'auth_failed' });
    saved.write({ ...saved.read(), health: 'ok' });
    await healthy(false);
    fs.unlinkSync(saved.file);
    await healthy(false);
    throwResolution = true;
    await healthy(false);
    assert.deepEqual(authCalls, Array.from({ length: 4 }, () => id === 'builtin' ? [] : id));
    assert.deepEqual(readCalls, Array.from({ length: 8 }, () => ({ sessionGroup: 'origin', sessionMode })));
  });
}
