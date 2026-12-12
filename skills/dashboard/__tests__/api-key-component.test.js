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
import { hostPeerAvailability, peerPlatform } from '../src/lib/peer-platform.js';

test('peer support uses fixed executable paths and keeps PM2 out of CLI enforcement', async () => {
  const checked = [];
  const linux = executable => peerPlatform({ platform: 'linux', executable });
  const supported = () => linux(file => { checked.push(file); return file === '/sbin/ss'; });
  assert.deepEqual(supported(), { ss: '/sbin/ss', reason: null });
  assert.deepEqual(checked, ['/usr/bin/ss', '/bin/ss', '/usr/sbin/ss', '/sbin/ss']);
  assert.equal(linux(file => file === '/tmp/bin/ss').reason, 'ss_or_socket_unavailable');
  assert.equal(peerPlatform({ platform: 'darwin', executable: assert.fail }).reason, 'linux_required');
  assert.deepEqual(await hostPeerAvailability(async () => [], supported), { available: true, reason: null });
  assert.deepEqual(await hostPeerAvailability(async () => { throw new Error('missing PM2'); }, supported),
    { available: false, reason: 'pm2_unavailable' });
});

test('the three key mutations refuse host identities by default', async () => {
  const env = { ZYLOS_COMPONENT: 'openmax' };
  const load = async () => ({ resolveHostComponent(value) {
    if (value !== 'openmax') throw new Error('unresolved component');
    return { name: value };
  } });
  assert.equal(ENFORCE_COMPONENT_KEY_REFUSAL, true);
  for (const command of ['generate', 'rotate', 'set-scope']) {
    assert.equal(await resolveApiKeyComponent(command, { env, load, enforce: false }), 'openmax');
    assert.equal(await resolveApiKeyComponent(command, { env: {}, load }), null);
    await assert.rejects(resolveApiKeyComponent(command, { env, load, platform: () => ({ ss: '/usr/bin/ss' }) }),
      /owner-granted permissions on the Dashboard socket/);
    assert.equal(await resolveApiKeyComponent(command, { env, load, platform: () => ({ ss: null }) }), 'openmax');
    await assert.rejects(resolveApiKeyComponent(command, { env: { ZYLOS_COMPONENT: '' }, load }), /unresolved/);
  }
  assert.equal(await resolveApiKeyComponent('list', { env, enforce: true }), null);
});

test('owner notices identify the caller, operation and key name and log a send failure once', async () => {
  const notices = [];
  const warnings = [];
  const options = {
    load: async () => ({ readZylosConfigOrThrow: () => ({}) }),
    notice: message => { notices.push(message); return true; },
    warn: warning => warnings.push(warning),
  };
  for (const command of ['generate', 'rotate', 'set-scope']) {
    await notifyApiKeyComponent('openmax', command, 'reader', options);
    assert.equal(notices.at(-1), `Component openmax ran api-key.js ${command} for key "reader". This host cannot verify socket peers, so Core allowed the component operation.`);
    await notifyApiKeyComponent(null, command, 'owner-reader', options);
    assert.equal(notices.at(-1), `A local program without a component identity ran api-key.js ${command} for key "owner-reader".`);
  }
  assert.equal(notices.length, 6);
  assert.deepEqual(warnings, []);
  await notifyApiKeyComponent(null, 'generate', 'reader', { ...options, notice: () => false });
  assert.deepEqual(warnings, ['Could not send the Dashboard API key owner notice.']);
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

test('legacy custom keys retain stored scopes and expose only effective permissions', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-key-scope-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'dashboard.db');
  const store = new Store(file);
  t.after(() => store.close());
  const writerKey = generateApiKey();
  const mixedKey = generateApiKey();
  const mixedScope = 'conversations.write,groups.read';
  store.insertApiKey({ name: 'writer', keyHash: hashApiKey(writerKey), scope: 'conversations.write' });
  const { lastInsertRowid } = store.insertApiKey({ name: 'mixed', keyHash: hashApiKey(mixedKey), scope: mixedScope });
  store.insertApiSession({ tokenHash: 'old-token', apiKeyId: lastInsertRowid, scope: mixedScope, createdAt: 1, expiresAt: 2 });
  const auth = new AuthGate({ auth: { password: 'fixture' } }, store);
  t.after(() => clearInterval(auth._cleanupTimer));
  assert.equal(exchangeApiKeyForToken(writerKey), null);
  assert.equal(exchangeApiKeyForToken(mixedKey)?.scope, mixedScope);
  const session = store.getApiSession('old-token');
  assert.equal(session.key_scope, mixedScope);
  assert.equal(apiKeyRequestDecision(session.key_scope, 'GET', '/api/groups/counts').allowed, true);
  assert.deepEqual(apiKeyRequestDecision(session.key_scope, 'POST', '/api/conversations/drafts'),
    { allowed: false, required: 'admin' });
  assert.equal(store.getApiKeyByName('writer').scope, 'conversations.write');
  const cli = fileURLToPath(new URL('../scripts/api-key.js', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {
    env: { ...process.env, ZYLOS_DATA_DIR: directory }, encoding: 'utf8', timeout: 5000,
  });
  const listed = run('list');
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /writer\s+scope=\(no permissions\)/);
  assert.match(listed.stdout, /mixed\s+scope=groups\.read\s/);
  const refused = run('set-scope', 'mixed', 'conversations.write');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /scope/i);
  assert.equal(store.getApiKeyByName('mixed').scope, mixedScope);
});

test('api-key CLI refuses component mutations and notifies the owner about successful local mutations', t => {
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
    import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) {
      const result = next(url, context);
      if (!new URL(url).pathname.endsWith('/peer-platform.js')) return result;
      return { ...result, source: Buffer.from(result.source).toString().replace(
        'platform = process.platform, executable = isExecutable',
        'platform = ' + JSON.stringify(process.env.TEST_PEER_PLATFORM) +
          ', executable = file => process.env.TEST_HAS_SYSTEM_SS === "yes" && file === "/usr/bin/ss"') };
    } });
    if (process.argv[1] && basename(process.argv[1]) === 'c4-send.js') {
      appendFileSync(${JSON.stringify(noticeFile)}, readFileSync(0, 'utf8'));
      process.exit(0);
    }
  `);
  const env = { ...process.env, ZYLOS_DIR: root, ZYLOS_DATA_DIR: root, ZYLOS_PACKAGE_ROOT: packageRoot,
    TEST_PEER_PLATFORM: 'linux', TEST_HAS_SYSTEM_SS: 'yes' };
  delete env.ZYLOS_COMPONENT;
  env.NODE_OPTIONS = [env.NODE_OPTIONS, '--import=' + preload].filter(Boolean).join(' ');
  const run = (component, ...args) => spawnSync(process.execPath, [cli, ...args], {
    env: component === undefined ? env : { ...env, ZYLOS_COMPONENT: component },
    encoding: 'utf8',
    timeout: 5000,
  });
  const readKey = name => db.prepare('SELECT key_hash, scope, last_component, revoked_at FROM api_keys WHERE name = ?').get(name);
  const notices = () => fs.existsSync(noticeFile) ? fs.readFileSync(noticeFile, 'utf8').trimEnd().split('\n') : [];

  // A disabled refusal or a missing notice call changes these command results or notice counts.
  const refused = run('openmax', 'generate', 'x', 'admin');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /owner-granted permissions on the Dashboard socket/);
  assert.equal(readKey('x'), undefined);
  assert.deepEqual(notices(), []);
  for (const [command, ...args] of [
    ['generate', 'owner-reader', 'read'],
    ['set-scope', 'owner-reader', 'admin'],
    ['rotate', 'owner-reader'],
  ]) {
    const before = notices().length;
    const result = run(undefined, command, ...args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(notices().length, before + 1);
    assert.equal(notices().at(-1), `A local program without a component identity ran api-key.js ${command} for key "owner-reader".`);
  }
  const key = readKey('owner-reader');
  assert.equal(key.last_component, null);
  assert.equal(key.scope, 'admin');
  for (const args of [['rotate', 'owner-reader'], ['set-scope', 'owner-reader', 'read']]) {
    const result = run('openmax', ...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /owner-granted permissions on the Dashboard socket/);
    assert.deepEqual(readKey('owner-reader'), key);
  }
  const empty = run('', 'generate', 'core-reader');
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /Component identity could not be resolved/);
  assert.equal(readKey('core-reader'), undefined);
  const rejected = run('unregistered', 'generate', 'unresolved-reader');
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /Component is not installed/);
  assert.equal(readKey('unresolved-reader'), undefined);
  // Extending the identity check or notice to list and revoke would fail these assertions.
  const listed = run('openmax', 'list');
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /owner-reader\s+scope=admin\s+status=active/);
  const revoked = run('openmax', 'revoke', 'owner-reader');
  assert.equal(revoked.status, 0, revoked.stderr);
  assert.ok(readKey('owner-reader').revoked_at);
  assert.equal(notices().length, 3);

  // A PATH-based gate either misses fixed system ss above or accepts this private executable below.
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'ss'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  env.PATH = bin;
  assert.equal(run('openmax', 'generate', 'still-refused').status, 1);
  env.TEST_HAS_SYSTEM_SS = 'no';
  for (const platform of ['linux', 'darwin']) {
    env.TEST_PEER_PLATFORM = platform;
    env.TEST_HAS_SYSTEM_SS = platform === 'darwin' ? 'yes' : 'no';
    const before = notices().length;
    const name = platform + '-reader';
    for (const [command, ...args] of [['generate', name], ['rotate', name], ['set-scope', name, 'admin']]) {
      assert.equal(run('openmax', command, ...args).status, 0);
      assert.equal(readKey(name).last_component, 'openmax');
      assert.match(notices().at(-1), /Component openmax .*cannot verify socket peers/);
    }
    assert.equal(notices().length, before + 3);
  }
});
