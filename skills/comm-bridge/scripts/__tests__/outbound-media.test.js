import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { previewComponentProfile } from '../../../../cli/lib/sandbox/profile.js';
import { fixture } from './c4-v2-test-helpers.js';
import { sendExternal } from '../c4-send-external.js';
import {
  OUTBOUND_MEDIA_TTL_MS, SENSITIVE_MEDIA_RULES, cleanupOutboundMedia, mediaSourceRoots, openMediaSource, parseOutboundMedia,
} from '../c4-outbound-media.js';

// Unit and in-process boundary: real sendExternal, real files and a file-backed C4
// store under a private temporary root. The component sender is an injected fake;
// no sandbox, network or service starts. The official runner isolates HOME/ZYLOS_DIR.

function setup(t, { sandbox = false, stdin = false, channel = 'demo' } = {}) {
  const { db, store } = fixture(t, {}, true);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outbound-media-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const skillsDir = path.join(root, '.claude/skills');
  const component = path.join(skillsDir, channel);
  fs.mkdirSync(path.join(component, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(component, 'scripts/send.js'), '');
  if (stdin) fs.writeFileSync(path.join(component, 'SKILL.md'), `---\nname: ${channel}\nc4:\n  delivery: stdin\n---\n`);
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
    setImmediate(() => child.emit('close', 0, null));
    return child;
  };
  const api = { ...store, getDb: () => db };
  const send = (message, options = {}) => sendExternal({ channel, endpoint: 'peer' }, message,
    { api, skillsDir, spawnSender, stageMedia: true, mediaTmpRoot: tmpRoot, env: { ZYLOS_DIR: root }, ...options });
  const records = () => db.prepare('SELECT content FROM conversations').all().map(row => row.content);
  // What send.js receives: argv message, or the stdin packet's content.
  const delivered = call => {
    const argv = sandbox ? JSON.parse(call.args[1]).args.slice(1) : call.args.slice(1);
    return stdin ? JSON.parse(call.stdin).content : argv.at(-1);
  };
  const outbound = path.join(data, '.c4-outbound');
  return { root, workspace, tmpRoot, data, outbound, db, send, spawns, records, delivered };
}

const write = (file, content = 'payload') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); return file; };
const refused = code => ({ code });

test('an attachment message is exactly one line and anything else around it is refused', () => {
  const media = parseOutboundMedia('[MEDIA:file]/w/a b.pdf');
  assert.equal(media.path, '/w/a b.pdf');
  assert.equal(media.replacePath('/zylos/data/x/a b.pdf'), '[MEDIA:file]/zylos/data/x/a b.pdf');
  for (const message of [
    '[MEDIA:file]/w/a.pdf\ncaption', '[MEDIA:file]/w/a.pdf\n[MENTIONS]["x"]', '[MEDIA:file]/w/a.pdf\n/w/.env',
    '[MEDIA:file]/w/a.pdf\r', '[MEDIA:file]/w/a.pdf\r\n', '[MEDIA:file]/w/a.pdf ', '[MEDIA:file] /w/a.pdf',
    '[MEDIA:file]/w/a.pdf\t', '\n[MEDIA:file]/w/a.pdf', '  [MEDIA:file]/w/a.pdf', '[MEDIA:file]',
    // An opened tag is strict even when it never closes or its type is not one token.
    '[MEDIA:file/w/a.pdf', '[MEDIA:', ' [MEDIA:file', '[MEDIA:fi\rle]/w/a.pdf', '[MEDIA:fi le]/w/a.pdf',
    '[MEDIA:file\n]/w/a.pdf', '[MEDIA:]/w/a.pdf',
  ]) assert.throws(() => parseOutboundMedia(message), refused('MEDIA_FORMAT_INVALID'), JSON.stringify(message));
  assert.equal(parseOutboundMedia('caption first\n[MEDIA:file]/w/a.pdf'), null);
  assert.equal(parseOutboundMedia('[MEDIA file]/w/a.pdf'), null);
});

test('lines after an allowed attachment cannot carry a second path, sandboxed or not', async t => {
  for (const sandbox of [true, false]) {
    const f = setup(t, { sandbox });
    const allowed = write(path.join(f.workspace, 'ok.txt'));
    const secret = write(path.join(f.root, '.env'));
    // Telegram and WeCom read everything after the tag as the path.
    for (const message of [`[MEDIA:file]${allowed}\n${secret}`, `[MEDIA:file]${allowed}\ncaption`, `[MEDIA:file]${allowed} `,
      `[MEDIA:file${allowed}`, `[MEDIA:fi\rle]${allowed}`, `[MEDIA:]${allowed}`]) {
      await assert.rejects(f.send(message), refused('MEDIA_FORMAT_INVALID'));
    }
    assert.deepEqual(f.records(), []);
    assert.equal(f.spawns.length, 0);
    assert.equal(fs.existsSync(f.outbound), false);
  }
});

test('a sandboxed target gets a private copy and its own path, while the record keeps the agent\'s path', async t => {
  for (const stdin of [false, true]) {
    const f = setup(t, { sandbox: true, stdin });
    const source = write(path.join(f.workspace, 'report.pdf'), 'pdf bytes');
    const stale = path.join(f.outbound, 'a'.repeat(32));
    fs.mkdirSync(stale, { recursive: true });
    const past = (Date.now() - OUTBOUND_MEDIA_TTL_MS - 1000) / 1000;
    fs.utimesSync(stale, past, past);
    const message = `[MEDIA:file]${source}`;
    await f.send(message);
    assert.deepEqual(f.records(), [message]);
    const sent = f.delivered(f.spawns[0]);
    const match = /^\[MEDIA:file\]\/zylos\/data\/\.c4-outbound\/([0-9a-f]{32})\/report\.pdf$/.exec(sent);
    assert.ok(match, sent);
    const copy = path.join(f.outbound, match[1], 'report.pdf');
    assert.equal(fs.readFileSync(copy, 'utf8'), 'pdf bytes');
    assert.equal(fs.statSync(copy).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(copy)).mode & 0o777, 0o700);
    assert.equal(fs.existsSync(stale), false, 'expired copies are pruned before a new copy');
    if (stdin) {
      const packet = JSON.parse(f.spawns[0].stdin);
      const row = f.db.prepare('SELECT id, channel, endpoint_id, session_group FROM conversations').get();
      assert.deepEqual({ ...packet, content: undefined }, { version: 1, c4_id: row.id, channel: row.channel,
        endpoint_id: row.endpoint_id, session_group: row.session_group, content: undefined });
    }
  }
});

test('a refused source sends nothing, records nothing and copies nothing, sandboxed or not', async t => {
  for (const sandbox of [true, false]) {
    const f = setup(t, { sandbox });
    const outside = write(path.join(f.root, 'memory', 'notes.md'));
    const secret = write(path.join(f.workspace, '.env'));
    await assert.rejects(f.send(`[MEDIA:file]${outside}`), refused('MEDIA_SOURCE_FORBIDDEN'));
    await assert.rejects(f.send(`[MEDIA:file]${secret}`), refused('MEDIA_SOURCE_FORBIDDEN'));
    await assert.rejects(f.send(`[MEDIA:file]${path.join(f.workspace, 'missing.pdf')}`), refused('MEDIA_SOURCE_UNREADABLE'));
    await assert.rejects(f.send('[MEDIA:file]workspace/relative.pdf'), refused('MEDIA_SOURCE_FORBIDDEN'));
    assert.deepEqual(f.records(), []);
    assert.equal(f.spawns.length, 0);
    assert.equal(fs.existsSync(f.outbound), false);
  }
});

test('an unsandboxed target is checked but receives the original path without a copy', async t => {
  const f = setup(t);
  const message = `[MEDIA:image]${write(path.join(f.tmpRoot, 'chart.png'))}`;
  await f.send(message);
  assert.equal(f.delivered(f.spawns[0]), message);
  assert.deepEqual(f.records(), [message]);
  assert.equal(fs.existsSync(f.outbound), false);
});

test('the Dashboard channel keeps plain MEDIA text unchanged', async t => {
  const f = setup(t, { channel: 'dashboard' });
  const message = `[MEDIA:file]${write(path.join(f.root, 'memory', 'notes.md'))}`;
  await f.send(message, { runHook: async () => ({ exitCode: 0, stdout: '{"version":1,"decision":"continue"}' }) });
  assert.equal(f.delivered(f.spawns[0]), message);
});

test('every sensitive rule refuses a file inside the allowed roots', async t => {
  const f = setup(t);
  const roots = mediaSourceRoots(f.root, { tmpRoot: f.tmpRoot });
  const cases = {
    '.env': 'x/.env.local',
    '.ssh': '.ssh/notes.txt', '.gnupg': 'x/.gnupg/a.txt', '.aws': 'x/.aws/a.txt', '.config': '.config/a.txt', '.git': 'repo/.git/a.txt',
    '^id_rsa': 'id_rsa', '^id_ed25519': 'id_ed25519.pub', '^id_ecdsa': 'k/id_ecdsa', '\\.pem$': 'a.PEM', '\\.key$': 'a.key',
    '\\.p12$': 'a.p12', '\\.pfx$': 'a.pfx', '^credentials': 'credentials.json', '^config\\.json$': 'config.json',
  };
  const rules = [...SENSITIVE_MEDIA_RULES.segmentPrefixes, ...SENSITIVE_MEDIA_RULES.segments,
    ...SENSITIVE_MEDIA_RULES.names.map(pattern => pattern.source)];
  assert.deepEqual(Object.keys(cases).sort(), rules.sort(), 'each rule has exactly one case');
  for (const file of Object.values(cases)) {
    await assert.rejects(openMediaSource(write(path.join(f.workspace, file)), roots), refused('MEDIA_SOURCE_FORBIDDEN'), file);
  }
  const allowed = await openMediaSource(write(path.join(f.workspace, 'config.yaml')), roots);
  await allowed.handle.close();
});

test('links cannot reach outside the roots and a component cannot widen its media root', async t => {
  const f = setup(t);
  const outsideDir = path.join(f.root, 'memory');
  const outside = write(path.join(outsideDir, 'notes.md'));
  fs.symlinkSync(outside, path.join(f.workspace, 'link.md'));
  fs.symlinkSync(outsideDir, path.join(f.workspace, 'dir-link'));
  fs.linkSync(write(path.join(f.workspace, 'original.txt')), path.join(f.workspace, 'hard.txt'));
  fs.symlinkSync(outsideDir, path.join(f.data, 'media'));
  const roots = mediaSourceRoots(f.root, { tmpRoot: f.tmpRoot });
  for (const file of ['link.md', 'dir-link/notes.md', 'hard.txt']) {
    await assert.rejects(openMediaSource(path.join(f.workspace, file), roots), refused('MEDIA_SOURCE_FORBIDDEN'), file);
  }
  await assert.rejects(openMediaSource(path.join(f.data, 'media', 'notes.md'), roots), refused('MEDIA_SOURCE_FORBIDDEN'));
  const media = path.join(f.root, 'components', 'other', 'media');
  const received = await openMediaSource(write(path.join(media, 'photo.jpg')), mediaSourceRoots(f.root, { tmpRoot: f.tmpRoot }));
  await received.handle.close();
});

test('a missing file, a directory or a FIFO is unreadable without blocking', async t => {
  const f = setup(t);
  const roots = mediaSourceRoots(f.root, { tmpRoot: f.tmpRoot });
  const fifo = path.join(f.workspace, 'pipe');
  execFileSync('mkfifo', [fifo]);
  for (const file of [path.join(f.workspace, 'missing'), f.workspace, fifo]) {
    await assert.rejects(openMediaSource(file, roots), refused('MEDIA_SOURCE_UNREADABLE'), file);
  }
});

test('a file or parent directory swapped for a link after the check is refused', async t => {
  const f = setup(t);
  const roots = mediaSourceRoots(f.root, { tmpRoot: f.tmpRoot });
  const outsideDir = path.join(f.root, 'memory');
  write(path.join(outsideDir, 'a.txt'));
  const swaps = {
    file: () => { const file = path.join(f.workspace, 'a.txt'); fs.rmSync(file); fs.symlinkSync(path.join(outsideDir, 'a.txt'), file); },
    parent: () => { const dir = path.join(f.workspace, 'd'); fs.renameSync(dir, `${dir}-old`); fs.symlinkSync(outsideDir, dir); },
  };
  const sources = { file: path.join(f.workspace, 'a.txt'), parent: path.join(f.workspace, 'd', 'a.txt') };
  for (const [kind, swap] of Object.entries(swaps)) {
    write(sources[kind]);
    const open = fs.promises.open;
    t.mock.method(fs.promises, 'open', async (...args) => { swap(); return open(...args); }, { times: 1 });
    await assert.rejects(openMediaSource(sources[kind], roots), refused('MEDIA_SOURCE_FORBIDDEN'), kind);
    t.mock.restoreAll();
  }
});

test('a failed copy leaves no partial file and nothing is sent or recorded', async t => {
  const f = setup(t, { sandbox: true });
  const source = write(path.join(f.workspace, 'big.bin'), Buffer.alloc(256 * 1024, 1));
  fs.mkdirSync(f.outbound, { mode: 0o700 });
  fs.chmodSync(f.outbound, 0o500);
  await assert.rejects(f.send(`[MEDIA:file]${source}`), refused('MEDIA_STAGE_FAILED'));
  fs.chmodSync(f.outbound, 0o700);
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (file, flags, ...rest) => {
    const handle = await open(file, flags, ...rest);
    if (!(flags & fs.constants.O_EXCL)) return handle;
    // A full disk: the first chunk lands, then writing fails.
    handle.createWriteStream = () => {
      let written = false;
      return new Writable({ write(chunk, _encoding, done) {
        if (written) { handle.close().finally(() => done(Object.assign(new Error('no space'), { code: 'ENOSPC' }))); return; }
        written = true; fs.writeSync(handle.fd, chunk); done();
      } });
    };
    return handle;
  });
  await assert.rejects(f.send(`[MEDIA:file]${source}`), refused('MEDIA_STAGE_FAILED'));
  t.mock.restoreAll();
  assert.deepEqual(fs.readdirSync(f.outbound), []);
  assert.deepEqual(f.records(), []);
  assert.equal(f.spawns.length, 0);
});

test('cleanup removes only expired staged copies and never follows a linked staging directory', t => {
  const f = setup(t);
  const now = Date.now();
  const expired = (now - OUTBOUND_MEDIA_TTL_MS - 1000) / 1000;
  const stage = (dir, mtime) => { write(path.join(dir, 'a.pdf')); if (mtime) fs.utimesSync(dir, mtime, mtime); return dir; };
  const old = stage(path.join(f.outbound, 'b'.repeat(32)), expired);
  const fresh = stage(path.join(f.outbound, 'c'.repeat(32)));
  const foreign = stage(path.join(f.outbound, 'not-a-stage'), expired);
  const dataFile = write(path.join(f.data, 'state.json'));
  const victim = stage(path.join(f.root, 'memory', 'd'.repeat(32)), expired);
  fs.mkdirSync(path.join(f.root, 'components', 'linked'));
  fs.symlinkSync(path.join(f.root, 'memory'), path.join(f.root, 'components', 'linked', '.c4-outbound'));
  cleanupOutboundMedia(f.root, { now });
  assert.equal(fs.existsSync(old), false);
  for (const kept of [fresh, foreign, dataFile, victim]) assert.equal(fs.existsSync(kept), true, kept);
  fs.rmSync(path.join(f.root, 'components'), { recursive: true });
  cleanupOutboundMedia(f.root, { now });
});

// Swaps the component's staging directory for a link to `outside` once, keeping the
// original under `<name>.moved`, the way a sandboxed component could between a host
// check and the next step.
function swapOutboundOnce(f, outside) {
  let swapped = false;
  return () => {
    if (swapped) return;
    swapped = true;
    fs.renameSync(f.outbound, `${f.outbound}.moved`);
    fs.symlinkSync(outside, f.outbound);
  };
}

test('cleanup stays in the staging directory it opened when the directory is swapped for a link', t => {
  const f = setup(t);
  const now = Date.now();
  const expired = (now - OUTBOUND_MEDIA_TTL_MS - 1000) / 1000;
  const id = 'e'.repeat(32);
  write(path.join(f.outbound, id, 'a.pdf'));
  fs.utimesSync(path.join(f.outbound, id), expired, expired);
  const outside = path.join(f.root, 'memory');
  const victim = write(path.join(outside, id, 'keep.md'));
  fs.utimesSync(path.join(outside, id), expired, expired);
  const swap = swapOutboundOnce(f, outside);
  const readdir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (...args) => {
    const result = readdir(...args);
    if (result.some(entry => (entry.name ?? entry) === id)) swap();
    return result;
  });
  cleanupOutboundMedia(f.root, { now });
  t.mock.restoreAll();
  assert.equal(fs.existsSync(victim), true, 'a file outside the staging directory was deleted');
  assert.equal(fs.existsSync(path.join(`${f.outbound}.moved`, id)), false, 'the opened staging directory was cleaned');
});

test('removing a staged copy removes links inside it, never their targets', t => {
  const f = setup(t);
  const now = Date.now();
  const expired = (now - OUTBOUND_MEDIA_TTL_MS - 1000) / 1000;
  const stage = path.join(f.outbound, 'f'.repeat(32));
  const outside = path.join(f.root, 'memory');
  const victim = write(path.join(outside, 'notes', 'keep.md'));
  write(path.join(stage, 'nested', 'deeper', 'a.pdf'));
  fs.symlinkSync(victim, path.join(stage, 'file-link'));
  fs.symlinkSync(path.join(outside, 'notes'), path.join(stage, 'nested', 'dir-link'));
  fs.utimesSync(stage, expired, expired);
  cleanupOutboundMedia(f.root, { now });
  assert.equal(fs.existsSync(stage), false);
  assert.equal(fs.existsSync(victim), true);
});

test('a copy directory swapped for a link before the file is created never places the copy outside', async t => {
  const f = setup(t, { sandbox: true });
  const source = write(path.join(f.workspace, 'a.pdf'), 'host bytes');
  const outside = path.join(f.root, 'memory');
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (file, flags, ...rest) => {
    if (flags & fs.constants.O_EXCL) {
      // The component sees its new copy directory and replaces it with a link.
      for (const id of fs.readdirSync(f.outbound).filter(name => /^[0-9a-f]{32}$/.test(name))) {
        fs.renameSync(path.join(f.outbound, id), path.join(f.outbound, `${id}.moved`));
        fs.symlinkSync(outside, path.join(f.outbound, id));
      }
    }
    return open(file, flags, ...rest);
  });
  await f.send(`[MEDIA:file]${source}`).catch(error => assert.equal(error.code, 'MEDIA_STAGE_FAILED'));
  t.mock.restoreAll();
  assert.deepEqual(fs.readdirSync(outside), [], 'the host created a file outside the component data directory');
});

test('a failed copy reports MEDIA_STAGE_FAILED even when removing the partial copy fails', async t => {
  const f = setup(t, { sandbox: true });
  const source = write(path.join(f.workspace, 'a.pdf'));
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (file, flags, ...rest) => {
    if (flags & fs.constants.O_EXCL) throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
    return open(file, flags, ...rest);
  });
  for (const name of ['rmSync', 'rmdirSync', 'unlinkSync']) {
    t.mock.method(fs, name, () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); });
  }
  await assert.rejects(f.send(`[MEDIA:file]${source}`), refused('MEDIA_STAGE_FAILED'));
  t.mock.restoreAll();
  assert.deepEqual(f.records(), []);
  assert.equal(f.spawns.length, 0);
});
