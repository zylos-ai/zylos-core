import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fixture as databaseFixture } from '../../../skills/comm-bridge/scripts/__tests__/c4-v2-test-helpers.js';
import { readRecordedAccountUsage } from '../recorded-account-usage.js';
import { getRuntime } from '../runtime/index.js';
import { createStore } from '../../../skills/comm-bridge/scripts/c4-v2-store.js';
import { credentialCommand } from '../../commands/credential.js';
import { observeRuntimeGroups } from '../config-restart.js';
import { addCredential, listCredentials, removeCredential, replaceCredential, setDefaultCredential, saveDefaultSecret } from '../credentials/api.js';
import { cleanupStaleCredentials, credentialDirectory, loadCredential, readCredentialMeta, withCredentialLock } from '../credentials/store.js';

import { assertIsolatedTestHome } from '../test-home-guard.js';

assertIsolatedTestHome();

test('replacement timestamps the credential after verification with the saved address', async t => {
  const root = fs.mkdtempSync(path.join(process.env.ZYLOS_DIR, 'credential-api-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = 'fixture00001';
  const runtime = 'codex';
  const dir = credentialDirectory(root, id);
  fs.mkdirSync(dir, { recursive: true });
  const old = {
    v: 1, id, runtime, kind: 'api-key', name: 'Fixture',
    rev: '1111111111111111', baseUrl: 'https://fixture.invalid/v1',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(old));
  fs.writeFileSync(path.join(dir, 'secret'), 'old fixture material');
  let clock = Date.parse('2026-01-01T00:01:00.000Z');
  const verifiedAt = clock + 3000;
  let verified;
  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; });
  const verifyGate = new Promise(resolve => { release = resolve; });
  const notifications = [];
  const replacement = replaceCredential({ id, runtime, secret: 'new fixture material' }, {
    notify: (...args) => { notifications.push(args); return true; },
    root, now: () => clock, observe: async () => ({ groups: [], groupsComplete: true }),
    runtimeFor: async () => ({ credentials: { overrideWarnings: () => [], async verify(credential) {
      verified = { baseUrl: credential.baseUrl, secret: credential.secret };
      enter();
      await verifyGate;
      clock = verifiedAt;
      return { ok: true };
    } } }),
  });
  await Promise.race([entered, replacement.then(result => assert.fail(JSON.stringify(result)))]);
  const sampleAt = clock + 1000;
  const group = path.join(root, 'activity-monitor/session-groups/origin');
  fs.mkdirSync(group, { recursive: true });
  const rollout = path.join(group, 'fixture.jsonl');
  fs.writeFileSync(path.join(group, 'events.jsonl'), JSON.stringify({ v: 1, ts: sampleAt,
    event: 'session_start', runtime, session_group: 'origin', run_id: 'old', session_id: 'old',
    transcript_path: rollout, credential: id }) + '\n');
  fs.writeFileSync(rollout, JSON.stringify({ timestamp: new Date(sampleAt).toISOString(), type: 'event_msg',
    payload: { type: 'token_count', rate_limits: { primary: { window_minutes: 10080, used_percent: 40,
      resets_at: 4102444800 } } } }) + '\n');
  const read = () => readRecordedAccountUsage(runtime, { ZYLOS_DIR: root }, verifiedAt, [], { credential: id });
  try {
    assert.equal((await read()).recordedAt, sampleAt);
  } finally {
    release();
  }
  const result = await replacement;
  assert.deepEqual(notifications, [[runtime, { credential: id }]]);
  assert.equal(await read(), null);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(verified, { baseUrl: old.baseUrl, secret: 'new fixture material' });
  const meta = readCredentialMeta(root, id);
  assert.ok(Date.parse(meta.updatedAt) >= verifiedAt);
  assert.notEqual(meta.rev, old.rev);
  assert.equal(meta.baseUrl, old.baseUrl);
});

test('saving a default reuses its address, deduplicates the key, and records an inconclusive verification', async t => {
  const root = fs.mkdtempSync(path.join(process.env.ZYLOS_DIR, 'credential-save-default-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.zylos'), { recursive: true });
  fs.writeFileSync(path.join(root, '.zylos', 'config.json'), JSON.stringify({ session_mode: 'multi' }));
  const { db } = databaseFixture(t);
  const adapter = {
    kinds: { 'api-key': { baseUrl: 'optional', input: 'secret' } },
    builtinKind: async () => 'api-key',
    builtinBaseUrl: () => 'https://relay.example.test/v1',
    overrideWarnings: () => [],
    verify: async () => ({ ok: false, reason: 'network', uncertain: true }),
  };
  const runtimeFor = async () => ({ credentials: adapter });
  const first = await saveDefaultSecret({ runtime: 'claude', kind: 'api-key', secret: 'fixture-key-material' }, {
    root, runtimeFor, database: async () => db, observe: async () => ({ groups: [], groupsComplete: true }),
  });
  assert.equal(first.ok, true);
  assert.equal(first.data.unverified, true);
  const saved = fs.readdirSync(path.join(root, '.zylos', 'credentials')).filter(name => /^[a-z0-9]{12}$/.test(name));
  assert.equal(saved.length, 1);
  assert.equal(readCredentialMeta(root, saved[0]).baseUrl, 'https://relay.example.test/v1');
  const second = await saveDefaultSecret({ runtime: 'claude', kind: 'api-key', secret: 'fixture-key-material' }, {
    root, runtimeFor, database: async () => db, observe: async () => ({ groups: [], groupsComplete: true }), confirmed: true,
  });
  assert.equal(second.ok, true);
  assert.equal(fs.readdirSync(path.join(root, '.zylos', 'credentials')).filter(name => /^[a-z0-9]{12}$/.test(name)).length, 1);
});

function credentialFixture(t, runtime = 'codex') {
  const root = fs.mkdtempSync(path.join(process.env.ZYLOS_DIR, 'credentials-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = 'fixture00001';
  const dir = credentialDirectory(root, id);
  const meta = { v: 1, id, runtime, name: 'Fixture', kind: 'api-key', baseUrl: 'https://fixture.invalid/private?token=fixture-query',
    last4: null, rev: '1111111111111111' };
  const config = path.join(root, '.zylos', 'config.json');
  const old = 'old fixture value';
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'secret'), old);
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta));
  fs.writeFileSync(config, '{}\n');
  const { db, store } = databaseFixture(t);
  const observe = async () => ({ groups: [], groupsComplete: true });
  return { id, root, runtime, dir, config, meta, old, db, store, observe, database: async () => db,
    readQuotas: async () => new Map() };
}

test('replacement input rejects an address and a missing key before touching the credential', async t => {
  const runtime = 'codex';
  const f = credentialFixture(t, runtime);
  const dependencies = {
    root: f.root,
    observe: () => assert.fail('must reject before observation'),
    runtimeFor: () => assert.fail('must reject before consulting the adapter'),
  };
  for (const extra of [{ baseUrl: f.meta.baseUrl }, { baseUrl: 'https://other.invalid' }]) {
    const result = await replaceCredential({ id: f.id, runtime, secret: 'new fixture value', ...extra }, dependencies);
    assert.equal(result.error.code, 'INVALID_ARGUMENT');
  }
  const missing = await replaceCredential({ id: f.id, runtime }, dependencies);
  assert.equal(missing.error.code, 'INVALID_ARGUMENT');
  assert.match(missing.error.message, /new key is required/i);
  assert.equal(fs.readFileSync(path.join(f.dir, 'meta.json'), 'utf8'), JSON.stringify(f.meta));
  assert.equal(fs.readFileSync(path.join(f.dir, 'secret'), 'utf8'), f.old);
});

test('CLI rejects replacement address before reading stdin', async () => {
  const lines = [];
  const result = await credentialCommand(['add', 'codex', '--replace', 'fixture00001', '--base-url', 'https://fixture.invalid', '--json'], {
    io: { stdout: { write: line => lines.push(JSON.parse(line)) } },
    secretInput: () => assert.fail('must not read stdin'),
  });
  assert.equal(result, 1);
  assert.equal(lines[0].error.code, 'INVALID_ARGUMENT');
});

for (const fault of ['verification denied', 'second rename failed', 'backup cleanup failed']) {
  test(`replacement preserves the correct version when ${fault}`, async t => {
    const f = credentialFixture(t);
    const fresh = 'new fixture value';
    const rename = fs.renameSync, access = fs.accessSync;
    const logs = [];
    const backup = fs.realpathSync(f.dir) + '.bak';
    if (fault === 'second rename failed') t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === f.dir && path.basename(from).startsWith('.tmp-')) throw new Error('fixture rename error');
      return rename(from, to);
    });
    if (fault === 'backup cleanup failed') t.mock.method(fs, 'accessSync', (file, mode) => {
      if (file === backup) {
        throw Object.assign(new Error('fixture cleanup preflight denied'), { code: 'EACCES' });
      }
      return access(file, mode);
    });
    const result = await replaceCredential({ runtime: f.runtime, id: f.id, secret: fresh }, {
      root: f.root, observe: f.observe, log: record => logs.push(record), notify: async () => true,
      runtimeFor: async () => ({ credentials: { overrideWarnings: () => [], verify: async () =>
        fault === 'verification denied' ? { ok: false, reason: 'unauthorized' } : { ok: true } } }),
    });
    t.mock.restoreAll();
    const committed = fault === 'backup cleanup failed';
    assert.equal(result.ok, committed);
    assert.equal(fs.readFileSync(path.join(f.dir, 'secret'), 'utf8'), committed ? fresh : f.old);
    if (!committed) assert.equal(fs.readFileSync(path.join(f.dir, 'meta.json'), 'utf8'), JSON.stringify(f.meta));
    if (committed) {
      assert.deepEqual(logs, [{ code: 'CREDENTIAL_UNAVAILABLE', reason: 'backup_cleanup_failed' }]);
      assert.equal(fs.existsSync(f.dir + '.bak'), true);
      const stale = path.join(path.dirname(f.dir), '.tmp-' + f.id + '-stale');
      fs.mkdirSync(stale);
      await withCredentialLock(f.root, () => cleanupStaleCredentials(f.root));
      assert.equal(fs.existsSync(stale), false);
      assert.equal(fs.readFileSync(path.join(f.dir, 'secret'), 'utf8'), fresh);
    }
    assert.equal(fs.existsSync(f.dir + '.bak'), false);
    assert.equal(fs.readdirSync(path.dirname(f.dir)).some(name => name.startsWith('.tmp-')), false);
  });
}

test('a backup is recovered only after the credential lock is available', async t => {
  const f = credentialFixture(t);
  const adapter = { kinds: { 'api-key': {} } };
  await withCredentialLock(f.root, () => {
    fs.renameSync(f.dir, f.dir + '.bak');
    assert.throws(() => loadCredential(f.runtime, f.id, { root: f.root, adapter }),
      { code: 'CREDENTIAL_UNAVAILABLE', reason: 'replace in progress' });
    assert.equal(fs.existsSync(f.dir), false);
  });
  assert.equal(loadCredential(f.runtime, f.id, { root: f.root, adapter }).secret, f.old);
  assert.equal(fs.existsSync(f.dir + '.bak'), false);
});

test('replacement confirms and restarts only the run using the selected credential', async t => {
  const f = credentialFixture(t);
  const selected = { sessionGroup: 'test:selected', runId: 'selected-run' };
  const other = { sessionGroup: 'test:other', runId: 'other-run' };
  const notifications = [];
  const restarts = [];
  const input = { runtime: f.runtime, id: f.id, secret: 'new fixture value' };
  const deps = {
    root: f.root,
    notify: (...args) => { notifications.push({ args, restarted: [...restarts] }); return true; },
    async observe(_baseline, _mode, { identity }) {
      const groups = await Promise.all([selected, other].map(async target => {
        await identity(target.sessionGroup);
        return { ...target, status: 'restart_needed', liveRuntime: f.runtime };
      }));
      return { groups, groupsComplete: true };
    },
    readIdentity: sessionGroup => ({ launchConfig: {
      runtime: f.runtime, mode: 'default', credential: sessionGroup === selected.sessionGroup ? f.id : 'fixture00002',
    } }),
    runtimeFor: async () => ({ credentials: { overrideWarnings: () => [], verify: async () => ({ ok: true }) } }),
    restart: target => { restarts.push(target); return { status: 'accepted' }; },
  };

  const preview = await replaceCredential(input, deps);
  assert.equal(preview.error?.code, 'CONFIRMATION_REQUIRED');
  assert.deepEqual(preview.error.affected, [selected]);
  assert.deepEqual(preview.error.groups, [
    { sessionGroup: selected.sessionGroup, status: 'restart_needed' },
    { sessionGroup: other.sessionGroup, status: 'effective' },
  ]);
  assert.deepEqual(notifications, []);
  assert.equal(restarts.length, 0);
  assert.equal(readCredentialMeta(f.root, f.id).rev, f.meta.rev);
  assert.equal((await replaceCredential({ ...input, confirmed: true }, deps)).ok, true);
  assert.deepEqual(notifications, [{ args: [f.runtime, { credential: f.id }], restarted: [selected] }]);
  assert.deepEqual(restarts, [selected]);
});

test('replacement requires confirmation without an affected list when session enumeration fails', async t => {
  const f = credentialFixture(t);
  fs.writeFileSync(f.config, '{"session_mode":"multi"}\n');
  const result = await replaceCredential({ id: f.id, runtime: f.runtime, secret: 'new fixture value' }, {
    root: f.root,
    observe: (baseline, mode, options) => observeRuntimeGroups(baseline, mode, {
      ...options,
      list: () => { throw new Error('Cannot list sessions'); },
    }),
    readIdentity: () => ({
      present: true, ready: true, runtime: f.runtime, runId: 'origin-run',
      launchConfig: { runtime: f.runtime, mode: 'default', credential: f.id },
    }),
    runtimeFor: async () => ({ credentials: { overrideWarnings: () => [], verify: async () => ({ ok: true }) } }),
  });

  assert.deepEqual(result, { ok: false, error: {
    code: 'CONFIRMATION_REQUIRED',
    message: 'Running sessions could not all be read, so some session groups may restart. Confirm the credential change.',
    affected: [],
    groups: [{ sessionGroup: 'origin', status: 'restart_needed' }],
  } });
  assert.equal(readCredentialMeta(f.root, f.id).rev, f.meta.rev);
  assert.equal(fs.readFileSync(path.join(f.dir, 'secret'), 'utf8'), f.old);
});

test('a failed health notification logs a warning and keeps a successful replacement', async t => {
  const f = credentialFixture(t);
  for (const notify of [async () => false, async () => { throw new Error('offline'); }]) {
    const warnings = [];
    const result = await replaceCredential({ runtime: f.runtime, id: f.id, secret: 'new fixture value' }, {
      root: f.root, observe: f.observe, notify, log: item => warnings.push(item),
      runtimeFor: async () => ({ credentials: { overrideWarnings: () => [], verify: async () => ({ ok: true }) } }),
    });
    assert.equal(result.ok, true);
    assert.deepEqual(warnings, [{ code: 'CREDENTIAL_UNAVAILABLE', reason: 'auth_notification_failed' }]);
  }
});

test('replacement holds the credential lock through verification and commit', async t => {
  const f = credentialFixture(t);
  let entered = false;
  const probe = withCredentialLock(f.root, () => { entered = true; });
  const enteredSynchronously = entered;
  await probe;
  assert.equal(enteredSynchronously, true, 'uncontended lock no longer enters synchronously; rework this test');

  let competingWrite;
  let acquiredDuringVerification;
  const result = await replaceCredential({ runtime: f.runtime, id: f.id, secret: 'new fixture value' }, {
    root: f.root, observe: f.observe, notify: async () => true,
    runtimeFor: async () => ({ credentials: { overrideWarnings: () => [], verify: async () => {
      let acquired = false;
      competingWrite = withCredentialLock(f.root, () => {
        acquired = true;
        return readCredentialMeta(f.root, f.id).rev;
      });
      // An uncontended operation enters its callback synchronously. The
      // contended path yields while the replacement still owns the lock.
      acquiredDuringVerification = acquired;
      return { ok: true };
    } } }),
  });
  assert.ok(competingWrite, 'verification did not attempt a competing write');
  const acquiredRevision = await competingWrite;
  assert.equal(result.ok, true);
  assert.equal(acquiredDuringVerification, false);
  assert.notEqual(acquiredRevision, f.meta.rev);
  assert.equal(acquiredRevision, readCredentialMeta(f.root, f.id).rev);
});

test('loading a credential rejects material saved for a different engine', async t => {
  const f = credentialFixture(t, 'codex');
  const { credentials: adapter } = await getRuntime('claude');
  assert.throws(() => loadCredential('claude', f.id, { root: f.root, adapter }), error => {
    assert.equal(error.code, 'CREDENTIAL_UNAVAILABLE');
    assert.equal(Object.hasOwn(error, 'secret'), false);
    assert.equal(JSON.stringify(error).includes(f.old), false);
    return true;
  });
});

test('removal protects live credential users alongside saved references', async t => {
  const f = credentialFixture(t);
  const live = {
    'chat:z': { runtime: f.runtime, ready: true, launchConfig: { credential: f.id } },
    'chat:a': { runtime: f.runtime, ready: false, launchConfig: { credential: f.id } },
    'chat:other': { runtime: 'claude', ready: true, launchConfig: { credential: f.id } },
    'chat:unknown': { runtime: f.runtime, ready: false },
  };
  const deps = {
    ...f,
    readIdentity: group => live[group],
    async observe(_baseline, _mode, { identity }) {
      const groups = await Promise.all(Object.keys(live).map(async sessionGroup => {
        const state = await identity(sessionGroup);
        return { sessionGroup, status: state.ready ? 'restart_needed' : 'starting', liveRuntime: state.runtime };
      }));
      return { groups, groupsComplete: true };
    },
  };
  const remove = () => removeCredential({ runtime: f.runtime, id: f.id }, deps);
  const check = async references => {
    const result = await remove();
    assert.equal(result.error?.code, 'IN_USE');
    assert.deepEqual(result.error.references, references);
    assert.equal(result.error.isDefault, false);
    assert.equal(fs.readFileSync(path.join(f.dir, 'secret'), 'utf8'), f.old);
  };
  await check(['chat:a', 'chat:z']);
  f.db.prepare('INSERT INTO group_credential_overrides VALUES (?,?,?), (?,?,?)')
    .run('chat:z', f.runtime, f.id, 'chat:saved', f.runtime, f.id);
  await check(['chat:a', 'chat:saved', 'chat:z']);
  fs.writeFileSync(path.join(f.dir, 'meta.json'), '{broken');
  await check(['chat:a', 'chat:other', 'chat:saved', 'chat:z']);
  f.db.exec('DELETE FROM group_credential_overrides');
  delete live['chat:a'];
  delete live['chat:z'];
  delete live['chat:other'];
  assert.deepEqual(await remove(), { ok: true, data: {} });
  assert.equal(fs.existsSync(f.dir), false);
});

test('removal requires the session list after checking saved references', async t => {
  const f = credentialFixture(t);
  let source = 'tmux';
  const remove = () => removeCredential({ runtime: f.runtime, id: f.id }, {
    ...f,
    observe: async () => ({ groups: [], groupsComplete: false, observationErrors: [{ source, code: 'READ_FAILED' }] }),
  });

  assert.deepEqual(await remove(), { ok: false, error: {
    code: 'CREDENTIAL_UNAVAILABLE',
    message: 'Cannot read running sessions. The credential was not removed. Try again.',
  } });
  assert.equal(fs.readFileSync(path.join(f.dir, 'secret'), 'utf8'), f.old);

  const group = 'chat:saved';
  f.db.prepare('INSERT INTO group_credential_overrides VALUES (?,?,?)').run(group, f.runtime, f.id);
  const inUse = await remove();
  assert.equal(inUse.error?.code, 'IN_USE');
  assert.deepEqual(inUse.error.references, [group]);
  assert.equal(fs.existsSync(f.dir), true);

  f.db.prepare('DELETE FROM group_credential_overrides WHERE session_group = ?').run(group);
  source = 'session';
  assert.deepEqual(await remove(), { ok: true, data: {} });
  assert.equal(fs.existsSync(f.dir), false);
});

function claudeSettingsFixture(t) {
  const directory = path.join(process.env.HOME, '.claude');
  const file = path.join(directory, 'settings.json');
  fs.mkdirSync(directory, { recursive: true });
  const settingsKey = 'fixture settings key';
  const write = () => fs.writeFileSync(file, JSON.stringify({ env: { ANTHROPIC_API_KEY: settingsKey } }));
  const clear = () => fs.rmSync(file, { force: true });
  t.after(clear);
  return { file, settingsKey, write, clear };
}

test('settings overrides reject credential selection before persistence', async t => {
  const f = credentialFixture(t, 'claude');
  const settings = claudeSettingsFixture(t);
  const observe = t.mock.fn(async () => ({ groups: [], groupsComplete: true }));
  const restart = t.mock.fn();
  const select = id => setDefaultCredential({ runtime: f.runtime, id }, { ...f, observe, restart });
  const check = result => {
    assert.equal(result.error?.code, 'CREDENTIAL_OVERRIDDEN');
    assert.ok(result.error.message.includes(settings.file));
    assert.ok(result.error.message.includes('ANTHROPIC_API_KEY'));
    assert.equal(result.error.message.includes(settings.settingsKey), false);
    assert.equal(result.error.message.includes(f.old), false);
    assert.equal(fs.readFileSync(f.config, 'utf8'), '{}\n');
    assert.equal(restart.mock.callCount(), 0);
  };
  settings.write();
  const rejected = await select(f.id);
  check(rejected);
  assert.equal(observe.mock.callCount(), 0);

  const c4 = await import('../../../skills/comm-bridge/scripts/c4-db.js');
  t.after(() => c4.close());
  const c4Dir = credentialDirectory(process.env.ZYLOS_DIR, f.id);
  fs.mkdirSync(c4Dir, { recursive: true });
  t.after(() => fs.rmSync(c4Dir, { recursive: true, force: true }));
  fs.copyFileSync(path.join(f.dir, 'meta.json'), path.join(c4Dir, 'meta.json'));
  fs.copyFileSync(path.join(f.dir, 'secret'), path.join(c4Dir, 'secret'));
  await c4.loadModelValidation();
  assert.throws(() => c4.setSessionCredentialConfig({ sessionGroup: 'origin', runtime: f.runtime, credential: f.id }),
    { code: 'CREDENTIAL_OVERRIDDEN', message: rejected.error.message });

  settings.clear();
  observe.mock.mockImplementation(async () => {
    settings.write();
    return { groups: [], groupsComplete: true };
  });
  check(await select(f.id));
  assert.equal(observe.mock.callCount(), 1);

  fs.writeFileSync(f.config, JSON.stringify({ default_credentials: { claude: f.id } }));
  assert.equal((await select('builtin')).ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.config, 'utf8')).default_credentials, {});
});

test('settings overrides prevent adding or replacing credential material before verification', async t => {
  const f = credentialFixture(t, 'claude');
  const settings = claudeSettingsFixture(t);
  settings.write();
  const { credentials } = await getRuntime(f.runtime);
  const verify = t.mock.fn(async () => ({ ok: true }));
  const runtimeFor = async () => ({ credentials: { ...credentials, verify } });
  const snapshot = () => fs.readdirSync(f.dir).sort().map(name => [name, fs.readFileSync(path.join(f.dir, name), 'utf8')]);
  const old = snapshot();
  const dirs = () => fs.readdirSync(path.dirname(f.dir), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
  const input = { runtime: f.runtime, kind: 'api-key', name: 'New fixture', secret: 'new fixture key' };
  for (const operation of [
    () => addCredential(input, { ...f, runtimeFor }),
    () => replaceCredential({ runtime: f.runtime, id: f.id, secret: input.secret }, { ...f, runtimeFor }),
  ]) {
    const result = await operation();
    assert.equal(result.error?.code, 'CREDENTIAL_OVERRIDDEN');
    assert.ok(result.error.message.includes(settings.file));
    assert.equal(result.error.message.includes(input.secret), false);
    assert.equal(result.error.message.includes(settings.settingsKey), false);
    assert.equal(verify.mock.callCount(), 0);
    assert.deepEqual(dirs(), [f.id]);
    assert.deepEqual(snapshot(), old);
  }
});

test('changing a default confirms and restarts only the group that inherits it', async t => {
  const f = credentialFixture(t);
  f.db.prepare('INSERT INTO group_credential_overrides VALUES (?,?,?)').run('test:override', f.runtime, 'builtin');
  const groups = ['test:override', 'test:inherit'].map(sessionGroup => ({
    sessionGroup, runId: sessionGroup + '-run', liveRuntime: f.runtime, status: 'restart_needed',
  }));
  const restarts = [];
  const dependencies = { root: f.root, database: f.database, observe: async () => ({ groups, groupsComplete: true }),
    restart: target => { restarts.push(target); return { status: 'accepted' }; } };
  const input = { runtime: f.runtime, id: f.id };
  const preview = await setDefaultCredential(input, dependencies);
  assert.equal(preview.error.code, 'CONFIRMATION_REQUIRED');
  assert.deepEqual(preview.error.groups, [
    { sessionGroup: 'test:override', status: 'override_kept' },
    { sessionGroup: 'test:inherit', status: 'restart_needed' },
  ]);
  assert.deepEqual(preview.error.affected, [{ sessionGroup: 'test:inherit', runId: 'test:inherit-run' }]);
  const result = await setDefaultCredential({ ...input, confirmed: true }, dependencies);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(restarts, preview.error.affected);
  assert.equal(JSON.parse(fs.readFileSync(f.config, 'utf8')).default_credentials.codex, f.id);
});

test('deletion refuses a dormant override and a default committed before deletion', async t => {
  const f = credentialFixture(t);
  f.db.exec("INSERT INTO group_runtime_overrides VALUES ('test:dormant', 'claude')");
  f.db.prepare('INSERT INTO group_credential_overrides VALUES (?,?,?)').run('test:dormant', f.runtime, f.id);
  const remove = () => removeCredential({ runtime: f.runtime, id: f.id }, f);
  assert.deepEqual((await remove()).error.references, ['test:dormant']);
  f.db.exec('DELETE FROM group_credential_overrides');
  assert.equal((await setDefaultCredential({ runtime: f.runtime, id: f.id }, f)).ok, true);
  assert.equal((await remove()).error.isDefault, true);
  assert.equal(fs.existsSync(f.dir), true);
});

test('setting a default rechecks after deletion between observation and the lock', async t => {
  const f = credentialFixture(t);
  const result = await setDefaultCredential({ runtime: f.runtime, id: f.id }, {
    ...f,
    observe: async () => {
      assert.equal((await removeCredential({ runtime: f.runtime, id: f.id }, f)).ok, true);
      return f.observe();
    },
  });
  assert.equal(result.error.code, 'CREDENTIAL_NOT_FOUND');
  assert.equal(fs.readFileSync(f.config, 'utf8'), '{}\n');
});

test('verification errors and listing expose only safe credential fields', async t => {
  const f = credentialFixture(t);
  const secret = 'short fixture';
  const privateText = f.meta.baseUrl + ' ' + secret;
  for (const [verify, reason] of [
    [() => ({ ok: false, reason: privateText }), 'unspecified'],
    [() => { throw new Error(privateText, { cause: new Error(privateText) }); }, 'verify_error'],
    [() => ({ ok: false, reason: 'sk_live_fake123' }), 'unspecified'],
    [() => { throw Object.assign(new Error('fixture'), { code: 'sk_live_fake456' }); }, 'verify_error'],
  ]) {
    const result = await replaceCredential({ runtime: f.runtime, id: f.id, secret }, {
      ...f, runtimeFor: async () => ({ credentials: { overrideWarnings: () => [], verify } }), log: () => assert.fail('unexpected log'),
    });
    assert.equal(result.error.code, 'CREDENTIAL_VERIFY_FAILED');
    assert.equal(result.error.reason, reason);
    assert.equal(result.error.baseHost, 'https://fixture.invalid');
    assert.doesNotMatch(JSON.stringify(result), /private|fixture-query|short fixture|sk_live_fake/);
  }
  const result = await listCredentials({ runtime: f.runtime }, f);
  const entry = result.data.find(item => item.id === f.id);
  assert.equal(entry.last4, null);
  assert.equal(entry.baseHost, 'https://fixture.invalid');
  assert.doesNotMatch(JSON.stringify(result), /private|fixture-query|old fixture value/);
});

test('credential loading retries a revision change with a different address', t => {
  const f = credentialFixture(t);
  const replacement = { ...f.meta, rev: '2222222222222222',
    baseUrl: 'https://replacement.invalid' };
  const metaFile = path.join(f.dir, 'meta.json');
  const secretFile = path.join(f.dir, 'secret');
  const read = fs.readFileSync;
  let metaReads = 0;
  const swap = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    const result = read(file, ...args);
    if (file === metaFile && ++metaReads === 1) {
      fs.writeFileSync(metaFile, JSON.stringify(replacement));
      fs.writeFileSync(secretFile, 'replacement fixture');
    }
    return result;
  });
  const loaded = loadCredential(f.runtime, f.id, { root: f.root, adapter: { kinds: { 'api-key': {} } } });
  swap.mock.restore();
  assert.equal(metaReads, 4);
  assert.deepEqual({ rev: loaded.meta.rev, address: loaded.baseUrl, secret: loaded.secret },
    { rev: replacement.rev, address: replacement.baseUrl, secret: 'replacement fixture' });
});

test('Codex add writes private auth and removal preserves shared files', async t => {
  const f = credentialFixture(t);
  const secret = 'fixture credential material 1234';
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url, options.headers.Authorization]);
    return { status: 200 };
  });
  const result = await addCredential({ runtime: 'codex', kind: 'api-key', name: 'Fixture added', secret,
    baseUrl: 'https://fixture.invalid/v1' }, f);
  assert.equal(result.ok, true, JSON.stringify(result));
  const dir = credentialDirectory(f.root, result.data.id);
  const auth = path.join(dir, 'auth.json');
  assert.equal(fs.statSync(auth).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(auth, 'utf8')), { auth_mode: 'apikey', OPENAI_API_KEY: secret });
  assert.equal(fs.existsSync(path.join(dir, 'secret')), false);
  assert.equal(readCredentialMeta(f.root, result.data.id).last4, '1234');
  assert.deepEqual(calls, [['https://fixture.invalid/v1/models', 'Bearer ' + secret]]);
  assert.doesNotMatch(JSON.stringify(result), /fixture credential material/);

  // Use synthetic shared targets so the delete check stays inside this fixture.
  const shared = path.join(f.root, 'shared');
  fs.mkdirSync(shared);
  fs.writeFileSync(path.join(shared, 'config.toml'), 'fixture configuration');
  fs.mkdirSync(path.join(shared, 'sessions'));
  fs.writeFileSync(path.join(shared, 'sessions', 'session'), 'fixture session');
  for (const name of ['config.toml', 'sessions']) {
    fs.unlinkSync(path.join(dir, name));
    fs.symlinkSync(path.join(shared, name), path.join(dir, name));
  }
  const healthFiles = ['runtime-health', 'message-router-probe-cache'].map(directory =>
    path.join(f.root, 'activity-monitor', directory, 'codex.' + result.data.id + '.json'));
  for (const file of healthFiles) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}');
  }
  const alias = path.join(shared, 'root-link');
  fs.symlinkSync(f.root, alias);
  const removed = await removeCredential({ runtime: 'codex', id: result.data.id }, { ...f, root: alias });
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.equal(fs.existsSync(dir), false);
  assert.equal(fs.readdirSync(path.dirname(dir)).some(name => name.startsWith('.del-')), false);
  for (const file of healthFiles) assert.equal(fs.existsSync(file), false, file);
  assert.equal(fs.readFileSync(path.join(shared, 'config.toml'), 'utf8'), 'fixture configuration');
  assert.equal(fs.readFileSync(path.join(shared, 'sessions', 'session'), 'utf8'), 'fixture session');
});

test('deletion after a configured draft send observes its persisted credential reference', async t => {
  const f = credentialFixture(t);
  const store = createStore(f.db, {
    validateComponent: () => true,
    readConfig: () => ({ state: 'ok', config: { session_mode: 'multi', runtime: 'claude' } }),
    readCredentialMeta: id => readCredentialMeta(f.root, id), checkCredentialOverride() {},
  });
  const row = store.insertConversation('in', 'dashboard', 'fixture', 'first', {
    groupName: 'fixture', launch: { runtime: f.runtime, credential: f.id },
  });
  const result = await removeCredential({ id: f.id, runtime: f.runtime }, f);
  assert.equal(result.error.code, 'IN_USE');
  assert.deepEqual(result.error.references, [row.session_group]);
  assert.equal(fs.existsSync(f.dir), true);
});

test('an unknown running group is included in confirmation before restart', async t => {
  const f = credentialFixture(t);
  const target = { sessionGroup: 'test:unknown', runId: 'run-unknown' };
  const result = await setDefaultCredential({ runtime: f.runtime, id: f.id }, {
    ...f, observe: () => ({ groupsComplete: true, groups: [{ ...target, status: 'unknown', liveRuntime: f.runtime }] }),
    restart: () => assert.fail('unconfirmed restart'),
  });
  assert.equal(result.error.code, 'CONFIRMATION_REQUIRED');
  assert.deepEqual(result.error.affected, [target]);
  assert.equal(fs.readFileSync(f.config, 'utf8'), '{}\n');
});

test('listing skips corrupt credentials and removal checks cross-runtime references', async t => {
  const f = credentialFixture(t);
  const badId = 'fixture00002';
  const badDir = credentialDirectory(f.root, badId);
  fs.mkdirSync(badDir);
  fs.writeFileSync(path.join(badDir, 'meta.json'),
    JSON.stringify({ ...f.meta, id: badId, baseUrl: 'relay.example.test' }));
  const warning = t.mock.method(console, 'warn', () => {});

  const result = await listCredentials({ runtime: f.runtime }, f);
  assert.equal(result.ok, true);
  assert.deepEqual(result.data.map(({ id }) => id), ['builtin', f.id]);
  assert.deepEqual(warning.mock.calls.map(call => call.arguments), [
    [{ credential: badId, reason: 'corrupt' }],
  ]);

  fs.writeFileSync(f.config, JSON.stringify({ default_credentials: { claude: badId } }));
  const remove = () => removeCredential({ id: badId, runtime: f.runtime }, f);
  assert.equal((await remove()).error.isDefault, true);
  fs.writeFileSync(f.config, '{}');
  assert.equal((await remove()).ok, true);
  assert.equal(fs.existsSync(badDir), false);
});

test('list maps unavailable health to unknown and includes a known rate-limit recovery time', async t => {
  const f = credentialFixture(t);
  const future = Math.floor(Date.now() / 1000) + 3600;
  const result = await listCredentials({ runtime: f.runtime }, { ...f,
    readHealth: (_runtime, id) => id === f.id ? { publicHealth: 'rate_limited', cooldownUntil: future } : { publicHealth: 'unavailable' },
  });
  assert.deepEqual(result.data.map(({ health }) => health), [
    { state: 'unknown' }, { state: 'rate_limited', until: new Date(future * 1000).toISOString() },
  ]);
});

test('credential metadata distinguishes replacement in progress from a removed directory and missing material', async t => {
  const f = credentialFixture(t);
  fs.renameSync(f.dir, f.dir + '.bak');
  assert.throws(() => readCredentialMeta(f.root, f.id), { code: 'CREDENTIAL_UNAVAILABLE', reason: 'replace in progress' });
  fs.renameSync(f.dir + '.bak', f.dir);
  fs.unlinkSync(path.join(f.dir, 'secret'));
  assert.throws(() => loadCredential(f.runtime, f.id, { root: f.root, adapter: { kinds: { 'api-key': {} } } }),
    { code: 'CREDENTIAL_UNAVAILABLE', reason: 'missing' });
});

test('list fills quota by credential and tolerates a failed quota scan', async t => {
  const f = credentialFixture(t);
  const b = 'fixture00002', dir = credentialDirectory(f.root, b);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ ...f.meta, id: b, name: 'Second' }));
  const list = readQuotas => listCredentials({ runtime: f.runtime }, { ...f, readQuotas });
  const failed = await list(() => { throw new Error('fixture scan failed'); });
  assert.equal(failed.ok, true);
  assert.deepEqual(failed.data.map(({ id, quota }) => [id, quota]), [['builtin', null], [f.id, null], [b, null]]);
  const quota = usedPercent => ({ recordedAt: 123, live: true, fiveHour: { usedPercent, resetsAt: null }, sevenDay: null });
  const expected = new Map([[f.id, quota(12)], [b, quota(40)]]);
  const result = await list(async runtime => { assert.equal(runtime, f.runtime); return expected; });
  assert.equal(result.ok, true);
  assert.deepEqual(result.data.map(({ id, quota }) => [id, quota]), [['builtin', null], ...expected]);
});
