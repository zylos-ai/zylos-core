import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { previewComponentProfile } from '../../../../cli/lib/sandbox/profile.js';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fixture } from './c4-v2-test-helpers.js';
import { sendExternal } from '../c4-send-external.js';

function setup(t) {
  const { db, store, filename } = fixture(t, {}, true);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'send-entry-'));
  const dir = path.join(root, '.claude/skills');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = path.join(dir, 'demo', 'scripts', 'send.js');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  const marker = path.join(dir, 'component-started');
  fs.writeFileSync(script, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')`);
  const api = { ...store, getDb: () => db,
    getConversationsByRange: (a, b) => db.prepare('SELECT * FROM conversations WHERE id>=? AND id<=?').all(a, b) };
  return { db, store, filename, root, dir, script, marker, api };
}
const request = { channel: 'demo', endpoint: 'endpoint' };

test('audit rollback prevents component; actual exit failure preserves audit', async t => {
  const { api, db, dir, script, marker } = setup(t);
  db.exec("CREATE TRIGGER reject_send BEFORE INSERT ON conversations BEGIN SELECT RAISE(ABORT,'reject'); END");
  await assert.rejects(sendExternal(request, 'body', { api, skillsDir: dir }), { code: 'DB_WRITE_FAILED' });
  assert.equal(fs.existsSync(marker), false); assert.equal(db.prepare('SELECT count(*) n FROM conversations').get().n, 0);
  db.exec('DROP TRIGGER reject_send');
  fs.writeFileSync(script, 'process.exit(1)');
  await assert.rejects(sendExternal(request, 'body', { api, skillsDir: dir }), { code: 'SEND_FAILED', exitCode: 1 });
  assert.deepEqual(db.prepare('SELECT status,delivery_action FROM conversations').get(),
    { status: 'failed', delivery_action: 'send_failed' });
});

test('real component receives maximum endpoint and preserves shell metacharacters', async t => {
  const { api, dir, script, db, filename } = setup(t);
  const output = path.join(dir, 'argv.json');
  const sqlite = createRequire(import.meta.url).resolve('better-sqlite3');
  fs.writeFileSync(script, `const fs = require('node:fs'); const Database = require(${JSON.stringify(sqlite)});
    const db = new Database(${JSON.stringify(filename)}, {readonly:true});
    const rows = db.prepare('SELECT count(*) n FROM conversations').get().n;
    db.close(); fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify({args:process.argv.slice(2), rows}));`);
  for (const [index, endpoint] of ['x'.repeat(131071), 'a\'"$`\\\nroute'].entries()) {
    await sendExternal({ ...request, endpoint }, 'body', { api, skillsDir: dir });
    assert.deepEqual(JSON.parse(fs.readFileSync(output)), { args: [endpoint, 'body'], rows: index + 1 });
  }
  assert.equal(db.prepare('SELECT count(*) n FROM conversations').get().n, 2);
});

function startUpgrade(root) {
  const upgrades = path.join(root, 'sandbox/upgrades');
  fs.mkdirSync(upgrades, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(upgrades, 'demo.json'), '{}');
}

test('upgrade before session resolution or BeforeSend creates no outbound audit row', async t => {
  const { api, db, root, dir, marker } = setup(t);
  startUpgrade(root);
  await assert.rejects(sendExternal(request, 'body', { api, skillsDir: dir }),
    { code: 'UPGRADE_IN_PROGRESS', message: /Message not sent/ });
  assert.equal(fs.existsSync(marker), false);
  assert.equal(db.prepare('SELECT count(*) n FROM conversations').get().n, 0);
});

test('upgrade after BeforeSend and outbound insert records a definitive refusal', async t => {
  const { api, db, root, dir, marker } = setup(t);
  const insert = api.insertConversation;
  api.insertConversation = (...args) => {
    const record = insert(...args);
    startUpgrade(root);
    return record;
  };
  await assert.rejects(sendExternal(request, 'body', { api, skillsDir: dir }),
    { code: 'UPGRADE_IN_PROGRESS', message: /Message not sent/ });
  assert.equal(fs.existsSync(marker), false);
  assert.deepEqual(db.prepare('SELECT status,delivery_action FROM conversations').get(),
    { status: 'failed', delivery_action: 'spawn_failed' });
});

test('a sender spawn error removes process listeners before close', async t => {
  const { api, dir } = setup(t);
  const events = ['exit', 'SIGTERM', 'SIGINT', 'SIGHUP'];
  const counts = () => events.map(event => process.listenerCount(event));
  const before = counts();
  const spawnSender = () => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn failed'), { code: 'ENOENT' })));
    return child;
  };
  await assert.rejects(sendExternal(request, 'body', { api, skillsDir: dir, spawnSender }),
    { code: 'COMPONENT_SPAWN_FAILED' });
  assert.deepEqual(counts(), before);
});

test('a launched sender killed during drain keeps delivery unconfirmed', async t => {
  const { api, db, root, dir } = setup(t);
  const profiles = path.join(root, 'sandbox/profiles/components');
  fs.mkdirSync(profiles, { recursive: true, mode: 0o700 });
  const { profile } = previewComponentProfile(root, 'demo', path.join(dir, 'demo'));
  fs.writeFileSync(path.join(profiles, 'demo.json'), JSON.stringify({ ...profile, enabled: true }), { mode: 0o600 });
  const spawnSender = (_file, _args, options) => {
    assert.equal(options.detached, true);
    const child = new EventEmitter();
    queueMicrotask(() => {
      startUpgrade(root);
      child.emit('close', null, 'SIGKILL');
    });
    return child;
  };
  await assert.rejects(sendExternal(request, 'body', { api, skillsDir: dir, spawnSender }),
    { code: 'SEND_FAILED', message: /Delivery unconfirmed/ });
  assert.deepEqual(db.prepare('SELECT status,delivery_action FROM conversations').get(),
    { status: 'failed', delivery_action: 'send_failed' });
});

test('a service bridge refusal records the send as never started', async t => {
  const { api, db, root, dir } = setup(t);
  const profiles = path.join(root, 'sandbox/profiles/components');
  fs.mkdirSync(profiles, { recursive: true, mode: 0o700 });
  const { profile } = previewComponentProfile(root, 'demo', path.join(dir, 'demo'));
  fs.writeFileSync(path.join(profiles, 'demo.json'), JSON.stringify({ ...profile, enabled: true }), { mode: 0o600 });
  const spawnSender = (_file, args) => {
    assert.equal(path.basename(args[0]), 'service-exec.js');
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('close', 69, null));
    return child;
  };
  await assert.rejects(sendExternal(request, 'body', { api, skillsDir: dir, spawnSender }), {
    code: 'COMPONENT_SPAWN_FAILED', message: /not sent/,
  });
  assert.deepEqual(db.prepare('SELECT status,delivery_action FROM conversations').get(),
    { status: 'failed', delivery_action: 'spawn_failed' });
});
