import assert from 'node:assert/strict';
import test from 'node:test';
import * as schema from '../c4-schema.js';
import { migrateDatabase } from '../sqlite-schema.js';
import { fixture } from './c4-v2-test-helpers.js';
import { snapshot } from './helpers/c4-v2-fixtures.js';

test('v11 adds an empty credential overrides table and preserves existing data', t => {
  const { db, store } = fixture(t);
  db.exec('DROP TABLE group_credential_overrides; PRAGMA user_version=10');
  store.insertConversation('in', 'telegram', 'room', 'keep this message');
  const before = snapshot(db);

  migrateDatabase(db, schema);

  const after = snapshot(db);
  assert.equal(after.version, 11);
  assert.deepEqual(after.rows.group_credential_overrides, []);
  assert.deepEqual(
    Object.fromEntries(Object.entries(after.rows).filter(([table]) => table !== 'group_credential_overrides')),
    before.rows,
  );
  assert.deepEqual(after.schema.filter(row =>
    row.name !== 'group_credential_overrides' && row.name !== 'sqlite_autoindex_group_credential_overrides_1'), before.schema);
});

test('session launch applies a credential override, default, or builtin in that order', t => {
  const config = { session_mode: 'single', runtime: 'claude', default_credentials: { claude: 'x' } };
  const { db, store } = fixture(t, { readConfig: () => ({ state: 'ok', config }) });
  const launch = sessionMode => store.resolveSessionLaunchConfig({ sessionGroup: 'origin', sessionMode });
  assert.equal(launch('single').credential, 'x');
  assert.equal(launch('multi').credential, 'x');
  db.exec("INSERT INTO group_credential_overrides VALUES ('origin', 'claude', 'y')");
  assert.equal(launch('single').credential, 'y');
  assert.deepEqual(store.listOverridesForGroups(['origin']), {
    runtime: [], model: [],
    credential: [{ sessionGroup: 'origin', runtime: 'claude', credentialId: 'y' }],
    defaultCredentials: { claude: 'x' },
  });
  db.exec("UPDATE group_credential_overrides SET credential_id='builtin'");
  assert.deepEqual(launch('single'), { runtime: 'claude', mode: 'default' });
  db.exec('DELETE FROM group_credential_overrides');
  delete config.default_credentials;
  assert.deepEqual(launch('single'), { runtime: 'claude', mode: 'default' });
});

test('legacy single-session launch uses the runtime default credential', t => {
  const config = { runtime: 'claude', default_credentials: { claude: 'x' } };
  const { store } = fixture(t, { readConfig: () => ({ state: 'ok', config }) });
  assert.deepEqual(store.readSessionLaunchConfig({ sessionGroup: null, sessionMode: 'single' }), {
    launchConfig: { runtime: 'claude', mode: 'default', credential: 'x' },
    runtimeSource: 'default',
  });
});

test('finalizing group deletion removes its credential override', t => {
  const { db, store } = fixture(t);
  store.insertConversation('in', 'telegram', 'room', 'old message');
  store.cancelQueued('telegram', { requestId: 'stop', notice: 'old notice', interrupt: { status: 'skipped' } });
  db.exec("INSERT INTO group_credential_overrides VALUES ('telegram', 'claude', 'x'), ('origin', 'claude', 'y')");
  const targetKey = JSON.stringify(['group', 'telegram']);
  const operationId = 'delete-test';
  store.beginGroupDeletion('telegram', {
    ...store.getDeletionPreviewBoundary(targetKey), targetKey, operationId, actor: 'password:owner',
  });
  assert.equal(store.finalizeGroupDeletion('telegram', { operationId }).retainedMessages, 0);
  assert.deepEqual(store.listOverridesForGroups(['telegram', 'origin']).credential,
    [{ sessionGroup: 'origin', runtime: 'claude', credentialId: 'y' }]);
});

test('credential-only admission pins its runtime and retains explicit builtin', t => {
  const { db, store } = fixture(t, {
    readConfig: () => ({ state: 'ok', config: { runtime: 'claude', session_mode: 'multi' } }),
    checkCredentialOverride() {},
  });
  const prepared = store.prepareGroupStart('telegram', { credential: 'builtin' });
  assert.equal(prepared.selectedRuntime, 'claude');
  assert.equal(prepared.credential, 'builtin');
  store.markGroupStart('telegram', { requestId: 'credential-only-start', config: prepared });
  assert.deepEqual(db.prepare('SELECT * FROM group_credential_overrides').all(), [
    { session_group: 'telegram', runtime: 'claude', credential_id: 'builtin' },
  ]);
  assert.equal(store.resolveSessionLaunchConfig({ sessionGroup: 'telegram', sessionMode: 'multi' }).runtime, 'claude');
});

test('credential configuration rejects a different runtime and keeps the previous override', t => {
  const id = 'fixture00001';
  const { store } = fixture(t, {
    readConfig: () => ({ state: 'ok', config: { runtime: 'claude', session_mode: 'multi' } }),
    readCredentialMeta: () => ({ runtime: 'codex' }),
    checkCredentialOverride() {},
  });
  assert.throws(() => store.setSessionCredentialConfig({ sessionGroup: 'origin', runtime: 'claude', credential: id }),
    { code: 'CREDENTIAL_RUNTIME_MISMATCH' });
  assert.deepEqual(store.getSessionCredentialConfig({ sessionGroup: 'origin', runtime: 'claude' }),
    { configured: null, resolved: { id: 'builtin', source: 'builtin' } });
});
