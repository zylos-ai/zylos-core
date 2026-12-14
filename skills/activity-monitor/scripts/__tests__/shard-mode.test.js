import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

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
  it('places component hook context after the core shards', () => {
    const { chain } = buildChain({ zylosDir: makeTmpdir() });
    assert.deepEqual(
      chain.map(s => [s.name, s.chainIndex]),
      [
        ['identity', 0],
        ['custom', 1],
        ['references', 2],
        ['c4-conversations', 3],
        ['onboarding', 4],
        ['component-hooks', 5],
      ]
    );
    assert.ok(chain.every(s => s.budget.maxChars === DEFAULT_SHARD_BUDGET.maxChars));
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
    assert.deepEqual(chain.slice(CORE_SHARDS.length, -1).map(({ name, order, budget, chainIndex }) =>
      [name, order, budget, chainIndex]), [
      ['first', 11, DEFAULT_SHARD_BUDGET, 5],
      ['later', 50, { ...DEFAULT_SHARD_BUDGET, maxChars: 900 }, 6],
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
      assert.deepEqual(chain.slice(CORE_SHARDS.length, -1).map(shard => shard.name), ['accepted']);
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
    assert.deepEqual(chain.map(shard => shard.name), [...CORE_SHARDS.map(shard => shard.name), 'legacy', 'component-hooks']);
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


describe('runSessionStartShard (independent shards)', () => {
  const payload = { session_id: 'sess-ind', source: 'startup' };
  const LINK_MS = 60_000;

  // Real event-loop turns (setImmediate is not mocked) so promise chains and
  // the orchestrator's dynamic imports can settle between virtual-clock ticks.
  async function settle(predicate = () => false, maxTurns = 400) {
    for (let i = 0; i < maxTurns && !predicate(); i++) await new Promise(resolve => setImmediate(resolve));
  }

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  /**
   * Run every shard of `chain` concurrently, one simulated hook process each,
   * with in-memory completion flags: a shard's flag is written when its
   * process "exits" (its registered exit hook runs after the shard returns).
   */
  function runChain(chain, { names = chain.map(shard => shard.name), emitBudgetMs } = {}) {
    const tmpdir = makeTmpdir();
    const out = tempStdout();
    const flags = new Set();
    const waiters = new Map();
    const finished = new Map();
    const startedAt = Date.now();
    const flag = name => {
      flags.add(name);
      for (const wake of waiters.get(name) ?? []) wake();
      waiters.delete(name);
    };
    const waitForFlagImpl = (sessionId, name, { deadlineMs }) => new Promise(resolve => {
      const waitStart = Date.now();
      if (flags.has(name)) return resolve({ ok: true, waitedMs: 0 });
      const timer = setTimeout(() => resolve({ ok: false, waitedMs: Date.now() - waitStart }), deadlineMs);
      if (!waiters.has(name)) waiters.set(name, []);
      waiters.get(name).push(() => {
        clearTimeout(timer);
        resolve({ ok: true, waitedMs: Date.now() - waitStart });
      });
    });
    const runs = names.map(name => {
      let onExit = null;
      return runSessionStartShard(name, payload, {
        stdout: out.stdout,
        tmpdir,
        linkMs: LINK_MS,
        ...(emitBudgetMs ? { emitBudgetMs } : {}),
        resolveShardImpl: fakeResolver(chain),
        waitForFlagImpl,
        writeFlagImpl: (sessionId, shardName) => flag(shardName),
        registerExitFlagImpl: fn => { onExit = fn; },
      }).then(() => {
        finished.set(name, Date.now() - startedAt);
        onExit?.();
      });
    });
    return {
      out,
      finished,
      done: () => finished.size === names.length,
      all: Promise.all(runs),
      sections: () => out.read().split(/(?==== ZYLOS STARTUP CONTEXT)/).filter(Boolean),
    };
  }

  function slowChain(events, { independent, durationMs = 1000 }) {
    const slow = name => async () => {
      events.push(`${name}:start`);
      await sleep(durationMs);
      events.push(`${name}:end`);
      return name;
    };
    return fakeChain([
      { name: 'identity', emit: async () => 'I' },
      { name: 'first', independent, emit: slow('first') },
      { name: 'second', independent, emit: slow('second') },
    ]);
  }

  it('starts a declared shard\'s compute before its predecessor finishes and keeps output order', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    const events = [];
    const run = runChain(slowChain(events, { independent: true }));
    await settle(() => events.length === 2);

    // Both 1 s emitters are running while neither has finished.
    assert.deepEqual(events, ['first:start', 'second:start']);
    t.mock.timers.tick(1000);
    await settle(run.done);

    assert.deepEqual(events, ['first:start', 'second:start', 'first:end', 'second:end']);
    // Wall time is the max of the two computes (1 s), not their sum (2 s).
    assert.equal(run.finished.get('second'), 1000);
    assert.deepEqual(run.sections(), [
      '=== ZYLOS STARTUP CONTEXT [1/3] identity ===\nI\n',
      '=== ZYLOS STARTUP CONTEXT [2/3] first ===\nfirst\n',
      '=== ZYLOS STARTUP CONTEXT [3/3] second ===\nsecond\n',
    ]);
    await run.all;
  });

  it('still runs an undeclared shard strictly after its predecessor', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    const events = [];
    const run = runChain(slowChain(events, { independent: false }));
    await settle(() => events.length === 1);
    await settle();
    assert.deepEqual(events, ['first:start']);

    t.mock.timers.tick(1000);
    await settle(() => events.length === 3);
    assert.deepEqual(events, ['first:start', 'first:end', 'second:start']);
    t.mock.timers.tick(1000);
    await settle(run.done);

    assert.equal(run.finished.get('second'), 2000);
    assert.deepEqual(run.sections().map(section => section.split('\n')[1]), ['I', 'first', 'second']);
    await run.all;
  });

  for (const [label, emit, ticks] of [
    ['fails', async () => { throw new Error('emitter exploded'); }, []],
    ['times out', () => new Promise(() => {}), [5_500]],
  ]) {
    it(`gives a declared shard that ${label} today's notice, flag and order`, async t => {
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
      const outputs = [];
      for (const independent of [false, true]) {
        const chain = fakeChain([
          { name: 'identity', emit: async () => 'I' },
          { name: 'first', independent, emit },
          { name: 'second', independent, emit: async () => 'second' },
        ]);
        const run = runChain(chain);
        await settle(() => run.finished.has('identity'));
        for (const ms of ticks) {
          t.mock.timers.tick(ms);
          await settle(() => run.finished.has('first'));
        }
        await settle(run.done);
        assert.ok(run.done(), `independent=${independent}: chain must complete`);
        outputs.push(run.out.read());
        await run.all;
      }
      // Same visible result as an undeclared shard: the notice in the slot,
      // the successor not told its predecessor was missing, order intact.
      assert.equal(outputs[1], outputs[0]);
      const sections = outputs[1].split(/(?==== ZYLOS STARTUP CONTEXT)/);
      assert.equal(sections.length, 3);
      assert.match(sections[1], /^=== ZYLOS STARTUP CONTEXT \[2\/3\] first ===\n=== FIRST UNAVAILABLE ===/);
      assert.equal(sections[2], '=== ZYLOS STARTUP CONTEXT [3/3] second ===\nsecond\n');
    });
  }

  it('counts a declared shard\'s emit budget from its emit start, not from the end of the wait', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    const chain = fakeChain([
      { name: 'identity', emit: () => sleep(4_000).then(() => 'I') },
      { name: 'first', independent: true, emit: () => new Promise(() => {}) },
    ]);
    const run = runChain(chain);
    await settle();
    t.mock.timers.tick(4_000);
    await settle(() => run.finished.has('identity'));
    assert.ok(!run.finished.has('first'));

    t.mock.timers.tick(1_500);
    await settle(() => run.finished.has('first'));
    assert.equal(run.finished.get('first'), 5_500);
    assert.match(run.sections()[1], /first timed out after 5500ms/);
    await run.all;
  });

  it('counts an undeclared shard\'s emit budget from its emit start, after the wait', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    const chain = fakeChain([
      { name: 'identity', emit: () => sleep(4_000).then(() => 'I') },
      { name: 'first', emit: () => new Promise(() => {}) },
    ]);
    const run = runChain(chain);
    await settle();
    t.mock.timers.tick(4_000);
    await settle(() => run.finished.has('identity'));
    t.mock.timers.tick(5_499);
    await settle();
    assert.ok(!run.finished.has('first'), 'the wait must not count against the emit budget');

    t.mock.timers.tick(1);
    await settle(() => run.finished.has('first'));
    assert.equal(run.finished.get('first'), 9_500);
    assert.match(run.sections()[1], /first timed out after 5500ms/);
    await run.all;
  });

  it('keeps the ladder wait for a declared shard whose predecessor never becomes ready', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    const chain = fakeChain([
      { name: 'identity', emit: async () => 'I' },
      { name: 'first', independent: true, emit: async () => 'first' },
    ]);
    const run = runChain(chain, { names: ['first'] });
    await settle();
    assert.ok(!run.done(), 'a computed body must not be written before the predecessor wait ends');
    t.mock.timers.tick(LINK_MS);
    await settle(run.done);
    assert.equal(run.finished.get('first'), LINK_MS);
    assert.equal(run.out.read(),
      `=== ZYLOS STARTUP CONTEXT [2/2] first (predecessor "identity" not ready after ${LINK_MS}ms, continued) ===\nfirst\n`);
    await run.all;
  });
});

describe('independent shard declarations', () => {
  it('marks only declared package and legacy shards independent and keeps a bad value serial', () => {
    const zylosDir = makeTmpdir();
    installShardFixture(zylosDir, 'example', [
      { name: 'pkg-on', order: 10, entry: 'emitter.mjs', independent: true },
      { name: 'pkg-off', order: 11, entry: 'emitter.mjs' },
      { name: 'pkg-bad', order: 12, entry: 'emitter.mjs', independent: 'yes' },
    ]);
    writeDeclaration(zylosDir, 'legacy-on.json', { name: 'legacy-on', order: 13, emitter: 'skills/example/emitter.mjs', independent: true });
    writeDeclaration(zylosDir, 'legacy-bad.json', { name: 'legacy-bad', order: 14, emitter: 'skills/example/emitter.mjs', independent: 1 });

    const { chain, warnings } = buildChain({ zylosDir });
    assert.deepEqual(chain.map(shard => [shard.name, shard.independent === true]), [
      ...CORE_SHARDS.map(shard => [shard.name, false]),
      ['pkg-on', true],
      ['pkg-off', false],
      ['pkg-bad', false],
      ['legacy-on', true],
      ['legacy-bad', false],
      ['component-hooks', false],
    ]);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /pkg-bad|session_start_shards\[2\]: independent must be true or false/);
    assert.match(warnings[1], /legacy-bad\.json: shard "legacy-bad": independent must be true or false/);
    // An undeclared shard's approval metadata is unchanged (no new key).
    const off = loadComponentShardDeclarations({ zylosDir }).declarations.find(d => d.name === 'pkg-off');
    assert.deepEqual(Object.keys(off.hook.shard), ['name', 'order', 'budget']);
  });
});
