import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { loadInstructionCatalog } from '../instruction-migration.js';
import { canonicalAssemblerEntry } from '../sync-runtime-hooks.js';
import { preparePostCutoff, preserveUpgradeUserInstructions, publishPostCutoff,
  retireUpgradeUserInstructions } from '../upgrade-post-cutoff.js';
import { prepareUpgradeRuntime, prepareUpgradeRuntimeClis } from '../upgrade-runtime-preparation.js';


const packageRoot = path.resolve(import.meta.dirname, '../../..');


test('runtime preparation refuses failed install', async t => {
  const f = fixture(t);
  await assert.rejects(prepareUpgradeRuntimeClis(f.ctx, { exists: () => false,
    install: { claude: () => false, codex: () => false } }), { code: 'RUNTIME_PREPARATION_INCOMPLETE' });
});

test('multi includes persisted D10 group runtimes in the required CLI set without database writes', async t => {
  const f = fixture(t);
  f.write('.zylos/config.json', JSON.stringify({ runtime: 'claude', session_mode: 'multi' }));
  const ownerRoot = path.join(packageRoot, 'skills/comm-bridge');
  const Database = createRequire(path.join(ownerRoot, 'package.json'))('better-sqlite3');
  f.write('.claude/skills/comm-bridge/package.json', '{}');
  fs.symlinkSync(path.join(ownerRoot, 'node_modules'), path.join(f.zylosDir, '.claude/skills/comm-bridge/node_modules'), 'dir');
  const database = path.join(f.zylosDir, 'comm-bridge/c4.db');
  fs.mkdirSync(path.dirname(database), { recursive: true });
  const db = new Database(database);
  db.exec("CREATE TABLE group_runtime_overrides(session_group TEXT PRIMARY KEY,runtime TEXT); INSERT INTO group_runtime_overrides VALUES('test:group','codex')");
  db.close();
  const before = fs.readFileSync(database);
  await assert.rejects(prepareUpgradeRuntimeClis(f.ctx, {
    exists: name => name === 'claude', install: { codex: () => false },
  }), { code: 'RUNTIME_PREPARATION_INCOMPLETE' });
  assert.deepEqual(fs.readFileSync(database), before);
  assert.equal(fs.existsSync(`${database}-wal`), false);
  assert.equal(fs.existsSync(`${database}-shm`), false);
  const result = await prepareUpgradeRuntimeClis(f.ctx, { exists: () => true });
  assert.deepEqual(result.completed, ['claude.cli', 'codex.cli']);
  assert.deepEqual(result.warnings, []);
});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-preparation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const zylosDir = path.join(root, 'zylos');
  const write = (name, bytes) => {
    const file = path.join(zylosDir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes);
  };
  write('ZYLOS.md', 'user bytes\r\n  keep trailing  \r\n');
  write('CLAUDE.md', 'old Claude'); write('AGENTS.md', 'old Codex');
  write('.zylos/instructions/meta.json', '{"schemaVersion":1,"activatedAt":"old"}\n');
  write('.claude/settings.json', '{"permissions":{"allow":["Read"]},"hooks":{}}\n');
  const ctx = { zylosDir, tempDir: packageRoot };
  const prepare = options => prepareUpgradeRuntime(ctx, { homeDir: root, stopFailureSupported: false, subagentHooksSupported: false, ...options });
  return { root, zylosDir, write, ctx, prepare };
}
function snapshot(dir) {
  const result = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) for (const [name, bytes] of Object.entries(snapshot(file))) result[`${entry.name}/${name}`] = bytes;
    else result[entry.name] = fs.readFileSync(file).toString('base64');
  }
  return result;
}

test('split preparation changes no live bytes and stages both runtimes without retired agents', t => {
  const f = fixture(t), before = snapshot(f.zylosDir);
  const prepared = f.prepare();
  assert.deepEqual(snapshot(f.zylosDir), before);
  assert.equal(prepared.replacements.some(r => r.path === 'ZYLOS.md'), false);
  assert.deepEqual(prepared.replacements.find(r => r.path === 'memory/ZYLOS.md').content,
    Buffer.from('user bytes\r\n  keep trailing  \r\n'));
  for (const name of ['CLAUDE.md', 'AGENTS.md']) {
    const output = prepared.replacements.find(r => r.path === name).content;
    assert.ok(output.includes(`user: ${f.zylosDir}/memory/ZYLOS.md\n`));
    assert.ok(output.includes('user bytes\r\n  keep trailing'));
    assert.equal(output.includes('zylos-upgrade-render-'), false);
  }
  for (const name of ['assembler.mjs', 'claude-system.md', 'codex-system.md', 'meta.json']) {
    assert.ok(prepared.replacements.find(r => r.path === `.zylos/instructions/${name}`));
  }
  assert.equal(prepared.replacements.some(r => r.path === '.zylos/instructions/onboarding.md'), false);
  assert.equal(prepared.replacements.some(r => r.path === '.zylos/onboarding-pending'), false);
  assert.equal(prepared.replacements.some(item => item.path.startsWith('.claude/agents/')), false);
});

test('legacy files and ZYLOS bytes are preserved with truthful pending migration', t => {
  const f = fixture(t); fs.unlinkSync(path.join(f.zylosDir, '.zylos/instructions/meta.json'));
  const before = snapshot(f.zylosDir), result = f.prepare();
  assert.deepEqual(result.replacements.find(r => r.path === 'memory/ZYLOS.md').content,
    fs.readFileSync(path.join(f.zylosDir, 'ZYLOS.md')));
  assert.deepEqual(snapshot(f.zylosDir), before);
  assert.equal(result.replacements.some(r => ['CLAUDE.md', 'AGENTS.md', 'ZYLOS.md', '.zylos/instruction-format-version'].includes(r.path)), false);
  assert.ok(result.warnings.some(w => w.includes('pending')));
  assert.match(result.replacements.find(r => r.path.endsWith('90-migration-prompt.md')).content.toString(), /Classification: C/);
});

function stageRules(f, name) {
  const transactionDir = path.join(f.root, name);
  fs.mkdirSync(transactionDir);
  const prepared = f.prepare();
  const postCutoff = preparePostCutoff({ ...prepared, transactionDir, zylosDir: f.zylosDir, sync: null });
  const transactionId = name;
  const snapshotManifestHash = 'a'.repeat(64);
  return {
    ...f.ctx, transactionDir, transactionId,
    journal: { transactionId, zylosDir: f.zylosDir, phase: 'compensation_closed', snapshotManifestHash,
      compensationCutoff: { formatVersion: 1, closed: true, transactionId, snapshotManifestHash,
        writer: 'finalizer', closedAt: new Date().toISOString() }, postCutoff },
  };
}

async function publishRules(ctx) {
  const result = await publishPostCutoff(ctx, { persist: (journal, changes) => Object.assign(journal, changes) });
  assert.equal(result.ok, true, JSON.stringify(result));
  retireUpgradeUserInstructions(ctx);
}

test('old split rules move byte-for-byte and the existing assembler entry is updated', async t => {
  const f = fixture(t);
  const legacyPath = path.join(f.zylosDir, 'ZYLOS.md');
  const memoryPath = path.join(f.zylosDir, 'memory/ZYLOS.md');
  assert.equal(fs.existsSync(path.dirname(memoryPath)), false);
  const oldBytes = fs.readFileSync(legacyPath);
  const canonical = canonicalAssemblerEntry(f.ctx);
  const stale = { ...canonical, command: canonical.command.replace(memoryPath, legacyPath) };
  f.write('.claude/settings.json', JSON.stringify({ hooks: {
    SessionStart: ['startup', 'clear', 'compact'].map(matcher => ({ matcher, hooks: [stale] })),
  } }));

  const ctx = stageRules(f, 'upgrade');
  preserveUpgradeUserInstructions(ctx, ctx.journal.postCutoff);
  assert.deepEqual(fs.readFileSync(memoryPath), oldBytes);
  assert.deepEqual(fs.readFileSync(legacyPath), oldBytes);

  await publishRules(ctx);
  assert.deepEqual(fs.readFileSync(memoryPath), oldBytes);
  assert.equal(fs.existsSync(legacyPath), false);
  const settings = JSON.parse(fs.readFileSync(path.join(f.zylosDir, '.claude/settings.json')));
  for (const { hooks } of settings.hooks.SessionStart) {
    const assembler = hooks.filter(hook => hook.command.includes('assembler.mjs'));
    assert.deepEqual(assembler, [canonical]);
  }
});

test('pre-cutoff failure leaves the original for rollback and the retry uses memory rules', async t => {
  const f = fixture(t);
  const legacyPath = path.join(f.zylosDir, 'ZYLOS.md');
  const memoryPath = path.join(f.zylosDir, 'memory/ZYLOS.md');
  const oldBytes = fs.readFileSync(legacyPath);
  const interrupted = stageRules(f, 'interrupted');
  preserveUpgradeUserInstructions(interrupted, interrupted.journal.postCutoff);
  // Rollback only compensates managed writes. Publication never started.
  assert.deepEqual(fs.readFileSync(memoryPath), oldBytes);
  assert.deepEqual(fs.readFileSync(legacyPath), oldBytes);
  assert.equal(fs.readFileSync(path.join(f.zylosDir, 'CLAUDE.md'), 'utf8'), 'old Claude');

  const legacyEdit = Buffer.from('change written by the rolled-back version\r\n');
  fs.writeFileSync(legacyPath, legacyEdit);
  const retry = stageRules(f, 'retry');
  await publishRules(retry);
  assert.deepEqual(fs.readFileSync(memoryPath), oldBytes);
  assert.deepEqual(fs.readFileSync(legacyPath), legacyEdit);
  for (const output of ['CLAUDE.md', 'AGENTS.md']) {
    const contents = fs.readFileSync(path.join(f.zylosDir, output), 'utf8');
    assert.match(contents, /user bytes/);
    assert.doesNotMatch(contents, /rolled-back version/);
    assert.match(contents, /~\/zylos\/memory\/ZYLOS\.md/);
  }
});

test('when both locations are absent the active split layout seeds only memory', async t => {
  const f = fixture(t);
  const legacyPath = path.join(f.zylosDir, 'ZYLOS.md');
  fs.unlinkSync(legacyPath);
  const ctx = stageRules(f, 'seed');
  await publishRules(ctx);
  assert.equal(fs.existsSync(legacyPath), false);
  assert.deepEqual(fs.readFileSync(path.join(f.zylosDir, 'memory/ZYLOS.md')),
    fs.readFileSync(path.join(packageRoot, 'templates/ZYLOS.md')));
});

test('a matching historical baseline keeps its classification and relocation bytes', t => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.zylosDir, '.zylos/instructions/meta.json'));
  const [baseline] = loadInstructionCatalog();
  f.write('ZYLOS.md', baseline.rawContent);
  const result = f.prepare();
  assert.deepEqual(result.replacements.find(r => r.path === 'memory/ZYLOS.md').content,
    Buffer.from(baseline.rawContent));
  assert.match(result.replacements.find(r => r.path.endsWith('90-migration-prompt.md')).content.toString(),
    /Classification: A/);
});

test('a rule edit between staging and cutoff leaves the newer bytes in place', t => {
  const f = fixture(t);
  const ctx = stageRules(f, 'concurrent-edit');
  const edited = Buffer.from('legacy rules edited after staging\r\n');
  f.write('ZYLOS.md', edited);
  assert.throws(() => preserveUpgradeUserInstructions(ctx, ctx.journal.postCutoff),
    /Global rules changed during upgrade preparation/);
  assert.deepEqual(fs.readFileSync(path.join(f.zylosDir, 'ZYLOS.md')), edited);
  assert.equal(fs.existsSync(path.join(f.zylosDir, 'memory/ZYLOS.md')), false);
});
