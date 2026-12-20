import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { runHookProcess } from '../../../comm-bridge/scripts/c4-hook-process.js';

import {
  CORE_SHARDS,
  DEFAULT_SHARD_BUDGET,
  buildChain,
  loadComponentShardDeclarations,
} from '../shard-registry.js';
import {
  runSessionStartShard,
} from '../session-start-orchestrator.js';
import { writeFlag } from '../shard-sequencer.js';

const tmpDirs = [];

function makeTmpdir(prefix = 'shard-mode-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
});

function tempStdout() {
  const tmpDir = makeTmpdir('shard-stdout-');
  const filePath = path.join(tmpDir, 'stdout.txt');
  const fd = fs.openSync(filePath, 'w+');
  return {
    stdout: { fd },
    read() {
      return fs.readFileSync(filePath, 'utf8');
    },
  };
}

function writeDeclaration(zylosDir, fileName, declaration) {
  const dir = path.join(zylosDir, '.zylos', 'shards.d');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, fileName), JSON.stringify(declaration, null, 2));
}

function installShardFixture(zylosDir, component, shards) {
  const directory = path.join(zylosDir, '.claude', 'skills', component);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'emitter.mjs'), '');
  fs.symlinkSync('emitter.mjs', path.join(directory, 'link.mjs'));
  fs.writeFileSync(path.join(directory, 'SKILL.md'),
    `---\nc4:\n  session_start_shards: ${JSON.stringify(shards)}\n---\n`);
  const configDir = path.join(zylosDir, '.zylos');
  const registration = path.join(configDir, 'components.json');
  fs.mkdirSync(configDir, { recursive: true });
  const installed = fs.existsSync(registration) ? JSON.parse(fs.readFileSync(registration)) : {};
  fs.writeFileSync(registration, JSON.stringify({ ...installed, [component]: {} }));
}

function fakeChain(entries) {
  return entries.map((entry, index) => ({
    budget: { ...DEFAULT_SHARD_BUDGET },
    chainIndex: index,
    ...entry,
  }));
}

function fakeResolver(chain) {
  return (name) => {
    if (name === 'fg' || name === 'start-prompt') {
      return { kind: 'side-effect', name, chain, warnings: [] };
    }
    const shard = chain.find(s => s.name === name);
    return shard ? { kind: 'content', shard, chain, warnings: [] } : null;
  };
}

describe('shard-registry chain', () => {
  it('places component hook context between the fixed pairs', () => {
    const { chain } = buildChain({ zylosDir: makeTmpdir() });
    assert.deepEqual(
      chain.map(s => [s.name, s.chainIndex]),
      [
        ['identity', 0],
        ['references', 1],
        ['custom', 2],
        ['component-hooks', 3],
        ['c4-conversations', 4],
        ['onboarding', 5],
      ]
    );
    assert.ok(chain.every(s => s.budget.maxChars === DEFAULT_SHARD_BUDGET.maxChars));
  });

  it('assigns the same fixed boundaries with zero or two declared component shards', () => {
    for (const componentNames of [[], ['first', 'second']]) {
      const zylosDir = makeTmpdir();
      if (componentNames.length) {
        installShardFixture(zylosDir, 'example', componentNames.map((name, index) => ({
          name, order: 10 + index, entry: 'emitter.mjs',
        })));
      }
      const { chain, warnings } = buildChain({ zylosDir });
      assert.deepEqual(warnings, []);
      const middle = ['custom', ...componentNames, 'component-hooks'];
      const leading = ['identity', 'references'];
      const beforeConversations = [...leading, ...middle];
      assert.deepEqual(chain.map(({ name, predecessors, fixed, fixedBoundaries }) => [name, predecessors, fixed, fixedBoundaries]), [
        ['identity', [], true, 0],
        ['references', ['identity'], true, 1],
        ...middle.map(name => [name, leading, false, 2]),
        ['c4-conversations', beforeConversations, true, 3],
        ['onboarding', [...beforeConversations, 'c4-conversations'], true, 4],
      ]);
    }
  });

  it('rejects invalid declarations without breaking the chain', () => {
    const zylosDir = makeTmpdir();
    writeDeclaration(zylosDir, 'reserved.json', { name: 'identity', order: 10, emitter: 'skills/x/e.js' });
    writeDeclaration(zylosDir, 'low-order.json', { name: 'too-early', order: 2, emitter: 'skills/x/e.js' });
    writeDeclaration(zylosDir, 'escape.json', { name: 'escape', order: 11, emitter: '/etc/evil.js' });
    fs.writeFileSync(path.join(zylosDir, '.zylos', 'shards.d', 'garbage.json'), '{nope');

    const { declarations, warnings } = loadComponentShardDeclarations({ zylosDir });

    assert.deepEqual(declarations, []);
    assert.equal(warnings.length, 4);
    const { chain } = buildChain({ zylosDir });
    assert.equal(chain.length, CORE_SHARDS.length + 1);
  });

  const reservedNameSources = [
    ['manifest', (zylosDir, name) => installShardFixture(zylosDir, 'example', [
      { name, order: 10, entry: 'emitter.mjs' },
    ])],
    ['legacy', (zylosDir, name) => {
      installShardFixture(zylosDir, 'example', []);
      writeDeclaration(zylosDir, 'reserved.json', {
        name, order: 10, emitter: 'skills/example/emitter.mjs',
      });
    }],
  ];
  for (const [source, declare] of reservedNameSources) {
    for (const name of ['identity', 'fg', 'start-prompt']) {
      it(`skips reserved name ${name} from a ${source} declaration`, () => {
        const zylosDir = makeTmpdir();
        declare(zylosDir, name);
        const { declarations, warnings } = loadComponentShardDeclarations({ zylosDir });
        assert.deepEqual(declarations, []);
        assert.equal(warnings.length, 1);
        assert.ok(warnings[0].includes(`shard name "${name}" is reserved`), warnings[0]);
      });
    }
  }

  it('orders the accepted package declarations and clamps their budgets', () => {
    const zylosDir = makeTmpdir();
    installShardFixture(zylosDir, 'example', [
      { name: 'later', order: 50, entry: 'emitter.mjs', budget: { maxChars: 900 } },
      { name: 'first', order: 11, entry: 'emitter.mjs', budget: { maxChars: 99999, maxTokens: 9999 } },
    ]);
    const { chain, warnings } = buildChain({ zylosDir });
    assert.deepEqual(warnings, []);
    assert.deepEqual(chain.slice(3, -3).map(({ name, order, budget, chainIndex }) =>
      [name, order, budget, chainIndex]), [
      ['first', 11, DEFAULT_SHARD_BUDGET, 3],
      ['later', 50, { ...DEFAULT_SHARD_BUDGET, maxChars: 900 }, 4],
    ]);
  });

  for (const [fields, warning] of [
    [{ name: 'Invalid' }, /invalid shard name/],
    [{ name: 'identity' }, /reserved/],
    [{ order: 9 }, /integer >= 10/],
    [{ entry: '../emitter.mjs' }, /relative source entry/],
    [{ entry: 'link.mjs' }, /regular source file/],
    [{ budget: { maxChars: -1 } }, /invalid shard budget/],
  ]) {
    it(`skips a package declaration with ${warning.source}`, () => {
      const zylosDir = makeTmpdir();
      const valid = { name: 'accepted', order: 10, entry: 'emitter.mjs' };
      installShardFixture(zylosDir, 'example', [{ ...valid, name: 'rejected', ...fields }, valid]);
      const { chain, warnings } = buildChain({ zylosDir });
      assert.deepEqual(chain.slice(3, -3).map(shard => shard.name), ['accepted']);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], warning);
    });
  }

  it('limits a component package to its first four declarations', () => {
    const zylosDir = makeTmpdir();
    const shards = Array.from({ length: 5 }, (_, index) => ({
      name: `shard-${index}`, order: 10 + index, entry: 'emitter.mjs',
    }));
    installShardFixture(zylosDir, 'example', shards);
    const { declarations, warnings } = loadComponentShardDeclarations({ zylosDir });
    assert.deepEqual(declarations.map(shard => shard.name), shards.slice(0, 4).map(shard => shard.name));
    assert.match(warnings[0], /at most four/);
  });

  it('gives the alphabetical package priority over both duplicate package and legacy names', () => {
    const zylosDir = makeTmpdir();
    const definition = { name: 'shared', order: 25, entry: 'emitter.mjs' };
    installShardFixture(zylosDir, 'zeta', [{ ...definition, order: 11 }]);
    installShardFixture(zylosDir, 'alpha', [definition]);
    writeDeclaration(zylosDir, 'shared.json', { name: 'shared', order: 10, emitter: 'skills/zeta/emitter.mjs' });
    const { declarations, warnings } = loadComponentShardDeclarations({ zylosDir });
    assert.equal(declarations.length, 1);
    assert.equal(declarations[0].hook.component, 'alpha');
    assert.equal(declarations[0].order, 25);
    assert.deepEqual(warnings, ['zeta: duplicate shard name "shared"', 'shared.json: duplicate shard name "shared"']);
  });

  it('retains Core and legacy entries when the manifest reader cannot load', t => {
    const zylosDir = makeTmpdir();
    installShardFixture(zylosDir, 'example', [{ name: 'packaged', order: 11, entry: 'emitter.mjs' }]);
    writeDeclaration(zylosDir, 'legacy.json', { name: 'legacy', order: 10, emitter: 'skills/example/emitter.mjs' });
    const previous = process.env.ZYLOS_PACKAGE_ROOT;
    process.env.ZYLOS_PACKAGE_ROOT = path.join(zylosDir, 'missing-core');
    t.after(() => {
      if (previous === undefined) delete process.env.ZYLOS_PACKAGE_ROOT;
      else process.env.ZYLOS_PACKAGE_ROOT = previous;
    });
    const { chain, warnings } = buildChain({ zylosDir });
    assert.deepEqual(chain.map(shard => shard.name), ['identity', 'references', 'custom', 'legacy', 'component-hooks', 'c4-conversations', 'onboarding']);
    assert.match(warnings[0], /Cannot load manifest shards/);
  });

});

describe('runSessionStartShard (content shards)', () => {
  const basePayload = { session_id: 'sess-1', source: 'startup' };

  it('waits for the predecessor flag before emitting', async () => {
    const tmpdir = makeTmpdir();
    const out = tempStdout();
    const chain = fakeChain([
      { name: 'identity', emit: async () => 'A' },
      { name: 'references', emit: async () => 'B' },
    ]);
    setTimeout(() => writeFlag('sess-1', 'identity', { tmpdir }), 50);
    const startMs = Date.now();

    await runSessionStartShard('references', basePayload, {
      stdout: out.stdout,
      tmpdir,
      linkMs: 2000,
      resolveShardImpl: fakeResolver(chain),
    });

    assert.ok(Date.now() - startMs >= 40, 'must have actually waited for the predecessor');
    assert.equal(out.read(), '=== ZYLOS STARTUP CONTEXT [2/2] references ===\nB\n');
  });

  it('fails open at the ladder deadline when the predecessor crashed, and says so in the header', async () => {
    const tmpdir = makeTmpdir();
    const out = tempStdout();
    const chain = fakeChain([
      { name: 'identity', emit: async () => 'A' },
      { name: 'references', emit: async () => 'B' },
    ]);

    await runSessionStartShard('references', basePayload, {
      stdout: out.stdout,
      tmpdir,
      linkMs: 80,
      resolveShardImpl: fakeResolver(chain),
    });

    const text = out.read();
    assert.match(text, /^=== ZYLOS STARTUP CONTEXT \[2\/2\] references \(predecessor "identity" not ready after \d+ms, continued\) ===\n/);
    assert.match(text, /\nB\n$/);
  });

  it('spills the full body and inlines a trimmed copy when over budget', async () => {
    const tmpdir = makeTmpdir();
    const out = tempStdout();
    const chain = fakeChain([
      { name: 'identity', emit: async () => 'y'.repeat(15000) },
    ]);

    await runSessionStartShard('identity', basePayload, {
      stdout: out.stdout,
      tmpdir,
      resolveShardImpl: fakeResolver(chain),
    });

    const text = out.read();
    assert.ok(text.length <= DEFAULT_SHARD_BUDGET.maxChars);
    const spillPath = text.match(/Read the full copy first: (\S+)\]/)?.[1];
    assert.ok(spillPath, 'truncation notice must name the spill file');
    assert.equal(fs.readFileSync(spillPath, 'utf8'), 'y'.repeat(15000));
    // Spill root is per-user for the same multi-user /tmp reason as flags.
    assert.match(spillPath, new RegExp(`^${tmpdir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/zylos-shard-spill-[^/]+/`));
  });

});

describe('runSessionStartShard (side effects)', () => {
  const chain = fakeChain([
    { name: 'identity', emit: async () => 'A' },
    { name: 'references', emit: async () => 'B' },
  ]);

  it('start-prompt waits for the chain tail flag before enqueueing', async () => {
    const tmpdir = makeTmpdir();
    const calls = [];
    setTimeout(() => writeFlag('sess-1', 'references', { tmpdir }), 50);
    const startMs = Date.now();

    await runSessionStartShard('start-prompt', { session_id: 'sess-1', source: 'startup' }, {
      stdout: tempStdout().stdout,
      tmpdir,
      linkMs: 2000,
      resolveShardImpl: fakeResolver(chain),
      actions: {
        foreground: async () => calls.push('foreground'),
        startupPrompt: async () => calls.push(['prompt', Date.now() - startMs]),
      },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'prompt');
    assert.ok(calls[0][1] >= 40, 'prompt must not fire before the chain tail flag');
  });

});


it('outer shard timeout stops a running hook before it can write a late marker', async () => {
  const tmpdir = makeTmpdir();
  const output = tempStdout();
  const started = path.join(tmpdir, 'started');
  const late = path.join(tmpdir, 'late');
  let hook;
  const chain = fakeChain([{
    name: 'slow-shard',
    emit(_payload, { signal } = {}) {
      hook = runHookProcess({
        command: process.execPath,
        args: ['--input-type=module', '-e', `
          import fs from 'node:fs';
          fs.writeFileSync(${JSON.stringify(started)}, '');
          setTimeout(() => fs.writeFileSync(${JSON.stringify(late)}, ''), 1000);
        `],
        input: '{}', timeoutMs: 3000, signal,
      });
      return hook.then(({ stdout }) => stdout);
    },
  }]);
  await runSessionStartShard('slow-shard', { session_id: 'regression' }, {
    tmpdir, stdout: output.stdout, resolveShardImpl: fakeResolver(chain),
    emitBudgetMs: 750, registerExitFlagImpl() {},
  });
  assert.match(output.read(), /timed out/);
  assert.ok(fs.existsSync(started), 'the child must have started');
  assert.equal((await hook).timedOut, true);
  assert.equal(fs.existsSync(late), false);
});
