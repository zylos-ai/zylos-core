import test from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import Database from '../../comm-bridge/scripts/sqlite-driver.js';
import { Store } from '../src/lib/store.js';

import { ChatConversations } from '../src/lib/chat/conversations.js';
import { C4Reader } from '../src/lib/c4-reader.js';
import { ChatAttachments } from '../src/lib/chat/attachments.js';
import { evaluateBeforeSend } from '../scripts/send-hook.js';
import { acceptDelivery } from '../src/lib/chat/channel.js';
import { runSend } from '../scripts/send.js';

import { CONTENT_PREFIX } from '../../comm-bridge/scripts/c4-content-schema.js';
import { guardDatabase } from '../../comm-bridge/scripts/sqlite-schema.js';
import * as schema from '../../comm-bridge/scripts/c4-schema.js';

// Boundary: real read-only hook and post-storage receiver over private files/DBs.
// Run for attachment validation/association/routing changes; skip unrelated UI.
// No HTTP/runtime/PM2/tmux. The isolated runner owns the outer environment;
// fixture resources close before cleanup, including on a failed assertion.
function fixture(t) {
  for (const key of ['HOME', 'ZYLOS_DIR', 'PM2_HOME', 'TMPDIR']) {
    assert.ok(process.env[key] && !process.env[key].startsWith(os.userInfo().homedir + path.sep));
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'attachment-send-'));
  const env = { ...process.env, ZYLOS_DIR: root };
  fs.mkdirSync(path.join(root, 'comm-bridge'));
  fs.mkdirSync(path.join(root, 'components/dashboard'), { recursive: true });
  fs.mkdirSync(path.join(root, 'workspace'));
  const corePath = path.join(root, 'comm-bridge/c4.db');
  const dashboardPath = path.join(root, 'components/dashboard/dashboard.db');
  console.log(JSON.stringify({ home: env.HOME, zylosDir: root, pm2Home: env.PM2_HOME,
    tmpdir: env.TMPDIR, privateSocket: path.join(root, 'tmux.sock'), corePath, dashboardPath }));
  const core = new Database(corePath); guardDatabase(core, schema);
  core.prepare('INSERT INTO channel_namespaces(namespace,component_name) VALUES(?,?)').run('dash', 'dashboard');
  const store = new Store(dashboardPath), conversations = new ChatConversations({ store });
  const a = conversations.create(), b = conversations.create();
  const reader = new C4Reader(root);
  const cleanup = [];
  const attachments = new ChatAttachments({ store, c4Reader: reader, zylosDir: root });
  const add = (content, change = {}) => {
    const localId = change.endpoint_id ?? a.localId;
    const values = { direction: 'out', channel: 'dashboard', endpoint_id: localId,
      session_group: `dash:${localId}`, content, ...change };
    const result = core.prepare(`INSERT INTO conversations(direction,channel,endpoint_id,session_group,content,status)
      VALUES(@direction,@channel,@endpoint_id,@session_group,@content,'failed')`).run(values);
    return core.prepare('SELECT * FROM conversations WHERE id=?').get(result.lastInsertRowid);
  };
  for (const c of [a, b]) {
    const row = add('initial inbound', { direction: 'in', endpoint_id: c.localId });
    core.prepare('INSERT INTO group_heads(session_group,head_id) VALUES(?,?)').run(row.session_group, row.id);
  }
  const register = async (kind = 'file', name = 'report.txt') => {
    const source = path.join(root, 'workspace', name);
    fs.writeFileSync(source, kind === 'image' ? Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) : 'agent bytes');
    const result = await attachments.register(a, { kind, path: source });
    return { ...result, id: result.attachmentId, source };
  };
  const upload = () => attachments.prepareUser(a, { name: 'user.txt', mime: 'text/plain', principal: 'cookie', stream: Readable.from(['user bytes']) });
  const input = (content, change = {}) => ({ version: 1, hook_event_name: 'BeforeSend',
    hook_id: 'dashboard.content', request_id: 'request', invocation_id: 'invocation',
    request: { channel: 'dashboard', endpoint: a.localId, content, options: { groupName: a.localId }, ...change },
    context: { session_group: 'origin' } });
  const hook = (content, change = {}) => evaluateBeforeSend(input(content, change), { env });
  t.after(async () => { for (const close of cleanup) await close(); await attachments.close(); reader.close(); if (store.db.open) store.close(); if (core.open) core.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, env, core, store, a, b, attachments, register, upload, input, hook, add, cleanup,
    count: () => store.db.prepare('SELECT count(*) n FROM chat_attachment_messages').get().n,
    age: (id, age) => store.db.prepare('UPDATE chat_attachments SET created_at=? WHERE id=?').run(Date.now() - age, id) };
}
const block = (record, extra = {}) => ({ id: 'attachment_' + record.id.replace(/-/g, ''),
  type: `x-zylos.${record.kind}`, schemaVersion: 1,
  data: { attachmentId: record.id, nameSnapshot: record.name }, fallbackText: record.name, ...extra });
const content = (...blocks) => CONTENT_PREFIX + JSON.stringify({ version: 1, kind: 'message', messageId: 'reusable_message_id',
  fallbackText: 'Registered attachments', blocks });
const packet = row => ({ version: 1, c4_id: row.id, channel: row.channel, endpoint_id: row.endpoint_id, session_group: row.session_group, content: row.content });
function snapshot(root) {
  const out = {};
  const visit = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name), key = path.relative(root, file), stat = fs.lstatSync(file);
      out[key] = { mode: stat.mode, uid: stat.uid, gid: stat.gid, mtime: stat.mtimeMs, size: stat.size, hash: entry.isDirectory() ? null : createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
      if (entry.isDirectory()) visit(file);
    }
  };
  visit(root); return out;
}

// SQLite read-only WAL connections may create sidecars/update read marks:
// https://sqlite.org/wal.html#read_only_databases . This asserts business
// immutability and explicitly does not claim physical zero writes.
function logicalContents(f) {
  return [f.core, f.store.db].map((database, index) => {
    const temporary = !database.open;
    const db = temporary ? new Database(path.join(f.root, index ? 'components/dashboard/dashboard.db' : 'comm-bridge/c4.db'),
      { readonly: true, fileMustExist: true }) : database;
    try {
      const schema = db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name').all();
      return { schema, tables: schema.filter(row => row.type === 'table').map(row => ({ name: row.name,
        rows: db.prepare('SELECT * FROM "' + row.name.replaceAll('"', '""') + '"').all()
          .map(value => JSON.stringify(value)).sort() })) };
    } finally { if (temporary) db.close(); }
  });
}
function audit(f) {
  const logical = logicalContents(f);
  return { logical, files: snapshot(f.root) };
}
function assertAudit(f, before) {
  const after = snapshot(f.root), files = before.files;
  const databases = ['comm-bridge/c4.db', 'components/dashboard/dashboard.db'];
  const sidecars = new Set(databases.flatMap(file => [file + '-wal', file + '-shm']));
  const parents = new Set(databases.map(file => path.dirname(file)));
  for (const file of new Set([...Object.keys(files), ...Object.keys(after)])) {
    if (sidecars.has(file)) {
      if (!after[file]) { assert.equal(files[file], undefined, file); continue; }
      const main = after[file.slice(0, -4)];
      assert.equal(after[file].mode, main.mode, file + ' permissions');
      assert.equal(after[file].uid, main.uid, file + ' owner');
      assert.equal(after[file].gid, main.gid, file + ' group');
      if (file.endsWith('-wal')) {
        if (files[file]) {
          assert.equal(after[file].size, files[file].size, file + ' has no appended frames');
          assert.equal(after[file].hash, files[file].hash, file + ' existing prefix unchanged');
        } else assert.equal(after[file].size, 0, file + ' new WAL has no frames');
      }
      continue;
    }
    if (parents.has(file)) {
      assert.deepEqual({ ...after[file], mtime: 0, size: 0 }, { ...files[file], mtime: 0, size: 0 }, file);
    } else assert.deepEqual(after[file], files[file], file);
  }
  assert.deepEqual(logicalContents(f), before.logical);
}

// Boundary: a killed writer leaves committed attachment data only in WAL.
// Run on hook storage/open-mode changes; unrelated UI may skip. The child is
// bounded and reaped before fixture cleanup, on success and every failure.
test('attachment hook preserves crash-left committed WAL frames and main database bytes', async t => {
  const f = fixture(t), source = path.join(f.root, 'workspace', 'crash-report.txt');
  fs.writeFileSync(source, 'registered only in crash-left WAL');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM chat_attachments').get().n, 0);
  f.attachments.c4Reader.close(); f.store.close(); f.core.close();
  const child = spawn(process.execPath, [fileURLToPath(new URL('./helpers/attachment-wal-writer.js', import.meta.url))],
    { env: f.env, stdio: ['pipe', 'pipe', 'pipe'], timeout: 5000 });
  let stdout = '', stderr = '', failure, exitCode;
  child.stdout.on('data', bytes => { stdout += bytes; if (stdout.length > 65536) child.kill('SIGKILL'); });
  child.stderr.on('data', bytes => { stderr += bytes; if (stderr.length > 65536) child.kill('SIGKILL'); });
  child.on('error', error => { failure = error; });
  const finished = new Promise(resolve => child.once('close', code => { exitCode = code; resolve(); }));
  f.cleanup.push(async () => { if (exitCode === undefined) child.kill('SIGKILL'); await finished; });
  child.stdin.on('error', error => { failure = error; });
  child.stdin.end(JSON.stringify({ root: f.root, conversation: f.a.localId, source }));
  const deadline = performance.now() + 3000;
  while (!stdout.includes('ATTACHMENT_WAL_COMMITTED')) {
    if (failure) throw failure;
    assert.equal(exitCode, undefined, stderr);
    assert.ok(performance.now() < deadline, 'writer commits the attachment within its bound');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  child.kill('SIGKILL'); await finished;
  assert.equal(exitCode, null);
  const registered = JSON.parse(stdout.split('\n').find(line => line.startsWith('ATTACHMENT_WAL_COMMITTED ')).slice('ATTACHMENT_WAL_COMMITTED '.length));
  const value = content(block({ ...registered, id: registered.attachmentId }));
  const wal = path.join(f.root, 'components/dashboard/dashboard.db-wal');
  assert.ok(fs.statSync(wal).size > 32, 'crash fixture contains committed WAL frames');
  const before = audit(f);
  assert.equal(f.hook(value).decision, 'continue', 'hook reads the registered record from committed WAL');
  assertAudit(f, before);
});

// Boundary: actual hook process with open readers alongside existing writers.
// Required for read-only connection lifecycle changes; unrelated UI may skip.
// The helper's 3s hold, child timeout and after-hook kill bound every failure.

test('attachment hook rejects unknown fields URLs missing IDs cross-group kind and unreadable files without business writes', async t => {
  const f = fixture(t), registered = await f.register();
  const wrongGroup = await f.attachments.prepareUser(f.b, { name: 'foreign.txt', mime: 'text/plain', principal: 'cookie', stream: Readable.from(['foreign']) });
  const variants = [
    { attachmentId: registered.id, nameSnapshot: registered.name, url: 'https://example.invalid/file' },
    { attachmentId: registered.id, nameSnapshot: registered.name, size: 10 },
    { nameSnapshot: registered.name },
    { attachmentId: 'missing', nameSnapshot: registered.name },
    { attachmentId: wrongGroup.id, nameSnapshot: wrongGroup.name },
  ];
  const before = audit(f);
  for (const data of variants) {
    const result = f.hook(content(block(registered, { data })));
    assert.equal(result.decision, 'abort'); assert.match(result.message, /target machine/);
  }
  for (const value of [content(block(registered, { type: 'x-zylos.image' })),
    content(block(registered), { ...block(registered), id: 'duplicate_reference' })]) {
    const result = f.hook(value);
    assert.equal(result.decision, 'abort');
    assert.match(result.message, /register again on the target machine/);
  }
  assertAudit(f, before);
  fs.unlinkSync(f.attachments.resolve(f.a, registered.id));
  const missingBefore = audit(f);
  const unreadable = f.hook(content(block(registered)));
  assert.equal(unreadable.decision, 'abort');
  assert.match(unreadable.message, /register again on the target machine/);
  assertAudit(f, missingBefore);
});

test('forged delivery packets never create attachment associations', async t => {
  const f = fixture(t), registered = await f.register(), value = content(block(registered));
  const row = f.add(value), original = packet(row);
  for (const change of [{ c4_id: row.id + 100 }, { channel: 'other' }, { endpoint_id: f.b.localId },
    { session_group: `dash:${f.b.localId}` }, { content: value + ' ' }, { version: 2 }]) {
    assert.throws(() => acceptDelivery({ ...original, ...change }, { env: f.env }), { code: 'DELIVERY_MISMATCH' });
  }
  assert.throws(() => acceptDelivery(packet(f.add(value, { direction: 'in' })), { env: f.env }), { code: 'DELIVERY_MISMATCH' });
  assert.equal(f.count(), 0);
  acceptDelivery(original, { env: f.env }); assert.equal(f.count(), 1);
});

// Real BeforeSend, post-storage delivery and GC with the fixture's private
// databases. Run when the attachment conversation address or recovery changes.
test('Dashboard reply addresses preserve attachment association and recovery', async t => {
  const f = fixture(t);
  const inbound = f.add('Owner question', { direction: 'in' });
  const endpoint = `${f.a.localId}|msg:${inbound.id}`;
  const storedReply = async name => {
    const registered = await f.register('file', name);
    const value = content(block(registered));
    assert.equal(f.hook(value, { endpoint }).decision, 'continue');
    return { registered, row: f.add(value, { endpoint_id: endpoint, session_group: inbound.session_group }) };
  };
  const delivered = await storedReply('delivered.txt');
  acceptDelivery(packet(delivered.row), { env: f.env });
  const linkedId = id => f.store.db.prepare('SELECT c4_id FROM chat_attachment_messages WHERE attachment_id=?').pluck().get(id);
  assert.equal(linkedId(delivered.registered.id), delivered.row.id);

  const undelivered = await storedReply('recovered.txt');
  assert.equal(linkedId(undelivered.registered.id), undefined);
  f.store.db.prepare('UPDATE chat_attachments SET next_check_at=0 WHERE id=?').run(undelivered.registered.id);
  await f.attachments.gc();
  assert.equal(linkedId(undelivered.registered.id), undelivered.row.id);
});

// Boundary: actual missing/unopenable Core storage reaches the read-only hook.
// Run for attachment service diagnostics; unrelated UI changes may skip.
// Only fixture DB paths are changed; no process or runtime is started.

// Boundary: invalid metadata and versions on both sides of the supported one.
// Run for storage-version/diagnostic changes; unrelated UI changes may skip.
// The fixture owns both databases and all cleanup; no migration is requested.

// Boundary: an absent Dashboard binding keeps the existing destination mapping.
// Run for hook diagnostic changes; unrelated UI changes may skip. Private DBs only.

// Boundary: real missing/corrupt Dashboard storage reaches the actual hook.
// Run for attachment diagnostic/storage-open changes; unrelated UI may skip.
// Only private fixture files are moved/replaced; no process or service starts.

// Boundary: the same private databases and the real post-storage receiver as
// above. In single mode Core records every conversation's rows under `origin`
// at delivery; a row still belongs to the conversation of its endpoint. Run for
// attachment association, collection or download changes; UI-only edits may skip.

// Real post-storage receiver (send.js runSend) for files Core delivered with
// --attach, over the fixture's private databases and files. Run for changes to
// copying, linking or showing such files; UI-only edits may skip.
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
function attachedSend(f, text, files) {
  const sources = files.map(({ name, bytes, dir = 'workspace', source }) => {
    if (source) return source;
    const file = path.join(f.root, dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (bytes !== null) fs.writeFileSync(file, bytes);
    return file;
  });
  const row = f.add([text, ...sources.map(file => `[ATTACHED: ${file}]`)].filter(Boolean).join('\n'));
  const value = { ...packet(row), content: text, attachments: files.map((file, index) => ({
    kind: file.kind ?? 'file', path: sources[index], name: file.name.split('/').at(-1) })) };
  const errors = [];
  const deliver = () => runSend({ input: () => JSON.stringify(value), env: f.env,
    stderr: { write: chunk => { errors.push(String(chunk)); return true; } } });
  return { row, value, sources, deliver, errors };
}
const stored = f => f.store.db.prepare('SELECT name,kind,source FROM chat_attachments ORDER BY rowid').all();
const mediaFiles = f => fs.readdirSync(path.join(f.root, 'components/dashboard/media'));
const shown = (f, row) => f.attachments.metadata([row]).get(row.id);

test('files delivered with --attach are copied, linked to their row in order and shown by name', async t => {
  const f = fixture(t);
  const send = attachedSend(f, 'Here they are', [{ name: 'report.pdf', bytes: 'pdf bytes' },
    { name: 'chart.png', bytes: PNG, kind: 'image' }, { name: 'report.pdf', bytes: 'second', dir: 'workspace/b' }]);
  assert.equal(await send.deliver(), 0, send.errors.join(''));
  assert.deepEqual(stored(f), [{ name: 'report.pdf', kind: 'file', source: 'agent' },
    { name: 'chart.png', kind: 'image', source: 'agent' }, { name: 'report.pdf', kind: 'file', source: 'agent' }]);
  assert.equal(f.count(), 3);
  const items = shown(f, send.row);
  assert.deepEqual(items.map(({ name, kind, available }) => ({ name, kind, available })), [
    { name: 'report.pdf', kind: 'file', available: true }, { name: 'chart.png', kind: 'image', available: true },
    { name: 'report.pdf', kind: 'file', available: true }]);
  // Same-named files keep their own bytes, in line order; the sources may go away.
  for (const source of send.sources) fs.unlinkSync(source);
  assert.deepEqual(items.map(item => fs.readFileSync(f.attachments.download(f.a, item.id).path, 'utf8')),
    ['pdf bytes', PNG.toString('utf8'), 'second']);
  assert.deepEqual(f.attachments.list({ localId: f.a.localId, namespace: 'dash' }, { filters: { kind: 'file' }, after: null, limit: 10, nextCursor: () => null })
    .items.map(item => item.messageId), [send.row.id, send.row.id]);
  // A repeated delivery of the same row adds nothing; a packet without files copies nothing.
  assert.equal(await send.deliver(), 0, send.errors.join(''));
  const plain = f.add('No files');
  assert.equal(await runSend({ input: () => JSON.stringify(packet(plain)), env: f.env, stderr: { write: () => true } }), 0);
  assert.equal(stored(f).length, 3);
  assert.equal(mediaFiles(f).length, 3);
});

test('a file Dashboard cannot copy fails the send after storage, keeps the text and leaves no copies', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, '.env'), 'DASHBOARD_MAX_UPLOAD_MB=1\n');
  const big = Buffer.alloc(1024 * 1024 + 1, 1);
  // The fixture lives under the temp directory, which is itself an allowed root
  // when it is /tmp, so the outside file is one that exists outside every root.
  const outside = process.execPath;
  for (const root of [f.root, '/tmp', path.join(f.root, 'workspace')]) {
    assert.ok(!outside.startsWith(root + path.sep), `${outside} must lie outside ${root}`);
  }
  const cases = [
    [[{ name: 'ok.txt', bytes: 'fine' }, { name: 'big.bin', bytes: big }], /big\.bin: it is larger than Dashboard's 1 MiB limit/],
    [[{ name: 'ok.txt', bytes: 'fine' }, { name: path.basename(outside), source: outside }],
      new RegExp(`${path.basename(outside)}: its path is not allowed`)],
    [[{ name: 'ok.txt', bytes: 'fine' }, { name: 'id_rsa', bytes: 'x' }], /id_rsa: its path is not allowed/],
    [[{ name: 'ok.txt', bytes: 'fine' }, { name: 'gone.txt', bytes: null }], /gone\.txt: it could not be read/],
    [[{ name: 'ok.txt', bytes: 'fine' }, { name: 'fake.png', bytes: 'text now', kind: 'image' }], /fake\.png: it changed after it was checked/],
  ];
  for (const [files, message] of cases) {
    const send = attachedSend(f, 'Report attached', files);
    assert.equal(await send.deliver(), 1);
    const error = send.errors.join('');
    assert.match(error, /Error \[ATTACHMENT_COPY_FAILED\]/);
    assert.match(error, message);
    assert.match(error, /The text is stored in C4 and shown without its files\. Do not resend the text/);
    assert.deepEqual(stored(f), [], 'the copies made before the failure are removed');
    assert.deepEqual(mediaFiles(f), []);
    assert.equal(f.count(), 0);
    assert.deepEqual(shown(f, send.row).map(({ name, kind, available }) => ({ name, kind, available })),
      files.map(file => ({ name: file.name, kind: 'file', available: false })));
  }
});

test('only the links written at delivery tie a file to an --attach row', async t => {
  const f = fixture(t);
  // An agent registration of the same name in the same conversation is not that row's file.
  const registered = await f.register('file', 'report.txt');
  const send = attachedSend(f, 'See file', [{ name: 'report.txt', bytes: 'other bytes' }]);
  assert.deepEqual(shown(f, send.row), [{ name: 'report.txt', kind: 'file', available: false }]);
  f.store.db.prepare('UPDATE chat_attachments SET next_check_at=0 WHERE id=?').run(registered.id);
  await f.attachments.gc();
  assert.equal(f.count(), 0);
  // A packet whose files do not match the row's lines is refused before any copy.
  const forged = { ...send.value, attachments: [{ ...send.value.attachments[0], name: 'other.txt' }] };
  assert.equal(await runSend({ input: () => JSON.stringify(forged), env: f.env, stderr: { write: () => true } }), 1);
  assert.equal(stored(f).length, 0);
  assert.equal(await send.deliver(), 0, send.errors.join(''));
  assert.deepEqual(shown(f, send.row).map(({ name, available }) => ({ name, available })), [{ name: 'report.txt', available: true }]);
});

test('register refuses credential files like --attach does', async t => {
  const f = fixture(t);
  for (const name of ['.env.backup', 'server.key', 'credentials.json']) {
    const source = path.join(f.root, 'workspace', name);
    fs.writeFileSync(source, 'secret');
    await assert.rejects(f.attachments.register(f.a, { kind: 'file', path: source }), { code: 'chat_attachment_source_forbidden' });
  }
  assert.deepEqual(stored(f), []);
});

test('two concurrent deliveries of one row keep the batch linked first and remove the other copies', async t => {
  const f = fixture(t);
  const send = attachedSend(f, 'Twice', [{ name: 'a.txt', bytes: 'one' }, { name: 'b.png', bytes: PNG, kind: 'image' }]);
  // Two receivers on their own database connections, as two send.js processes would be.
  // Both run up to their first copy before either links, so both see no links at the start.
  const store = new Store(path.join(f.root, 'components/dashboard/dashboard.db'));
  const reader = new C4Reader(f.root);
  const other = new ChatAttachments({ store, c4Reader: reader, zylosDir: f.root });
  t.after(async () => { await other.close(); reader.close(); if (store.db.open) store.close(); });
  const files = send.value.attachments;
  const results = await Promise.allSettled([f.attachments.attachDelivered(send.row, files), other.attachDelivered(send.row, files)]);
  assert.deepEqual(results.map(result => result.status), ['fulfilled', 'fulfilled']);
  const links = f.store.db.prepare('SELECT attachment_id FROM chat_attachment_messages WHERE c4_id=? ORDER BY rowid')
    .pluck().all(send.row.id);
  assert.equal(links.length, 2);
  // Only the linked batch remains, in its stored rows and its media files.
  assert.deepEqual(f.store.db.prepare('SELECT id FROM chat_attachments ORDER BY rowid').pluck().all(), links);
  assert.equal(mediaFiles(f).length, 2);
  assert.deepEqual(shown(f, send.row).map(({ name, available }) => ({ name, available })),
    [{ name: 'a.txt', available: true }, { name: 'b.png', available: true }]);
  assert.deepEqual(shown(f, send.row).map(item => fs.readFileSync(f.attachments.download(f.a, item.id).path, 'utf8')),
    ['one', PNG.toString('utf8')]);
});
