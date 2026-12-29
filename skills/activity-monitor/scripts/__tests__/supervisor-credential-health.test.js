import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { mock } from 'node:test';
import { createSupervisor } from '../supervisor.js';
import { fixture as databaseFixture } from '../../../comm-bridge/scripts/__tests__/c4-v2-test-helpers.js';
import { credentialDirectory, loadCredential, withCredentialLock } from '../../../../cli/lib/credentials/store.js';
import { removeCredential } from '../../../../cli/lib/credentials/api.js';
import { healthTarget } from '../../../../cli/lib/runtime-credential.js';
import { getRuntime } from '../../../../cli/lib/runtime/index.js';

let dependencies;
mock.module('../supervisor.js', { namedExports: {
  createSupervisor(options) {
    dependencies = options;
    return createSupervisor(options);
  },
} });
const { startSupervisor } = await import('../supervisor-main.js');

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(process.env.ZYLOS_DIR, 'credential-health-'));
  const group = 'dashboard';
  const { db, store } = databaseFixture(t);
  const config = { runtime: 'codex', session_mode: 'multi' };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.zylos'));
  fs.writeFileSync(path.join(root, '.zylos/config.json'), JSON.stringify(config));
  let scene;
  const sent = [];
  const service = await startSupervisor({
    env: { ...process.env, HOME: root, ZYLOS_DIR: root }, db: { ...store, getDb: () => db },
    readConfig: () => config, readMode: () => ({ mode: 'multi', keyPresent: true }),
    legacyPresent: () => false,
    scenes: { observe: () => [], readIdentity: () => scene ?? { present: false }, listRuns: () => [], readRun: () => null },
    legacyStatus: { tick() {}, close() {} }, machineTasks: { tick() {}, stop() {} },
    loopOptions: { schedule: () => 1, cancel() {} }, sendAlert: () => assert.fail('unexpected owner alert'),
    sendFirstFailureNotice: async (_claim, message) => { sent.push(message); return { outcome: 'sent' }; },
  });
  t.after(() => service.stop());
  const save = (id, { name } = { name: id }) => {
    const dir = credentialDirectory(root, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ v: 1, id, runtime: 'codex',
      kind: 'api-key', name, rev: '1111111111111111', baseUrl: 'https://selected.invalid/v1' }));
    fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'old fixture key' }));
    return dir;
  };
  const consume = async ({ credential, runId, sessionId, pid }) => {
    scene = { sessionGroup: group, runId, sessionId, runtimePid: pid, runtime: 'codex', credential, ready: true, present: true };
    await dependencies.consumeHealthEvents(scene, service.supervisor.health);
    await service.stop();
  };
  return { root, db, store, group, save, service, sent, consume };
}

test('health targets sanitize credential display names and fall back to the credential ID', async t => {
  const f = await fixture(t);
  const named = 'fixture00001', unnamed = 'fixture00002';
  f.save(named, { name: '\u0007bell\nline' + 'x'.repeat(120) });
  f.save(unnamed, {});

  const targets = dependencies.listHealthTargets();
  assert.equal(targets.find(target => target.credential === named)?.name, ' bell line' + 'x'.repeat(90));
  assert.equal(targets.find(target => target.credential === unnamed)?.name, unnamed);
});

test('Codex credential health is uncertain in both replacement windows and uses the new auth file afterwards', async t => {
  const f = await fixture(t);
  const id = 'fixture00001';
  const dir = f.save(id);
  const target = healthTarget('codex', id);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url, options.headers.Authorization]);
    return { status: 200 };
  });
  await withCredentialLock(f.root, async () => {
    fs.renameSync(dir, dir + '.bak');
    assert.equal((await f.service.supervisor.observer.checkAuth(target)).status, 'uncertain');
    const runtime = await getRuntime('codex');
    await assert.rejects(runtime.launch.prepare({ root: f.root, env: { HOME: f.root },
      runtimeExecutable: () => process.execPath, credential: { dir } }), { code: 'CREDENTIAL_UNAVAILABLE' });
    assert.equal(fs.existsSync(dir), false);
    fs.renameSync(dir + '.bak', dir);
  });
  const read = fs.readFileSync;
  const reader = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    assert.notEqual(file, path.join(f.root, '.codex/auth.json'));
    if (file === path.join(dir, 'auth.json')) {
      fs.renameSync(dir, dir + '.bak');
    }
    return read(file, ...args);
  });
  await withCredentialLock(f.root, async () => {
    assert.equal((await f.service.supervisor.observer.checkAuth(target)).status, 'uncertain');
    fs.renameSync(dir + '.bak', dir);
  });
  reader.mock.restore();
  assert.deepEqual(calls, []);
  assert.equal(f.service.supervisor.health.store(target).read().health, 'ok');
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'new fixture key' }));
  assert.equal((await f.service.supervisor.observer.checkAuth(target)).status, 'success');
  assert.deepEqual(calls, [['https://selected.invalid/v1/models', 'Bearer new fixture key']]);
  const runtime = await getRuntime('codex');
  assert.ok(runtime.credentials.launch({ dir, baseUrl: 'https://selected.invalid/v1' }).args
    .includes('model_providers.zcred.base_url="https://selected.invalid/v1"'));
});

test('credential health remains uncertain when a backup cannot be recovered without a lock', async t => {
  const f = await fixture(t);
  const id = 'fixture00001';
  const dir = f.save(id);
  const target = healthTarget('codex', id);
  const health = f.service.supervisor.health.store(target);
  const before = health.read();
  const fetch = t.mock.method(globalThis, 'fetch', async () => ({ status: 200 }));
  const { credentials: adapter } = await getRuntime('codex');
  fs.renameSync(dir, dir + '.bak');
  const access = fs.accessSync;
  t.mock.method(fs, 'accessSync', (file, ...args) => {
    if (path.basename(file) === 'flock') throw Object.assign(new Error('missing flock'), { code: 'ENOENT' });
    return access(file, ...args);
  });
  const exists = fs.existsSync;
  t.mock.method(fs, 'existsSync', file => file !== '/usr/bin/perl' && exists(file));

  assert.throws(() => loadCredential('codex', id, { root: f.root, adapter }),
    { code: 'CREDENTIAL_UNAVAILABLE', reason: 'lock unavailable' });
  assert.deepEqual(await f.service.supervisor.observer.checkAuth(target),
    { status: 'uncertain', reason: 'credential_unavailable' });
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(health.read(), before);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(fs.existsSync(dir + '.bak'), true);
});

for (const phase of ['same run', 'new credential', 'old credential on a different run']) {
  test(`first failure notice follows the running credential for ${phase}`, async t => {
    const f = await fixture(t);
    const a = 'fixture00001', b = 'fixture00002';
    f.save(a);
    f.save(b);
    const coordinator = f.service.supervisor.health;
    const old = coordinator.store(healthTarget('codex', a));
    const next = coordinator.store(healthTarget('codex', b));
    const inbound = f.store.insertConversation('in', f.group, 'fixture-peer', 'fixture request');
    fs.mkdirSync(path.join(process.env.ZYLOS_DIR, '.claude', 'skills', f.group), { recursive: true });
    f.db.prepare("UPDATE conversations SET status='delivered' WHERE id=?").run(inbound.id);
    const intent = { event_id: '11111111-1111-1111-1111-111111111111', runtime: 'codex', session_group: f.group,
      session_id: 'session-a', claude_pid: 123, conversation_id: inbound.id, channel: f.group, endpoint: 'fixture-peer',
      health: 'auth_failed', reason: 'authentication_failed', error: 'authentication_failed', created_at: Date.now(),
      notice: { noticeCode: 'auth_failed' }, status: 'pending' };
    old.write({ ...old.read(), health: 'auth_failed', pending_notice: intent }, f.group);
    f.db.prepare('INSERT INTO group_credential_overrides VALUES (?,?,?)').run(f.group, 'codex', b);
    const same = phase === 'same run';
    await f.consume({ credential: phase === 'new credential' ? b : a, runId: same ? 'run-a' : 'run-b',
      sessionId: same ? 'session-a' : 'session-b', pid: same ? 123 : 456 });
    assert.equal(old.read(f.group).last_notice_outcome?.status, same ? 'sent' : phase === 'new credential' ? undefined : 'stale');
    assert.equal(f.sent.length, same ? 1 : 0);
    assert.equal(next.read(f.group).pending_notice, undefined);
    assert.equal(next.read(f.group).health, 'ok');
    if (phase === 'new credential') assert.equal(old.read(f.group).pending_notice.status, 'pending');
    else assert.equal(old.read(f.group).last_notice_outcome.status, same ? 'sent' : 'stale');
    assert.equal(dependencies.listHealthTargets().some(target => target.credential === a), true);
    assert.equal((await removeCredential({ runtime: 'codex', id: a }, { root: f.root, database: () => f.db, observe: () => ({ groups: [], groupsComplete: true }) })).ok, true);
    assert.equal(dependencies.listHealthTargets().some(target => target.credential === a), false);
    assert.equal(fs.existsSync(old.file), false);
  });
}
