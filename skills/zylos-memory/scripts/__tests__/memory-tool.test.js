import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMemoryEditor, EDIT_MEMORY_TOOL } from '../memory-mcp-server.js';
import { dreamLock } from '../dream-lock.js';
import { DREAM_READ_TOOLS, readDreamTool } from '../dream-read-tools.js';

for (const key of ['HOME', 'ZYLOS_DIR', 'PM2_HOME', 'TMPDIR']) {
  assert.ok(process.env[key]);
  assert.equal(path.resolve(process.env[key]).startsWith(path.resolve(os.userInfo().homedir) + path.sep), false);
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-tool-'));
console.log('Memory tool test isolation:', JSON.stringify({ HOME: process.env.HOME, ZYLOS_DIR: process.env.ZYLOS_DIR,
  PM2_HOME: process.env.PM2_HOME, TMPDIR: process.env.TMPDIR, fixtureRoot: root, tmux: 'unused', database: 'unused' }));
after(() => fs.rmSync(root, { recursive: true, force: true }));
async function fixture() {
  const dir = fs.mkdtempSync(path.join(root, 'dream-'));
  const token = await dreamLock(dir).acquire();
  const env = { ZYLOS_MEMORY_DREAM_ROOT: dir, ZYLOS_MEMORY_DREAM_TOKEN: token };
  return { env, token, dir, editor: createMemoryEditor(env) };
}
const create = (file, replacement = 'content') => ({ op: 'create', path: file, replacement });

test('the dream editor can write shared memory but cannot write retired state or session files', async () => {
  const { editor } = await fixture();
  for (const target of ['identity.md', 'references.md', 'reference/projects/example.md', 'users/person/profile.md']) {
    assert.equal((await editor(create(target))).ok, true);
  }
  for (const target of ['state.md', 'session-groups/origin/state.md', 'session-groups/origin/inbox.md', 'sessions/2026-11-27.md']) {
    assert.equal((await editor(create(target))).code, 'PATH_NOT_ALLOWED');
  }
});

test('the dream editor rejects new pages with legacy names', async () => {
  const { dir, editor } = await fixture();
  for (const file of ['reference/decisions/item-1.2.md', 'reference/decisions/archive/item-1.2.md']) {
    assert.equal((await editor(create(file))).code, 'PATH_NOT_ALLOWED');
    assert.equal(fs.existsSync(path.join(dir, 'memory', file)), false);
  }
});

test('edit requests cannot supply authorization fields', async () => {
  const f = await fixture();
  const schema = EDIT_MEMORY_TOOL.inputSchema;
  assert.equal(Object.hasOwn(schema.properties, 'token'), false);
  assert.equal(schema.required.includes('token'), false);
  assert.equal(schema.additionalProperties, false);
  assert.equal((await f.editor({ ...create('identity.md'), kind: 'global' })).code, 'INVALID_INPUT');
  assert.equal((await f.editor({ ...create('identity.md'), token: f.token })).code, 'INVALID_INPUT');
});

test('the editor requires a valid token bound at startup', async () => {
  const f = await fixture();
  const request = create('identity.md');
  const unbound = createMemoryEditor({ ZYLOS_DIR: f.dir });
  assert.equal((await unbound(request)).code, 'TOKEN_MISMATCH');
  for (const token of [undefined, 'invalid']) {
    const editor = createMemoryEditor({ ...f.env, ZYLOS_MEMORY_DREAM_TOKEN: token });
    assert.equal((await editor(request)).code, 'TOKEN_MISMATCH');
  }
  assert.equal(fs.existsSync(path.join(f.dir, 'memory/identity.md')), false);

  f.env.ZYLOS_MEMORY_DREAM_ROOT = path.join(f.dir, 'different');
  f.env.ZYLOS_MEMORY_DREAM_TOKEN = 'invalid';
  assert.equal((await f.editor(request)).ok, true);
  assert.equal(fs.readFileSync(path.join(f.dir, 'memory/identity.md'), 'utf8'), request.replacement);
});

test('local: create and fragment conflicts preserve existing files', async () => {
  const f = await fixture();
  assert.equal((await f.editor(create('identity.md', 'left middle right'))).ok, true);
  assert.equal((await f.editor(create('identity.md', 'overwrite'))).code, 'EXISTS');
  const edit = (expected, replacement) => f.editor({ op: 'edit', path: 'identity.md', expected, replacement });
  assert.equal((await edit('', 'oops')).code, 'FRAGMENT_CONFLICT');
  assert.equal((await edit('absent', 'oops')).code, 'FRAGMENT_CONFLICT');
  assert.equal((await edit('middle', 'changed')).ok, true);
  assert.equal(fs.readFileSync(path.join(f.dir, 'memory/identity.md'), 'utf8'), 'left changed right');
  assert.equal((await f.editor(create('references.md', ''))).ok, true);
  assert.equal((await f.editor({ op: 'edit', path: 'references.md', expected: '', replacement: 'index' })).ok, true);
});

test('local: traversal, target symlinks and parent symlinks cannot escape allowed paths', async () => {
  const f = await fixture();
  const memory = path.join(f.dir, 'memory');
  fs.mkdirSync(memory, { recursive: true });
  const outside = path.join(f.dir, 'outside'); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'identity.md'), 'protected');
  fs.symlinkSync(path.join(outside, 'identity.md'), path.join(memory, 'identity.md'));
  fs.symlinkSync(outside, path.join(memory, 'reference'));
  for (const target of ['../outside/new.md', '/tmp/new.md', 'identity.md', 'reference/new.md']) {
    assert.equal((await f.editor(create(target))).code, 'PATH_NOT_ALLOWED');
  }
  assert.equal(fs.readFileSync(path.join(outside, 'identity.md'), 'utf8'), 'protected');
  assert.equal(fs.existsSync(path.join(outside, 'new.md')), false);
});

// Integration boundary: real stdio RPC retains environment-bound authorization.
// Run for editor authorization/protocol changes; skip for unrelated memory text.
// The runner paths are checked and printed above. No tmux or database is used;
// execFileSync has a timeout and the enclosing after hook removes all fixtures.
test('local: actual stdio process exposes no authority when forwarded run env is absent', async () => {
  const { execFileSync } = await import('node:child_process');
  const env = { ...process.env };
  delete env.ZYLOS_MEMORY_DREAM_ROOT; delete env.ZYLOS_MEMORY_DREAM_PAGE;
  delete env.ZYLOS_MEMORY_DREAM_TOKEN;
  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'edit_memory', arguments: create('identity.md') } },
  ];
  const output = execFileSync(process.execPath, [path.resolve(import.meta.dirname, '../memory-mcp-server.js')], {
    env, input: requests.map(request => JSON.stringify(request)).join('\n') + '\n', encoding: 'utf8', timeout: 5000,
  });
  const frames = output.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(frames.length, 2);
  assert.equal(frames[0].result.protocolVersion, '2024-11-05');
  assert.equal(frames[1].error.code, -32602);
});

test('local: legacy paths are read-only for create and edit before path permissions', async () => {
  const f = await fixture();
  for (const name of ['reference/projects.md', 'reference/decisions.md', 'reference/legacy/stored.md']) {
    const target = path.join(f.dir, 'memory', name);
    assert.equal((await f.editor(create(name))).code, 'LEGACY_READ_ONLY');
    assert.equal(fs.existsSync(target), false);
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, 'unchanged');
    assert.equal((await f.editor({ op: 'edit', path: name, expected: 'unchanged', replacement: 'new' })).code, 'LEGACY_READ_ONLY');
    assert.equal(fs.readFileSync(target, 'utf8'), 'unchanged');
  }
  const unbound = createMemoryEditor({ ZYLOS_MEMORY_DREAM_ROOT: f.dir });
  assert.equal((await unbound(create('reference/projects.md'))).code, 'TOKEN_MISMATCH');
  assert.equal((await f.editor(create('reference/projects/../projects.md'))).code, 'LEGACY_READ_ONLY');
});

function memoryFiles(files) {
  const dir = fs.mkdtempSync(path.join(root, 'read-'));
  for (const [name, lines] of Object.entries(files)) {
    const target = path.join(dir, 'memory', name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, lines.join('\n'));
  }
  return dir;
}
const matches = count => Array.from({ length: count }, (_, i) => `atlas ${i + 1}`);
const decisions = (files, lines) => Object.fromEntries(Array.from({ length: files }, (_, i) =>
  [`reference/decisions/d${String(i + 1).padStart(3, '0')}.md`, matches(lines)]));

test('a cut grep_memory result says so and still names every matching file', () => {
  const dir = memoryFiles({ ...decisions(10, 12), 'reference/projects/atlas-rollout.md': ['# Rollout', 'Atlas owner'],
    'reference/projects/other.md': ['unrelated'] });
  const lines = readDreamTool(dir, 'grep_memory', { query: 'atlas', path: 'reference' }).split('\n');
  assert.deepEqual(lines.slice(0, 12), [
    '[121 matches in 11 files; matches per file:]',
    ...Array.from({ length: 10 }, (_, i) => `reference/decisions/d${String(i + 1).padStart(3, '0')}.md (12)`),
    'reference/projects/atlas-rollout.md (1)',
  ]);
  assert.equal(lines.filter(line => /\.md:\d+: /.test(line)).length, 100);
  assert.equal(lines.at(-1), '[stopped at 100 matches; narrow the query or path]');
});

test('grep_memory and glob_memory results within the limit carry no notice', () => {
  const dir = memoryFiles(decisions(100, 1));
  const grep = readDreamTool(dir, 'grep_memory', { query: 'atlas' }).split('\n');
  assert.equal(grep.length, 100);
  assert.equal(grep[0], 'reference/decisions/d001.md:1: atlas 1');
  const glob = readDreamTool(dir, 'glob_memory', { pattern: 'reference/**/*.md' }).split('\n');
  assert.equal(glob.length, 100);
  assert.equal(glob.at(-1), 'reference/decisions/d100.md');
  assert.equal(readDreamTool(dir, 'grep_memory', { query: 'missing' }), '');
});

test('a cut glob_memory result says so', () => {
  const lines = readDreamTool(memoryFiles(decisions(101, 1)), 'glob_memory', { pattern: 'reference/**/*.md' }).split('\n');
  assert.equal(lines.length, 101);
  assert.equal(lines.at(-1), '[stopped at 100 files; narrow the pattern]');
});

test('the memory search tools state their limit', () => {
  for (const name of ['grep_memory', 'glob_memory']) {
    assert.match(DREAM_READ_TOOLS.find(tool => tool.name === name).description, /\b100\b/);
  }
});
