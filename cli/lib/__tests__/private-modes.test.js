import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { listenPrivate } from '../private-socket.js';
import { installationModes } from '../installation-modes.js';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const mode = file => fs.statSync(file).mode & 0o7777;

test('Core pathname listeners use the private bind operation', () => {
  for (const file of [
    'cli/commands/shell.js',
    'cli/lib/sandbox/gateway-http.js',
    'skills/activity-monitor/scripts/supervisor-main.js',
    'skills/comm-bridge/scripts/router/wake-socket.js',
    'skills/dashboard/src/lib/observer-control.js',
    'skills/dashboard/src/lib/sandbox/internal-channel.js',
  ]) {
    const source = fs.readFileSync(new URL('../../../' + file, import.meta.url), 'utf8');
    assert.match(source, /await listenPrivate\(/, file);
    assert.doesNotMatch(source, /\bserver\.listen\(/, file);
  }
});

test('private directory and socket at bind, mask restored before yielding', async t => {
  const dir = fixture(t);
  fs.chmodSync(dir, 0o2755);
  const file = path.join(dir, 'control.sock');
  const server = net.createServer();
  t.after(() => server.close());
  const old = process.umask(0);
  try {
    const ready = listenPrivate(server, file);
    assert.equal(process.umask(), 0);
    assert.equal(mode(dir), 0o2700);
    assert.equal(mode(file), 0o600);
    await ready;
    assert.equal(mode(file), 0o600);
    await assert.rejects(listenPrivate(server, file), { code: 'ERR_SERVER_ALREADY_LISTEN' });
    assert.equal(process.umask(), 0);
    await assert.rejects(listenPrivate(net.createServer(), file), { code: 'EADDRINUSE' });
    assert.equal(process.umask(), 0);
  } finally {
    process.umask(old);
  }
});

test('linked socket directory is rejected without changing its target', async t => {
  const root = fixture(t);
  const link = path.join(root, 'link');
  const server = net.createServer();
  t.after(() => server.close());
  fs.symlinkSync(root, link);
  fs.chmodSync(root, 0o755);
  await assert.rejects(listenPrivate(server, path.join(link, 'a.sock')));
  assert.equal(mode(root), 0o755);
});

test('installation checks report and restrict only named owned paths', t => {
  const root = fixture(t);
  const db = path.join(root, 'components/dashboard/dashboard.db');
  const env = path.join(root, '.env');
  const other = path.join(root, 'unrelated');
  fs.mkdirSync(path.dirname(db), { recursive: true });
  assert.deepEqual(installationModes(root), []);
  fs.chmodSync(root, 0o755);
  for (const file of [env, db, other]) {
    fs.writeFileSync(file, 'sample');
    fs.chmodSync(file, 0o644);
  }
  assert.deepEqual(installationModes(root).map(x => x.file), [root, db]);
  assert.equal(installationModes(root, { fix: true, uid: -1 }).length, 3);
  assert.deepEqual([root, env, db].map(mode), [0o755, 0o644, 0o644]);
  assert.deepEqual(installationModes(root, { fix: true }), []);
  assert.deepEqual([root, env, db, other].map(mode), [0o700, 0o600, 0o600, 0o644]);
  assert.equal(fs.readFileSync(db, 'utf8'), 'sample');
  fs.chmodSync(env, 0o400);
  assert.deepEqual(installationModes(root, { fix: true }), []);
  assert.equal(mode(env), 0o400);
});

test('a linked installation root is resolved while linked children are rejected', t => {
  const parent = fixture(t);
  const root = path.join(parent, 'installation');
  const link = path.join(parent, 'zylos');
  fs.mkdirSync(root);
  fs.chmodSync(root, 0o2755);
  fs.symlinkSync(root, link);

  assert.deepEqual(installationModes(link), [{ file: fs.realpathSync(root), mode: '755', target: '700' }]);
  assert.deepEqual(installationModes(link, { fix: true }), []);
  assert.equal(mode(root), 0o2700);

  const other = path.join(parent, 'other');
  fs.writeFileSync(other, 'sample');
  fs.chmodSync(other, 0o644);
  fs.symlinkSync(other, path.join(root, '.env'));
  assert.equal(installationModes(link, { fix: true })[0]?.error, 'Expected an unlinked installation path');
  assert.equal(mode(other), 0o644);
  assert.ok(installationModes(path.join(parent, 'missing'))[0]?.error);
});

test('linked dashboard data stays unchanged', t => {
  const root = fixture(t);
  const db = path.join(root, 'dashboard.db');
  fs.writeFileSync(db, '');
  fs.chmodSync(db, 0o644);
  fs.mkdirSync(path.join(root, 'components'));
  fs.symlinkSync(root, path.join(root, 'components/dashboard'));
  assert.ok(installationModes(root, { fix: true })[0].error);
  assert.equal(mode(db), 0o644);
});
