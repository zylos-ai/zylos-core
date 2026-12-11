import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Database from '../../comm-bridge/scripts/sqlite-driver.js';
import { Store } from '../src/lib/store.js';
import { dashboardSchemaOwner as owner } from '../src/lib/schema-owner.js';
import { apiKeysPage } from '../src/lib/api-key-list.js';
import { ENFORCE_COMPONENT_KEY_REFUSAL, notifyApiKeyComponent, resolveApiKeyComponent } from '../scripts/api-key-component.js';

test('the three key mutations resolve host identities and can be disabled together', async () => {
  const env = { ZYLOS_COMPONENT: 'openmax' };
  const load = async () => ({ resolveHostComponent(value) {
    if (value !== 'openmax') throw new Error('unresolved component');
    return { name: value };
  } });
  assert.equal(ENFORCE_COMPONENT_KEY_REFUSAL, false);
  for (const command of ['generate', 'rotate', 'set-scope']) {
    assert.equal(await resolveApiKeyComponent(command, { env, load }), 'openmax');
    assert.equal(await resolveApiKeyComponent(command, { env: {}, enforce: true }), null);
    await assert.rejects(resolveApiKeyComponent(command, { env, load, enforce: true }), /cannot run/);
    await assert.rejects(resolveApiKeyComponent(command, { env: { ZYLOS_COMPONENT: '' }, load }), /unresolved/);
  }
  assert.equal(await resolveApiKeyComponent('list', { env, enforce: true }), null);
});

test('owner notices identify the operation and key name for component mutations only', async () => {
  const notices = [];
  const options = {
    load: async () => ({ readZylosConfigOrThrow: () => ({}) }),
    notice: message => { notices.push(message); return true; },
  };
  for (const command of ['generate', 'rotate', 'set-scope']) {
    await notifyApiKeyComponent('openmax', command, 'reader', options);
    await notifyApiKeyComponent(null, command, 'owner-reader', options);
    assert.equal(notices.at(-1), `Component openmax ran api-key.js ${command} for key "reader".`);
  }
  assert.equal(notices.length, 3);
});

test('schema migration preserves old keys and attribution survives owner mutations', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'key-attribution-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'dashboard.db');
  const db = new Database(file);
  owner.migrate(db);
  db.exec(`ALTER TABLE api_keys DROP COLUMN last_component;
    DELETE FROM schema_migrations WHERE version = 33;
    INSERT INTO api_keys(name, key_hash, scope) VALUES ('old', 'old-hash', 'read');`);
  const cli = fileURLToPath(new URL('../scripts/api-key.js', import.meta.url));
  const incompatible = spawnSync(process.execPath, [cli, 'list'], {
    env: { ...process.env, ZYLOS_DATA_DIR: directory }, encoding: 'utf8',
  });
  assert.equal(incompatible.status, 1);
  assert.match(incompatible.stderr, /Dashboard requires an upgrade/);
  owner.migrate(db);
  assert.deepEqual(db.prepare('SELECT key_hash, last_component FROM api_keys WHERE name = ?').get('old'),
    { key_hash: 'old-hash', last_component: null });
  db.close();

  const store = new Store(file);
  t.after(() => store.close());
  store.insertApiKey({ name: 'reader', keyHash: 'initial-hash', scope: 'read', component: 'openmax' });
  assert.equal(store.getApiKeyByName('reader').last_component, 'openmax');
  assert.equal(store.setApiKeyScope('reader', 'read', 'pages').last_component, 'pages');
  assert.equal(store.rotateApiKey('reader', 'new-hash', 'openmax').last_component, 'openmax');
  assert.equal(store.rotateApiKey('reader', 'owner-hash').last_component, 'openmax');
  assert.equal(store.setApiKeyScope('reader', 'read').last_component, 'openmax');
  const { items } = apiKeysPage(store, new URLSearchParams());
  assert.equal(items.find(key => key.name === 'reader').last_component, 'openmax');
  assert.equal(items.find(key => key.name === 'old').last_component, null);
  assert.ok(items.every(key => !Object.hasOwn(key, 'key_hash')));
});
