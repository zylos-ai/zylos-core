import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { previewComponentProfile } from '../../../../cli/lib/sandbox/profile.js';
import { approveComponentHook, describeComponentHook } from '../../../../cli/lib/component-hook-approvals.js';
import { readChannelCapabilities, readComponentHook } from '../../../../cli/lib/component-hook-declarations.js';
import { fixture } from './c4-v2-test-helpers.js';
import { MAX_ATTACHMENTS, parseSendArgs } from '../c4-send-args.js';
import { sendWithAttachments } from '../c4-send-attach.js';
import { CONTENT_PREFIX, splitAttachedLines, validateDeliveryPacket } from '../c4-content-schema.js';
import { fileURLToPath } from 'node:url';

// Unit and in-process boundary: real sendWithAttachments, real files and a
// file-backed C4 store under a private temporary root. The component sender
// and BeforeSend hook runner are injected fakes; no sandbox, network or
// service starts.

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const RUN_ID = '0e0e0e0e-0000-4000-8000-000000000000';

function setup(t, { sandbox = false, native = false, frontmatter, channel = 'demo', failAt, hook } = {}) {
  const { db, store } = fixture(t, {}, true);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'send-attach-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const skillsDir = path.join(root, '.claude/skills');
  const component = path.join(skillsDir, channel);
  fs.mkdirSync(path.join(component, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(component, 'scripts/send.js'), '');
  const declared = { name: channel, ...(native ? { c4: { delivery: 'stdin' }, c4_capabilities: { attachments: true } } : {}) };
  if (hook) {
    fs.writeFileSync(path.join(component, 'check.js'), '');
    declared.c4 = { ...declared.c4, before_send: { hook_id: 'check', entry: 'check.js', timeout_ms: 1000 } };
  }
  fs.writeFileSync(path.join(component, 'SKILL.md'), frontmatter ?? `---\n${JSON.stringify(declared)}\n---\n`);
  if (hook) {
    const declaration = readComponentHook(channel, 'before_send', skillsDir);
    approveComponentHook(root, declaration, describeComponentHook(declaration).digest);
  }
  const workspace = path.join(root, 'workspace');
  const tmpRoot = path.join(root, 'tmp');
  const data = path.join(root, 'components', channel);
  for (const dir of [workspace, tmpRoot, data, path.join(root, 'memory')]) fs.mkdirSync(dir, { recursive: true });
  if (sandbox) {
    const profiles = path.join(root, 'sandbox/profiles/components');
    fs.mkdirSync(profiles, { recursive: true, mode: 0o700 });
    const { profile } = previewComponentProfile(root, channel, component);
    fs.writeFileSync(path.join(profiles, `${channel}.json`), JSON.stringify({ ...profile, enabled: true }), { mode: 0o600 });
  }
  const spawns = [];
  const spawnSender = (_file, args) => {
    const child = new EventEmitter();
    const call = { args, stdin: '' };
    child.stdin = new Writable({ write(chunk, _encoding, done) { call.stdin += chunk; done(); } });
    spawns.push(call);
    setImmediate(() => child.emit('close', spawns.length === failAt ? 1 : 0, null));
    return child;
  };
  const hooked = [];
  const runHook = async options => {
    const content = JSON.parse(options.input).request.content;
    hooked.push(content);
    const output = hook ? hook(content) : { version: 1, decision: 'continue' };
    return { exitCode: 0, signal: null, error: null, timedOut: false, outputTooLarge: false, stdout: JSON.stringify(output) };
  };
  const api = { ...store, getDb: () => db };
  const send = (body, files, options = {}) => sendWithAttachments({ channel, endpoint: 'peer' }, body, files,
    { api, skillsDir, spawnSender, runHook, mediaTmpRoot: tmpRoot, env: { ZYLOS_DIR: root }, ...options });
  const rows = () => db.prepare('SELECT id, channel, endpoint_id, session_group, content, status FROM conversations ORDER BY id').all();
  const records = () => rows().map(row => row.content);
  // What send.js receives: the argv message, or the stdin packet.
  const argvMessage = call => (sandbox ? JSON.parse(call.args[1]).args.slice(1) : call.args.slice(1)).at(-1);
  const outbound = path.join(data, '.c4-outbound');
  return { root, skillsDir, workspace, tmpRoot, data, outbound, db, send, spawns, hooked, rows, records, argvMessage };
}

const write = (file, content = 'payload') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); return file; };
const stagedCopies = dir => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);

test('--attach is repeatable, capped, needs a value and keeps text on stdin', () => {
  assert.deepEqual(parseSendArgs(['tg', 'room', '--attach', '/w/a.pdf', '--attach', '/w/b.png']),
    { kind: 'external', channel: 'tg', endpoint: 'room', stdin: true, attachments: ['/w/a.pdf', '/w/b.png'] });
  assert.deepEqual(parseSendArgs(['--absorbed-reply', RUN_ID, '7', '--attach', '/w/a.pdf']),
    { kind: 'absorbed', runId: RUN_ID, id: '7', stdin: true, attachments: ['/w/a.pdf'] });
  // Files alone from a terminal: nothing is read from it.
  assert.deepEqual(parseSendArgs(['tg', 'room', '--attach', '/w/a.pdf'], { isTTY: true }),
    { kind: 'external', channel: 'tg', endpoint: 'room', stdin: false, message: '', attachments: ['/w/a.pdf'] });
  const many = Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, i) => ['--attach', `/w/${i}`]).flat();
  assert.equal(MAX_ATTACHMENTS, 10);
  assert.equal(parseSendArgs(['tg', 'room', ...many.slice(2)]).attachments.length, 10);
  for (const args of [['tg', 'room', ...many], ['tg', 'room', '--attach'], ['tg', 'room', '--attach', '--stdin'],
    ['tg', 'room', '--attach', ''], ['void', 'note', '--attach', '/w/a.pdf'], ['tg', 'room', 'argv text', '--attach', '/w/a.pdf']]) {
    assert.throws(() => parseSendArgs(args, { isTTY: true }), { code: 'INVALID_ARGS' }, JSON.stringify(args));
  }
});

test('c4_capabilities is read from the top-level frontmatter and checked only for keys it knows', t => {
  const f = setup(t);
  const declare = text => fs.writeFileSync(path.join(f.skillsDir, 'demo', 'SKILL.md'), `---\n${text}\n---\n`);
  const read = () => readChannelCapabilities('demo', f.skillsDir);
  declare('name: demo');
  assert.deepEqual(read(), { attachments: false, content: null });
  declare('c4:\n  delivery: stdin\nc4_capabilities:\n  attachments: true\n  later_feature: 3');
  assert.deepEqual(read(), { attachments: true, content: null });
  declare('c4_capabilities:\n  attachments: false');
  assert.deepEqual(read(), { attachments: false, content: null });
  for (const text of ['c4_capabilities: true', 'c4_capabilities: null', 'c4_capabilities: [attachments]',
    'c4:\n  delivery: stdin\nc4_capabilities:\n  attachments: "yes"', 'c4_capabilities:\n  attachments: true',
    'c4: {}\nc4_capabilities:\n  attachments: true']) {
    declare(text);
    assert.throws(read, { code: 'CHANNEL_CAPABILITY_INVALID' }, text);
  }
});

test('content capability accepts the declared delivery tiers and rejects other values', t => {
  const f = setup(t);
  const manifest = path.join(f.skillsDir, 'demo', 'SKILL.md');
  for (const content of ['envelope', 'markdown']) {
    fs.writeFileSync(manifest, `---\nc4_capabilities:\n  content: ${content}\n---\n`);
    assert.deepEqual(readChannelCapabilities('demo', f.skillsDir), { attachments: false, content });
  }
  for (const value of ['html', 'null', 'true']) {
    fs.writeFileSync(manifest, `---\nc4_capabilities:\n  content: ${value}\n---\n`);
    assert.throws(() => readChannelCapabilities('demo', f.skillsDir), { code: 'CHANNEL_CAPABILITY_INVALID' });
  }
});

test('a component that declares attachments gets one packet: plain text plus the file list', async t => {
  for (const sandbox of [false, true]) {
    const f = setup(t, { native: true, sandbox });
    // The kind comes from the file header, not the name.
    const image = write(path.join(f.workspace, 'photo.txt'), PNG);
    const document = write(path.join(f.workspace, 'fake.png'), 'not an image');
    await f.send('see attached', [image, document]);
    assert.equal(f.spawns.length, 1);
    const packet = JSON.parse(f.spawns[0].stdin);
    const [row] = f.rows();
    assert.equal(packet.content, 'see attached');
    assert.deepEqual(packet.attachments.map(({ kind, name }) => ({ kind, name })),
      [{ kind: 'image', name: 'photo.txt' }, { kind: 'file', name: 'fake.png' }]);
    // The record keeps the host path of every file; the recipient's text never carries it.
    assert.equal(row.content, `see attached\n[ATTACHED: ${image}]\n[ATTACHED: ${document}]`);
    assert.equal(validateDeliveryPacket(packet, row), true);
    if (sandbox) {
      assert.equal(f.spawns[0].stdin.includes(f.root), false, 'no host path reaches a sandboxed sender');
      for (const [i, attachment] of packet.attachments.entries()) {
        const match = /^\/zylos\/data\/\.c4-outbound\/([0-9a-f]{32})\/(.+)$/.exec(attachment.path);
        assert.ok(match, attachment.path);
        assert.deepEqual(fs.readFileSync(path.join(f.outbound, match[1], match[2])), fs.readFileSync([image, document][i]));
      }
    } else {
      assert.deepEqual(packet.attachments.map(attachment => attachment.path), [image, document]);
    }
  }
});

test('files alone send an empty text and record only the attachment lines', async t => {
  const f = setup(t, { native: true });
  const file = write(path.join(f.tmpRoot, 'a.pdf'));
  await f.send('', [file]);
  const packet = JSON.parse(f.spawns[0].stdin);
  assert.equal(packet.content, '');
  assert.deepEqual(f.records(), [`[ATTACHED: ${file}]`]);
  assert.equal(validateDeliveryPacket(packet, f.rows()[0]), true);
});

test('a component without the declaration gets the text first, then one attachment line per file', async t => {
  for (const sandbox of [false, true]) {
    const f = setup(t, { sandbox });
    const image = write(path.join(f.workspace, 'a.png'), PNG);
    const document = write(path.join(f.workspace, 'b.pdf'));
    await f.send('two files', [image, document]);
    assert.deepEqual(f.records(), ['two files', `[MEDIA:image]${image}`, `[MEDIA:file]${document}`]);
    const sent = f.spawns.map(f.argvMessage);
    assert.equal(sent[0], 'two files');
    if (sandbox) {
      assert.match(sent[1], /^\[MEDIA:image\]\/zylos\/data\/\.c4-outbound\/[0-9a-f]{32}\/a\.png$/);
      assert.match(sent[2], /^\[MEDIA:file\]\/zylos\/data\/\.c4-outbound\/[0-9a-f]{32}\/b\.pdf$/);
    } else assert.deepEqual(sent.slice(1), [`[MEDIA:image]${image}`, `[MEDIA:file]${document}`]);
  }
});

test('one refused file stops everything before anything is recorded, staged or sent', async t => {
  for (const native of [false, true]) {
    const f = setup(t, { native, sandbox: true });
    const good = write(path.join(f.workspace, 'a.pdf'));
    for (const bad of [write(path.join(f.workspace, '.env')), path.join(f.workspace, 'missing.pdf'), 'relative.pdf']) {
      await assert.rejects(f.send('text', [good, bad]), error => /^MEDIA_SOURCE_/.test(error.code), bad);
    }
    assert.deepEqual(f.records(), []);
    assert.equal(f.spawns.length, 0);
    assert.deepEqual(stagedCopies(f.outbound), []);
  }
});

test('a staging failure on any file removes the copies already made, in both delivery modes', async t => {
  for (const native of [false, true]) {
    const f = setup(t, { native, sandbox: true });
    const files = ['a.pdf', 'b.pdf'].map(name => write(path.join(f.workspace, name)));
    const open = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (file, flags, ...rest) => {
      if (flags & fs.constants.O_EXCL && String(file).endsWith('/b.pdf')) throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
      return open(file, flags, ...rest);
    });
    await assert.rejects(f.send('text', files), { code: 'MEDIA_STAGE_FAILED' });
    t.mock.restoreAll();
    assert.deepEqual(stagedCopies(f.outbound), [], native ? 'native' : 'split');
    assert.deepEqual(f.records(), []);
    assert.equal(f.spawns.length, 0);
  }
});

test('text that opens [MEDIA:] cannot be mixed with --attach, before or after a hook', async t => {
  const f = setup(t, { native: true });
  const file = write(path.join(f.workspace, 'a.pdf'));
  // A component without the declaration would otherwise send that line as one more file.
  const split = setup(t);
  const splitFile = write(path.join(split.workspace, 'a.pdf'));
  for (const [target, attached] of [[f, file], [split, splitFile]]) {
    await assert.rejects(target.send(`[MEDIA:file]${attached}`, [attached]), { code: 'MEDIA_FORMAT_INVALID' });
    await assert.rejects(target.send(` [MEDIA:file`, [attached]), { code: 'MEDIA_FORMAT_INVALID' });
  }
  assert.deepEqual(split.records(), []);
  assert.equal(split.spawns.length, 0);
  const hooked = setup(t, { native: true, hook: () => ({ version: 1, decision: 'rewrite', content: `[MEDIA:file]${file}` }) });
  await assert.rejects(hooked.send('text', [write(path.join(hooked.workspace, 'a.pdf'))]), { code: 'MEDIA_FORMAT_INVALID' });
  assert.deepEqual([...f.records(), ...hooked.records()], []);
  assert.equal(f.spawns.length + hooked.spawns.length, 0);
  // Text that only mentions the tag later is ordinary text.
  await f.send('the old way was [MEDIA:file]', [file]);
  assert.equal(f.spawns.length, 1);
});

test('split sending runs every part through the hook before the first part is sent', async t => {
  const f = setup(t, { sandbox: true, hook: content => (content.endsWith('b.pdf')
    ? { version: 1, decision: 'abort', message: 'no pdf' } : { version: 1, decision: 'continue' }) });
  const image = write(path.join(f.workspace, 'a.png'), PNG);
  const document = write(path.join(f.workspace, 'b.pdf'));
  await assert.rejects(f.send('text', [image, document]), { code: 'HOOK_ABORTED' });
  assert.deepEqual(f.hooked, ['text', `[MEDIA:image]${image}`, `[MEDIA:file]${document}`]);
  assert.deepEqual(f.records(), []);
  assert.equal(f.spawns.length, 0);
  assert.deepEqual(stagedCopies(f.outbound), []);
});

test('in split sending a hook may rewrite only the text, and never into an attachment line', async t => {
  // The text may change and is sent as rewritten.
  const reworded = setup(t, { hook: content => (content === 'text'
    ? { version: 1, decision: 'rewrite', content: 'reworded' } : { version: 1, decision: 'continue' }) });
  const kept = write(path.join(reworded.workspace, 'a.pdf'));
  await reworded.send('text', [kept]);
  assert.deepEqual(reworded.records(), ['reworded', `[MEDIA:file]${kept}`]);
  // Text turned into an attachment line would send a file nobody passed with --attach.
  let secret;
  const smuggled = setup(t, { hook: content => (content === 'text'
    ? { version: 1, decision: 'rewrite', content: `[MEDIA:file]${secret}` } : { version: 1, decision: 'continue' }) });
  secret = write(path.join(smuggled.workspace, 'other.pdf'));
  await assert.rejects(smuggled.send('text', [write(path.join(smuggled.workspace, 'a.pdf'))]), { code: 'MEDIA_FORMAT_INVALID' });
  assert.deepEqual(smuggled.records(), []);
  assert.equal(smuggled.spawns.length, 0);
  // A file part rewritten to text, or to another file, would not deliver the file the caller named.
  for (const rewrite of [() => 'just text', other => `[MEDIA:file]${other}`]) {
    let other;
    const f = setup(t, { sandbox: true, hook: content => (content.startsWith('[MEDIA:')
      ? { version: 1, decision: 'rewrite', content: rewrite(other) } : { version: 1, decision: 'continue' }) });
    other = write(path.join(f.workspace, 'other.pdf'));
    await assert.rejects(f.send('text', [write(path.join(f.workspace, 'a.pdf'))]), error => {
      assert.equal(error.code, 'HOOK_INVALID_OUTPUT');
      assert.match(error.message, /rewrote the part that sends a\.pdf/);
      return true;
    });
    assert.deepEqual(f.records(), []);
    assert.equal(f.spawns.length, 0);
    assert.deepEqual(stagedCopies(f.outbound), []);
  }
});

test('the audit keeps the path the caller passed; the component gets the checked file', async t => {
  for (const native of [false, true]) {
    for (const sandbox of [false, true]) {
      const f = setup(t, { native, sandbox });
      const real = write(path.join(f.workspace, 'real.pdf'), 'real');
      const alias = path.join(f.workspace, 'alias.pdf');
      fs.symlinkSync(real, alias);
      await f.send('', [alias]);
      const label = JSON.stringify({ native, sandbox });
      if (native) {
        const packet = JSON.parse(f.spawns[0].stdin);
        assert.deepEqual(f.records(), [`[ATTACHED: ${alias}]`], label);
        assert.equal(packet.attachments[0].name, 'alias.pdf', label);
        if (sandbox) assert.match(packet.attachments[0].path, /^\/zylos\/data\/\.c4-outbound\/[0-9a-f]{32}\/alias\.pdf$/, label);
        else assert.equal(packet.attachments[0].path, real, label);
        assert.equal(validateDeliveryPacket(packet, f.rows()[0]), true, label);
      } else {
        assert.deepEqual(f.records(), [`[MEDIA:file]${alias}`], label);
        // The sender gets the file that was checked: its staged copy, or its resolved path.
        const delivered = f.argvMessage(f.spawns[0]);
        if (sandbox) assert.match(delivered, /^\[MEDIA:file\]\/zylos\/data\/\.c4-outbound\/[0-9a-f]{32}\/alias\.pdf$/, label);
        else assert.equal(delivered, `[MEDIA:file]${real}`, label);
      }
    }
  }
});

test('split sending refuses a file whose recorded or delivered line would not be one valid [MEDIA:] line', async t => {
  for (const sandbox of [false, true]) {
    const label = JSON.stringify({ sandbox });
    // A link whose resolved file name holds a line break or ends in a space: an
    // unsandboxed component would receive that path. A sandboxed one gets a copy
    // named after the link, so the send goes through.
    for (const target of ['real\n.pdf', 'real.pdf ']) {
      const f = setup(t, { sandbox });
      const real = write(path.join(f.workspace, target), 'real');
      const alias = path.join(f.workspace, 'alias.pdf');
      fs.symlinkSync(real, alias);
      if (sandbox) {
        await f.send('text', [alias]);
        assert.equal(f.spawns.length, 2, label);
        continue;
      }
      await assert.rejects(f.send('text', [alias]), { code: 'MEDIA_FORMAT_INVALID' }, `${label} ${JSON.stringify(target)}`);
      assert.deepEqual(f.rows(), [], label);
      assert.equal(f.spawns.length, 0, label);
    }
    // A path the caller passed that ends in a space cannot be recorded as one line.
    const g = setup(t, { sandbox });
    const spaced = write(path.join(g.workspace, 'b.pdf '), 'b');
    await assert.rejects(g.send('text', [write(path.join(g.workspace, 'a.pdf'), 'a'), spaced]), { code: 'MEDIA_FORMAT_INVALID' }, label);
    assert.deepEqual(g.rows(), [], label);
    assert.equal(g.spawns.length, 0, label);
    assert.deepEqual(stagedCopies(g.outbound), [], label);
    // The same through a link named with a trailing space to a plain file: the
    // delivered path would be fine without a sandbox, but the record would not.
    const h = setup(t, { sandbox });
    const plain = write(path.join(h.workspace, 'plain.pdf'), 'plain');
    const link = path.join(h.workspace, 'link.pdf ');
    fs.symlinkSync(plain, link);
    await assert.rejects(h.send('', [link]), { code: 'MEDIA_FORMAT_INVALID' }, label);
    assert.deepEqual(h.rows(), [], label);
    assert.equal(h.spawns.length, 0, label);
    assert.deepEqual(stagedCopies(h.outbound), [], label);
  }
});

test('copies made for a send that never starts, or whose sender fails, are removed at once', async t => {
  for (const native of [false, true]) {
    // An upgrade that starts after staging blocks the send before anything is recorded.
    const f = setup(t, { native, sandbox: true });
    const files = ['a.pdf', 'b.pdf'].map(name => write(path.join(f.workspace, name)));
    const open = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (file, flags, ...rest) => {
      const handle = await open(file, flags, ...rest);
      if (flags & fs.constants.O_EXCL && String(file).endsWith('/b.pdf')) {
        write(path.join(f.root, 'sandbox/upgrades/demo.json'), '{}');
      }
      return handle;
    });
    await assert.rejects(f.send('text', files), error => /UPGRADE/.test(error.code), native ? 'native' : 'split');
    t.mock.restoreAll();
    assert.deepEqual(stagedCopies(f.outbound), [], native ? 'native' : 'split');
    assert.deepEqual(f.records(), []);
    assert.equal(f.spawns.length, 0);
  }
  // A native sender that fails has exited; its copies are not kept for an hour.
  const failed = setup(t, { native: true, sandbox: true, failAt: 1 });
  await assert.rejects(failed.send('text', [write(path.join(failed.workspace, 'a.pdf'))]), { code: 'SEND_FAILED' });
  assert.equal(failed.spawns.length, 1);
  assert.deepEqual(stagedCopies(failed.outbound), []);
  // A native sender that succeeds keeps its copies until they expire.
  const sent = setup(t, { native: true, sandbox: true });
  await sent.send('text', [write(path.join(sent.workspace, 'a.pdf'))]);
  assert.equal(stagedCopies(sent.outbound).length, 1);
});

test('split sending stops at the first failed part and says what was and was not sent', async t => {
  const f = setup(t, { sandbox: true, failAt: 3 });
  const files = ['a.png', 'b.pdf', 'c.pdf'].map(name => write(path.join(f.workspace, name), name === 'a.png' ? PNG : name));
  await assert.rejects(f.send('text', files), error => {
    assert.equal(error.code, 'SEND_FAILED');
    assert.match(error.message, /Stopped at part 3 of 4/);
    assert.match(error.message, /Sent: the text, a\.png\. Failed: b\.pdf\. Not sent: c\.pdf\. Do not resend/);
    return true;
  });
  assert.equal(f.spawns.length, 3);
  assert.deepEqual(f.rows().map(row => row.status), ['delivered', 'delivered', 'failed']);
  // The sent file (a.png) keeps its copy until it expires; the failed and unsent
  // parts' copies are gone at once. The text part never had a copy.
  const kept = stagedCopies(f.outbound);
  assert.equal(kept.length, 1);
  assert.deepEqual(fs.readdirSync(path.join(f.outbound, kept[0])), ['a.png']);
});

test('Dashboard declares attachments and takes --attach like any declaring channel', async t => {
  const shipped = readChannelCapabilities('dashboard', fileURLToPath(new URL('../../../', import.meta.url)));
  assert.equal(shipped.attachments, true);
  const f = setup(t, { channel: 'dashboard', native: true });
  const file = write(path.join(f.workspace, 'a.pdf'));
  await f.send('text', [file]);
  assert.equal(f.spawns.length, 1);
  const packet = JSON.parse(f.spawns[0].stdin);
  assert.deepEqual(packet.attachments, [{ kind: 'file', path: file, name: 'a.pdf' }]);
  assert.deepEqual(f.records(), [`text\n[ATTACHED: ${file}]`]);
  // A malformed declaration is still refused before anything is recorded.
  const g = setup(t, { frontmatter: '---\nc4_capabilities:\n  attachments: true\n---\n' });
  await assert.rejects(g.send('text', [write(path.join(g.workspace, 'a.pdf'))]), { code: 'CHANNEL_CAPABILITY_INVALID' });
  assert.equal(g.spawns.length, 0);
  assert.deepEqual(g.records(), []);
});

test('a structured [C4-JSON] message cannot take --attach, before or after a hook, on any channel', async t => {
  const envelope = `${CONTENT_PREFIX}{"version":1,"kind":"message","messageId":"m","fallbackText":"x","blocks":[]}`;
  for (const options of [{ channel: 'dashboard', native: true }, { native: true }, {}]) {
    const f = setup(t, options);
    await assert.rejects(f.send(envelope, [write(path.join(f.workspace, 'a.pdf'))]), { code: 'INVALID_ARGS' });
    assert.deepEqual(f.records(), []);
    assert.equal(f.spawns.length, 0);
  }
  // A hook that rewrites the text into an envelope is refused on the native and the split
  // path alike, before any part is recorded, staged or sent.
  const rewrite = content => (content === 'text'
    ? { version: 1, decision: 'rewrite', content: envelope } : { version: 1, decision: 'continue' });
  for (const options of [{ native: true }, { sandbox: true }, {}]) {
    const hooked = setup(t, { ...options, hook: rewrite });
    await assert.rejects(hooked.send('text', [write(path.join(hooked.workspace, 'a.pdf'))]), { code: 'INVALID_ARGS' });
    assert.deepEqual(hooked.records(), []);
    assert.equal(hooked.spawns.length, 0);
    assert.deepEqual(stagedCopies(hooked.outbound), []);
  }
  // Text that only mentions the marker later is ordinary text.
  const plain = setup(t, { native: true });
  await plain.send(`see ${CONTENT_PREFIX.trim()}`, [write(path.join(plain.workspace, 'a.pdf'))]);
  assert.equal(plain.spawns.length, 1);
});

test('a delivery packet with attachments matches only its own stored row', () => {
  const base = { version: 1, c4_id: 5, channel: 'demo', endpoint_id: 'peer', session_group: 'demo', content: 'hi' };
  const row = { id: 5, channel: 'demo', endpoint_id: 'peer', session_group: 'demo', content: 'hi\n[ATTACHED: /w/a.pdf]' };
  const attachments = [{ kind: 'file', path: '/zylos/data/x/a.pdf', name: 'a.pdf' }];
  assert.equal(validateDeliveryPacket({ ...base, attachments }, row), true);
  assert.equal(validateDeliveryPacket(base, row), false);
  assert.equal(validateDeliveryPacket({ ...base, attachments: [...attachments, ...attachments] }, row), false);
  assert.equal(validateDeliveryPacket({ ...base, content: 'other', attachments }, row), false);
  assert.equal(validateDeliveryPacket({ ...base, content: '', attachments }, { ...row, content: '[ATTACHED: /w/a.pdf]' }), true);
  assert.equal(validateDeliveryPacket({ ...base, content: '', attachments }, { ...row, content: '\n[ATTACHED: /w/a.pdf]' }), false);
  assert.equal(validateDeliveryPacket({ ...base, attachments }, { ...row, content: 'hi\n[MEDIA:file]/w/a.pdf' }), false);
  for (const bad of [[], [{ ...attachments[0], kind: 'video' }], [{ ...attachments[0], extra: 1 }], [{ kind: 'file', path: '', name: 'a' }],
    Array.from({ length: 11 }, () => attachments[0]), 'a.pdf']) {
    assert.equal(validateDeliveryPacket({ ...base, attachments: bad }, row), false, JSON.stringify(bad));
  }
  // Each attachment matches its own audit line, in order, by file name.
  const two = { ...row, content: 'hi\n[ATTACHED: /w/a.pdf]\n[ATTACHED: /w/b.png]' };
  const a = attachments[0];
  const b = { kind: 'image', path: '/w/b.png', name: 'b.png' };
  assert.equal(validateDeliveryPacket({ ...base, attachments: [a, b] }, two), true);
  assert.equal(validateDeliveryPacket({ ...base, attachments: [b, a] }, two), false);
  assert.equal(validateDeliveryPacket({ ...base, attachments: [{ ...a, name: 'b.pdf' }] }, row), false);
  const staged = name => ({ ...a, path: `/zylos/data/.c4-outbound/${'0'.repeat(32)}/${name}` });
  assert.equal(validateDeliveryPacket({ ...base, attachments: [staged('a.pdf')] }, row), true);
  assert.equal(validateDeliveryPacket({ ...base, attachments: [staged('other.pdf')] }, row), false);
  // A path in the staging directory must be a copy's exact shape; paths must be normalized.
  const hex = '0'.repeat(32);
  for (const file of [`/zylos/data/.c4-outbound/a.pdf`, `/zylos/data/.c4-outbound/${hex.slice(1)}/a.pdf`,
    `/zylos/data/.c4-outbound/${hex.toUpperCase().replace(/0/g, 'A')}/a.pdf`, `/zylos/data/.c4-outbound/${hex}/x/a.pdf`,
    `/zylos/data/.c4-outbound/x/${hex}/a.pdf`, `/zylos/data/x/../.c4-outbound/y/a.pdf`, '/w/./a.pdf', '/w//a.pdf', '/w/a.pdf/']) {
    assert.equal(validateDeliveryPacket({ ...base, attachments: [{ ...a, path: file }] }, row), false, file);
  }
  assert.equal(validateDeliveryPacket({ ...base, attachments: [{ ...a, path: '/zylos/data/.c4-outbound-old/a.pdf' }] }, row), true);
  for (const bad of [{ ...a, path: 'relative/a.pdf' }, { ...a, name: 'w/a.pdf' }]) {
    assert.equal(validateDeliveryPacket({ ...base, attachments: [bad] }, row), false, JSON.stringify(bad));
  }
  assert.equal(validateDeliveryPacket({ ...base, attachments: [a] }, { ...row, content: 'hi\n[ATTACHED: a.pdf]' }), false);
  const many = n => [{ ...base, attachments: Array.from({ length: n }, () => attachments[0]) },
    { ...row, content: ['hi', ...Array.from({ length: n }, () => '[ATTACHED: /w/a.pdf]')].join('\n') }];
  assert.equal(validateDeliveryPacket(...many(10)), true);
  assert.equal(validateDeliveryPacket(...many(11)), false);
});

test('splitAttachedLines takes at most ten trailing [ATTACHED:] lines and names each file', () => {
  const line = file => `[ATTACHED: ${file}]`;
  assert.deepEqual(splitAttachedLines(`hi\n${line('/w/a.pdf')}\n${line('/w/b c.png')}`),
    { text: 'hi', files: [{ path: '/w/a.pdf', name: 'a.pdf' }, { path: '/w/b c.png', name: 'b c.png' }] });
  assert.deepEqual(splitAttachedLines(line('/w/a.pdf')), { text: '', files: [{ path: '/w/a.pdf', name: 'a.pdf' }] });
  for (const text of ['plain', `${line('/w/a.pdf')}\nafter`, `hi\n${line('relative.pdf')}`, `hi\n${line('/w/a.pdf')} `, '']) {
    assert.deepEqual(splitAttachedLines(text), { text, files: [] }, text);
  }
  const eleven = ['hi', ...Array.from({ length: 11 }, (_, i) => line(`/w/${i}`))].join('\n');
  const split = splitAttachedLines(eleven);
  assert.equal(split.files.length, 10);
  assert.equal(split.text, `hi\n${line('/w/0')}`);
});
