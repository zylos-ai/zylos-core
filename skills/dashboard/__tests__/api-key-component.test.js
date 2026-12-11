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
import { apiKeyRequestDecision } from '../src/lib/api-key-scope.js';
import { AuthGate, exchangeApiKeyForToken, generateApiKey, hashApiKey } from '../src/lib/auth.js';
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
    DELETE FROM schema_migrations WHERE version >= 33;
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

test('schema 34 removes only conversation writes, retains key and token identity, and can be replayed', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'key-scope-upgrade-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'dashboard.db');
  const db = new Database(file);
  t.after(() => db.close());
  owner.migrate(db);
  db.exec(`
    DELETE FROM schema_migrations WHERE version = 34;
    INSERT INTO api_keys(id, name, key_hash, scope, last_component) VALUES
      (1, 'mixed', 'mixed-hash', 'conversations.write,groups.read', 'openmax'),
      (2, 'writer', 'writer-hash', 'conversations.write', NULL),
      (3, 'reader', 'reader-hash', 'read', NULL),
      (4, 'administrator', 'admin-hash', 'admin', NULL);
    INSERT INTO api_sessions(token_hash, api_key_id, scope, created_at, expires_at) VALUES
      ('old-token', 1, 'conversations.write,groups.read', 1, 2);
  `);
  const snapshot = () => db.prepare('SELECT id, name, key_hash, scope, last_component FROM api_keys ORDER BY id').all();
  const writerKey = generateApiKey();
  const mixedKey = generateApiKey();
  const setHash = db.prepare('UPDATE api_keys SET key_hash = ? WHERE name = ?');
  setHash.run(hashApiKey(writerKey), 'writer');
  setHash.run(hashApiKey(mixedKey), 'mixed');
  const before = snapshot();
  owner.migrate(db);
  const after = snapshot();
  assert.deepEqual(after, before.map((key, index) => ({ ...key, scope: ['groups.read', 'none', 'read', 'admin'][index] })));
  db.exec('DELETE FROM schema_migrations WHERE version = 34');
  owner.migrate(db);
  assert.deepEqual(snapshot(), after);

  const store = new Store(file);
  t.after(() => store.close());
  const auth = new AuthGate({ auth: { password: 'fixture' } }, store);
  t.after(() => clearInterval(auth._cleanupTimer));
  assert.equal(exchangeApiKeyForToken(writerKey), null);
  assert.equal(exchangeApiKeyForToken(mixedKey)?.scope, 'groups.read');
  const session = store.getApiSession('old-token');
  assert.equal(session.key_scope, 'groups.read');
  assert.equal(apiKeyRequestDecision(session.key_scope, 'GET', '/api/groups/counts').allowed, true);
  assert.deepEqual(apiKeyRequestDecision(session.key_scope, 'POST', '/api/conversations/drafts'),
    { allowed: false, required: 'admin' });
  assert.equal(apiKeysPage(store, new URLSearchParams()).items.find(key => key.name === 'writer').scope, 'none');
  const cli = fileURLToPath(new URL('../scripts/api-key.js', import.meta.url));
  const listed = spawnSync(process.execPath, [cli, 'list'], {
    env: { ...process.env, ZYLOS_DATA_DIR: directory }, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /writer\s+scope=none \(no permissions\)/);
});

test('api-key CLI records each component mutation and sends an owner notice', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'key-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, '.zylos');
  const noticeFile = path.join(root, 'notices');
  fs.mkdirSync(config);
  fs.writeFileSync(path.join(config, 'components.json'), JSON.stringify({ openmax: {}, pages: {} }));

  const file = path.join(root, 'dashboard.db');
  const db = new Database(file);
  t.after(() => db.close());
  owner.migrate(db);
  const cli = fileURLToPath(new URL('../scripts/api-key.js', import.meta.url));
  const packageRoot = fileURLToPath(new URL('../../../', import.meta.url));
  // Capture only the notice subprocess. The key CLI, identity resolver and database run normally.
  const preload = 'data:text/javascript,' + encodeURIComponent(`
    import { appendFileSync, readFileSync } from 'node:fs';
    import { basename } from 'node:path';
    if (process.argv[1] && basename(process.argv[1]) === 'c4-send.js') {
      appendFileSync(${JSON.stringify(noticeFile)}, readFileSync(0, 'utf8'));
      process.exit(0);
    }
  `);
  const env = { ...process.env, ZYLOS_DIR: root, ZYLOS_DATA_DIR: root, ZYLOS_PACKAGE_ROOT: packageRoot };
  delete env.ZYLOS_COMPONENT;
  env.NODE_OPTIONS = [env.NODE_OPTIONS, '--import=' + preload].filter(Boolean).join(' ');
  const run = (component, ...args) => spawnSync(process.execPath, [cli, ...args], {
    env: component === undefined ? env : { ...env, ZYLOS_COMPONENT: component },
    encoding: 'utf8',
    timeout: 5000,
  });
  const attribution = name => db.prepare('SELECT last_component FROM api_keys WHERE name = ?').get(name)?.last_component;
  const notices = () => fs.existsSync(noticeFile) ? fs.readFileSync(noticeFile, 'utf8').trimEnd().split('\n') : [];

  for (const [component, command, ...args] of [
    ['openmax', 'generate', 'reader'],
    ['pages', 'rotate', 'reader'],
    ['openmax', 'set-scope', 'reader', 'admin'],
  ]) {
    const before = notices().length;
    const result = run(component, command, ...args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(attribution('reader'), component);
    assert.equal(notices().length, before + 1);
    assert.equal(notices().at(-1), `Component ${component} ran api-key.js ${command} for key "reader".`);
  }
  assert.equal(run(undefined, 'generate', 'owner-reader').status, 0);
  assert.equal(run(undefined, 'rotate', 'owner-reader').status, 0);
  assert.equal(run(undefined, 'set-scope', 'owner-reader', 'admin').status, 0);
  assert.equal(attribution('owner-reader'), null);
  assert.equal(notices().length, 3);
  const rejected = run('unregistered', 'generate', 'unresolved-reader');
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /Component is not installed/);
  assert.equal(attribution('unresolved-reader'), undefined);
  assert.equal(notices().length, 3);
});
