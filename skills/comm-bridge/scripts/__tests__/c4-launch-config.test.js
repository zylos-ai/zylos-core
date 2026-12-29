import { healthTarget } from '../../../../cli/lib/runtime-credential.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import Database from '../sqlite-driver.js';
import path from 'node:path';
import { receive } from '../c4-receive.js';
import { SKILLS_DIR } from '../c4-config.js';
import { fallbackFileRoute, queryRoute } from '../c4-entry-route.js';
import { fixture } from './c4-v2-test-helpers.js';

const group = 'dashboard:draft';
const launch = { runtime: 'codex', model: 'fixture-model', effort: 'high' };
const insert = (store, config = launch) => store.insertConversation('in', 'dashboard', 'draft', 'first', { groupName: 'draft', launch: config });
const tables = ['conversations', 'group_heads', 'group_runtime_overrides', 'group_model_overrides'];
const count = (db, table) => db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;

for (const config of [launch, { runtime: 'codex' }]) {
  test(`configured first receive commits message, head and ${config.model ? 'pair' : 'runtime only'} before wakeup`, t => {
    const observed = [];
    const { db, store } = fixture(t, { notifyQueued: target => {
      observed.push([target, db.inTransaction, ...tables.map(table => count(db, table))]);
    } });
    const row = insert(store, config);
    assert.equal(row.session_group, group);
    assert.deepEqual(observed, [[group, false, 1, 1, 1, config.model ? 1 : 0]]);
    assert.deepEqual(store.resolveSessionLaunchConfig({ sessionGroup: group, sessionMode: 'multi' }),
      { ...config, mode: config.model ? 'override' : 'default' });
  });
}

test('a failure writing the override after inserting the first message rolls back and never wakes the Router', t => {
  const notified = [];
  const { db, store } = fixture(t, { notifyQueued: group => notified.push(group) });
  db.exec(`CREATE TRIGGER reject_override BEFORE INSERT ON group_runtime_overrides
    BEGIN SELECT RAISE(ABORT, 'fixture rejected override'); END`);
  assert.throws(() => insert(store), { code: 'DB_WRITE_FAILED', persisted: [] });
  for (const table of tables) assert.equal(count(db, table), 0, table);
  assert.deepEqual(notified, []);
});

for (const [kind, seed] of [
  ['head', db => db.prepare('INSERT INTO group_heads(session_group,head_id) VALUES(?,1)').run(group)],
  ['start marker', (_db, store) => store.markGroupStart(group, { requestId: 'fixture-start' })],
  ['slot', (_db, store) => store.takeSlot(group, { runId: 'fixture-run', k: 1 })],
  ['override', db => db.prepare('INSERT INTO group_runtime_overrides VALUES(?,?)').run(group, 'claude')],
]) {
  test(`a group with only a stored ${kind} rejects configured first receive without changing stored rows`, t => {
    const notified = [];
    const { db, store } = fixture(t, { notifyQueued: group => notified.push(group) });
    seed(db, store);
    const before = tables.map(table => count(db, table));
    assert.throws(() => insert(store), { code: 'launch_target_unavailable', reason: 'GROUP_ALREADY_EXISTS', persisted: [] });
    assert.deepEqual(tables.map(table => count(db, table)), before);
    assert.deepEqual(notified, []);
  });
}

for (const [config, reason] of [
  [{ runtime: 'unknown-runtime' }, 'RUNTIME_UNSUPPORTED'],
  [{ runtime: 'codex', model: 'fixture-model' }, 'MODEL_PAIR_REQUIRED'],
]) {
  test(`configured first receive rejects ${reason}`, t => {
    const { db, store } = fixture(t);
    assert.throws(() => insert(store, config), { code: 'launch_config_invalid', reason, persisted: [] });
    for (const table of tables) assert.equal(count(db, table), 0, table);
  });
}

for (const [reason, seed] of [
  ['transition_open', (_db, store) => store.beginModeTransition('multi', 'single')],
  ['fence_conflict', (_db, store) => store.beginGroupDeletion(group, { operationId: 'fixture-delete', actor: 'test', cutoffId: 0 })],
  ['target_mismatch', (_db, store) => {
    store.insertConversation('out', 'dashboard', 'host', 'unrelated', { groupName: 'host' });
    store.attachSessionHost(group, 'dashboard:host', 'dashboard:host');
  }],
]) {
  test(`configured first receive rejects ${reason} without writing to either group`, t => {
    const notified = [];
    const { db, store } = fixture(t, {
      readSessionMode: () => ({ mode: 'multi' }), notifyQueued: target => notified.push(target),
    });
    seed(db, store);
    const before = tables.map(table => count(db, table));
    assert.throws(() => insert(store), { code: 'launch_target_unavailable', reason, persisted: [] });
    assert.deepEqual(tables.map(table => count(db, table)), before);
    assert.deepEqual(notified, []);
  });
}

test('configured first receive rejects single-session mode', t => {
  const { db, store } = fixture(t, {
    readConfig: () => ({ state: 'ok', config: { runtime: 'claude', session_mode: 'single' } }),
  });
  assert.throws(() => insert(store), { code: 'launch_target_unavailable', reason: 'not_multi', persisted: [] });
  for (const table of tables) assert.equal(count(db, table), 0, table);
});

test('configured first receive rejects the fixed Origin address in multi-session mode', t => {
  const { db, store } = fixture(t);
  assert.throws(() => store.insertConversation('in', 'dashboard', 'origin', 'first', { groupName: 'origin', launch }),
    { code: 'launch_target_unavailable', reason: 'target_mismatch', persisted: [] });
  for (const table of tables) assert.equal(count(db, table), 0, table);
});

for (const health of ['ok', 'auth_failed']) {
  test(`configured first receive file fallback uses the committed runtime when its health is ${health}`, async t => {
    const validation = [];
    const { db, store } = fixture(t, { validateModel: () => validation.length === 1 });
    mkdirSync(path.join(SKILLS_DIR, 'dashboard'), { recursive: true });
    const observed = [];
    const result = await receive(['--channel', 'dashboard', '--endpoint', 'draft', '--session-group', 'draft', '--content', 'first'], {
      db: { ...store, loadModelValidation: async () => validation.push('ready') },
      runtimeExecutable: () => process.execPath,
      readSessionMode: () => ({ mode: 'multi', keyPresent: true }),
      queryRoute: request => queryRoute(request, {
        ipcRoute: async () => { throw Error('fixture IPC unavailable'); },
        fallbackFileRoute: routeRequest => fallbackFileRoute(routeRequest, {
            getModeTransition: () => null,
            resolveHealthTarget: sessionGroup => healthTarget(store.resolveSessionLaunchConfig({ sessionGroup, sessionMode: 'multi' }).runtime),
            readRuntimeHealth: runtime => {
              observed.push([runtime, count(db, 'conversations')]);
              return { publicHealth: runtime === 'codex' ? health : health === 'ok' ? 'auth_failed' : 'ok' };
            },
          }),
      }),
      reserveStatusNotice: (_channel, _endpoint, route) => {
        observed.push([route.health, route.sessionGroup]);
        return { suppressed: true };
      },
      appendEntryEvent: async () => {},
    }, { launchConfig: launch });
    assert.deepEqual(validation, ['ready']);
    assert.deepEqual(observed, [['codex', 1], ...(health === 'auth_failed' ? [['auth_failed', group]] : [])]);
    assert.equal(result.runtime, 'codex');
    assert.equal(result.id, db.prepare('SELECT id FROM conversations').get().id);
  });
}

test('configured first receive preserves the message ID when sending a status notice throws', async t => {
  const { db, store } = fixture(t);
  mkdirSync(path.join(SKILLS_DIR, 'dashboard'), { recursive: true });
  const cause = new Error('fixture notice send failed');
  await assert.rejects(receive(['--channel', 'dashboard', '--endpoint', 'draft', '--session-group', 'draft', '--content', 'first'], {
    db: store,
    runtimeExecutable: () => process.execPath,
    readSessionMode: () => ({ mode: 'multi', keyPresent: true }),
    queryRoute: async () => ({ decision: 'pending', runtime: 'codex', health: 'auth_failed' }),
    reserveStatusNotice: () => ({ suppressed: false }),
    sendStatusNotice: async () => { throw cause; },
    appendEntryEvent: async () => {},
  }, { launchConfig: { runtime: 'codex' } }), error => {
    const { id } = db.prepare('SELECT id FROM conversations').get();
    assert.equal(error.code, 'UNHEALTHY_NOTIFY_UNCERTAIN');
    assert.equal(error.id, id);
    assert.deepEqual(error.persisted, [id]);
    assert.equal(error.cause, cause);
    return true;
  });
});

test('model validation allows a different SQLite connection to write before first-send commit', t => {
  const { store, filename } = fixture(t, { validateModel: () => {
    other.prepare('INSERT INTO group_runtime_overrides VALUES(?,?)').run('dashboard:other', 'claude');
    return true;
  } }, true);
  const other = new Database(filename);
  t.after(() => other.close());
  other.pragma('busy_timeout=0');
  assert.equal(insert(store).session_group, group);
});

for (const [condition, code, reason] of [
  ['upgrade in progress', 'launch_target_unavailable', 'UPGRADE_IN_PROGRESS'],
  ['missing runtime CLI', 'launch_config_invalid', 'RUNTIME_NOT_INSTALLED'],
]) {
  test(`configured first receive refuses ${condition} before writing`, async t => {
    const { db, store } = fixture(t);
    mkdirSync(path.join(SKILLS_DIR, 'dashboard'), { recursive: true });
    const mockHome = process.env.ZYLOS_DIR;
    if (condition === 'upgrade in progress') {
      const marker = path.join(mockHome, '.zylos', 'upgrade', 'active.json');
      mkdirSync(path.dirname(marker), { recursive: true });
      writeFileSync(marker, '{}', { flag: 'wx' });
      t.after(() => rmSync(marker, { force: true }));
    }
    const previous = process.env.CODEX_BIN;
    process.env.CODEX_BIN = condition === 'upgrade in progress' ? process.execPath : path.join(mockHome, 'missing-codex');
    t.after(() => { if (previous === undefined) delete process.env.CODEX_BIN; else process.env.CODEX_BIN = previous; });
    await assert.rejects(receive(['--channel', 'dashboard', '--endpoint', 'draft', '--session-group', 'draft', '--content', 'first'], {
      db: store,
      readSessionMode: () => ({ mode: 'multi' }),
      queryRoute: async () => ({ decision: 'pending', runtime: 'codex' }),
      appendEntryEvent: async () => {},
    }, { launchConfig: { runtime: 'codex' } }), { code, reason, persisted: [] });
    for (const table of tables) assert.equal(count(db, table), 0, table);
  });
}

test('configured first receive rejects a missing AGY CLI even with a valid model', async t => {
  const { db, store } = fixture(t, { validateModel: () => true });
  mkdirSync(path.join(SKILLS_DIR, 'dashboard'), { recursive: true });
  const previous = process.env.AGY_BIN;
  process.env.AGY_BIN = path.join(process.env.ZYLOS_DIR, 'missing-agy');
  t.after(() => {
    if (previous === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = previous;
  });

  await assert.rejects(receive(['--channel', 'dashboard', '--endpoint', 'draft', '--session-group', 'draft', '--content', 'first'], {
    db: { ...store, loadModelValidation: async () => {} },
    readSessionMode: () => ({ mode: 'multi', keyPresent: true }),
    queryRoute: async () => ({ decision: 'pending', runtime: 'agy' }),
    appendEntryEvent: async () => {},
  }, { launchConfig: { runtime: 'agy', model: 'gemini-4-neon-xhigh', effort: 'not_applicable' } }), {
    code: 'launch_config_invalid', reason: 'RUNTIME_NOT_INSTALLED', persisted: [],
  });
  for (const table of tables) assert.equal(count(db, table), 0, table);
});

test('configured first receive rejects unsupported runtime before looking up its CLI', async t => {
  const { db, store } = fixture(t);
  mkdirSync(path.join(SKILLS_DIR, 'dashboard'), { recursive: true });
  const executableLookups = [];
  await assert.rejects(receive(['--channel', 'dashboard', '--endpoint', 'draft', '--session-group', 'draft', '--content', 'first'], {
    db: store,
    readSessionMode: () => ({ mode: 'multi', keyPresent: true }),
    runtimeExecutable: runtime => {
      executableLookups.push(runtime);
      throw Object.assign(new Error('fixture missing executable'), { code: 'RUNTIME_NOT_INSTALLED' });
    },
  }, { launchConfig: { runtime: 'no-such-runtime' } }), {
    code: 'launch_config_invalid', reason: 'RUNTIME_UNSUPPORTED', persisted: [],
  });
  assert.deepEqual(executableLookups, []);
  for (const table of tables) assert.equal(count(db, table), 0, table);
});

test('configured first receive persists the credential independently from the engine default', t => {
  const id = 'fixture00001';
  const config = { runtime: 'claude', session_mode: 'multi', default_credentials: { codex: 'fixture00002' } };
  const { db, store } = fixture(t, {
    readConfig: () => ({ state: 'ok', config }),
    readCredentialMeta: () => ({ runtime: 'codex' }),
    checkCredentialOverride() {},
  });
  assert.equal(insert(store, { runtime: 'codex', credential: id }).session_group, group);
  assert.deepEqual(db.prepare('SELECT credential_id FROM group_credential_overrides').get(), { credential_id: id });
  config.default_credentials.codex = 'fixture00003';
  assert.equal(store.resolveSessionLaunchConfig({ sessionGroup: group, sessionMode: 'multi' }).credential, id);
});

for (const [reason, changeDuringWrite] of [
  ['CREDENTIAL_RUNTIME_MISMATCH', false],
  ['CREDENTIAL_OVERRIDDEN', false],
  ['CREDENTIAL_NOT_FOUND', true],
  ['CREDENTIAL_UNAVAILABLE', true],
  ['CREDENTIAL_RUNTIME_MISMATCH', true],
]) {
  test(`credential first receive rolls back ${reason} ${changeDuringWrite ? 'during commit' : 'during prepare'}`, t => {
    let reads = 0;
    const id = 'fixture00001';
    const { db, store } = fixture(t, {
      readCredentialMeta() {
        const afterPrepare = ++reads === 2;
        if (afterPrepare && ['CREDENTIAL_NOT_FOUND', 'CREDENTIAL_UNAVAILABLE'].includes(reason)) {
          throw Object.assign(new Error('Fixture credential removed'), { code: reason });
        }
        return { runtime: reason === 'CREDENTIAL_RUNTIME_MISMATCH' && (!changeDuringWrite || afterPrepare) ? 'claude' : 'codex' };
      },
      checkCredentialOverride() {
        if (reason === 'CREDENTIAL_OVERRIDDEN') throw Object.assign(new Error('Fixture override'), { code: reason });
      },
    });
    assert.throws(() => insert(store, { runtime: 'codex', credential: id }), { code: 'launch_config_invalid', reason });
    assert.equal(reads, changeDuringWrite ? 2 : 1);
    for (const table of [...tables, 'group_credential_overrides']) assert.equal(count(db, table), 0, table);
  });
}

test('configured first receive maps unavailable credential material at validation', t => {
  const { db, store } = fixture(t, {
    readCredentialMeta: () => ({ runtime: 'codex' }),
    checkCredentialOverride() {
      throw Object.assign(new Error('Fixture credential replacement in progress'), { code: 'CREDENTIAL_UNAVAILABLE' });
    },
  });
  assert.throws(() => insert(store, { runtime: 'codex', credential: 'fixture00001' }),
    { code: 'launch_config_invalid', reason: 'CREDENTIAL_UNAVAILABLE' });
  for (const table of [...tables, 'group_credential_overrides']) assert.equal(count(db, table), 0, table);
});
