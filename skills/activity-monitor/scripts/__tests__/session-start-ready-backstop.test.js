import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { DEFAULT_SHARD_BUDGET } from '../shard-registry.js';
import * as orchestrator from '../session-start-orchestrator.js';
import { publishBootstrapReady } from '../bootstrap-ready.js';

const { installProcessBackstop } = orchestrator;
const flush = () => new Promise(resolve => setImmediate(resolve));

// Drive mocked time forward in small steps, letting promise continuations
// (and real-I/O dynamic imports) run between steps.
async function advance(t, totalMs, stepMs = 50) {
  for (let elapsed = 0; elapsed < totalMs; elapsed += stepMs) {
    t.mock.timers.tick(stepMs);
    for (let i = 0; i < 5; i++) await flush();
  }
}

function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  t.mock.method(console, 'error', () => {});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ready-backstop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const events = [];
  const at = (name) => events.push([name, Date.now()]);
  const exit = () => at('exit');
  const publishOptions = (enqueue, { identityMs = 0 } = {}) => ({
    env: { ZYLOS_RUN_ID: 'run-1' },
    scopeReader: async () => ({ dir }),
    identityReader: async () => {
      if (identityMs) await new Promise(resolve => setTimeout(resolve, identityMs));
      return { runtime: 'test' };
    },
    processReader: () => ({ runtimePid: 10 }),
    enqueue,
    write: (file, data, options) => { at('write'); fs.writeFileSync(file, data, options); },
    rename: (from, to) => { at('rename'); fs.renameSync(from, to); },
  });
  const readyFile = path.join(dir, 'current-session.json');
  return { events, at, exit, publishOptions, readyFile };
}

const index = (events, name) => events.findIndex(([event]) => event === name);
const timeOf = (events, name) => events.find(([event]) => event === name)?.[1];

function chainOf(length, { emitMs = 0, onEmitted = () => {} } = {}) {
  return Array.from({ length }, (_, chainIndex) => ({
    name: `shard-${chainIndex}`,
    chainIndex,
    budget: { ...DEFAULT_SHARD_BUDGET },
    emit: async () => {
      if (emitMs) await new Promise(resolve => setTimeout(resolve, emitMs));
      onEmitted(chainIndex);
      return `body ${chainIndex}`;
    },
  }));
}

function resolverFor(chain) {
  return (name) => {
    if (name === 'start-prompt' || name === 'fg') return { kind: 'side-effect', name, chain, warnings: [] };
    const shard = chain.find(entry => entry.name === name);
    return shard ? { kind: 'content', shard, chain, warnings: [] } : null;
  };
}

// Resolves at an absolute mocked time; never resolves when atMs is null.
const flagAt = (atMs) => () => new Promise((resolve) => {
  if (atMs == null) return;
  setTimeout(() => resolve({ ok: true, waitedMs: atMs }), Math.max(0, atMs - Date.now()));
});

const payload = { session_id: 'sess-ready', source: 'startup' };

function runShard(t, f, name, { chainLength, tailFlagAtMs, enqueueMs = 1000, identityMs = 0, emitMs = 0 }) {
  const chain = chainOf(chainLength, { emitMs, onEmitted: () => f.at('emitted') });
  const enqueue = () => new Promise(resolve => setTimeout(() => {
    f.at('control-enqueued');
    resolve({ startupControlIds: [57151] });
  }, enqueueMs));
  return orchestrator.runShardProcess(name, {
    readPayload: async () => payload,
    backstopOptions: { exit: f.exit },
    shardOptions: {
      stdout: { fd: fs.openSync(os.devNull, 'w') },
      linkMs: 1000,
      resolveShardImpl: resolverFor(chain),
      waitForFlagImpl: flagAt(tailFlagAtMs),
      writeFlagImpl: () => {},
      registerExitFlagImpl: () => {},
      actions: {
        foreground: async () => {},
        startupPrompt: p => publishBootstrapReady(p, f.publishOptions(enqueue, { identityMs })),
      },
    },
  });
}

test('start-prompt shard publishes READY when the chain tail finishes just past the old 17 s budget', async (t) => {
  const f = setup(t);
  // 16 declared shards: tail flag at 16.5 s, the pane identity read takes
  // 0.6 s (readBootstrapIdentity queries tmux) and enqueue 1 s -> READY at
  // 18.1 s. The old fixed 17 s backstop fires before publication even starts.
  const run = runShard(t, f, 'start-prompt', { chainLength: 16, tailFlagAtMs: 16_500, identityMs: 600 });
  await advance(t, 25_000);
  await run;

  assert.ok(index(f.events, 'control-enqueued') >= 0, 'startup control row was enqueued');
  assert.ok(index(f.events, 'rename') >= 0, `ready file must be published; events=${JSON.stringify(f.events)}`);
  const exitAt = index(f.events, 'exit');
  assert.ok(exitAt === -1 || exitAt > index(f.events, 'rename'),
    `backstop exit must not precede the ready file; events=${JSON.stringify(f.events)}`);
  assert.equal(JSON.parse(fs.readFileSync(f.readyFile)).startupControlIds[0], 57151);
});

test('a backstop firing after the control row exists but before the ready write still lets the write land first', async (t) => {
  const f = setup(t);
  const backstop = installProcessBackstop({ totalBudgetMs: 17_000, exit: f.exit });
  t.after(() => backstop.clear?.());
  await advance(t, 16_000);
  // The control row is committed at 16.5 s, but enqueue only resolves at
  // 17.5 s (e.g. the c4-control child is still exiting) - after the backstop.
  const enqueue = () => new Promise((resolve) => {
    setTimeout(() => f.at('control-row-committed'), 500);
    setTimeout(() => resolve({ startupControlIds: [57151] }), 1500);
  });
  const publish = publishBootstrapReady(payload, f.publishOptions(enqueue));
  await advance(t, 6_000);
  await publish;

  assert.ok(index(f.events, 'rename') >= 0, 'ready file written');
  assert.ok(index(f.events, 'exit') > index(f.events, 'rename'),
    `exit must wait for the in-flight ready write; events=${JSON.stringify(f.events)}`);
  assert.equal(timeOf(f.events, 'exit'), timeOf(f.events, 'rename'), `exit follows the settled publication immediately; events=${JSON.stringify(f.events)}`);
});

test('the in-flight deferral is bounded by the grace period', async (t) => {
  const f = setup(t);
  installProcessBackstop({ totalBudgetMs: 17_000, exit: f.exit, inFlight: () => new Promise(() => {}) });
  await advance(t, 25_000);
  assert.equal(orchestrator.EXIT_CRITICAL_GRACE_MS, 2_000);
  assert.deepEqual(f.events, [['exit', 19_000]]);
});

test('control: an early content shard keeps the 17 s floor', async (t) => {
  const f = setup(t);
  // Position 10: ladder 10 s + emit 5.5 s + margin 1 s = 16.5 s, below the floor.
  // Its predecessor flag never arrives: only the backstop ends it.
  runShard(t, f, 'shard-10', { chainLength: 16, tailFlagAtMs: null });
  await advance(t, 25_000);
  assert.deepEqual(f.events, [['exit', 17_000]]);
});

test('a tail content shard is backstopped at its ladder deadline + emit budget + margin', async (t) => {
  const f = setup(t);
  runShard(t, f, 'shard-15', { chainLength: 16, tailFlagAtMs: null });
  await advance(t, 30_000);
  assert.deepEqual(f.events, [['exit', 15 * 1000 + 5_500 + 1_000]]);
  assert.equal(orchestrator.legacyContentShardBackstopMs(15, { linkMs: 1000 }), 21_500);
  assert.equal(orchestrator.legacyContentShardBackstopMs(12, { linkMs: 1000 }), 18_500);
  assert.equal(orchestrator.legacyContentShardBackstopMs(10, { linkMs: 1000 }), 17_000);
});

test('a content shard at position 13 whose predecessor speaks at 13 s finishes a 5 s emit instead of being killed at 17 s', async (t) => {
  const f = setup(t);
  const run = runShard(t, f, 'shard-13', { chainLength: 16, tailFlagAtMs: 13_000, emitMs: 5_000 });
  await advance(t, 19_000);
  await run;
  assert.deepEqual(f.events, [['emitted', 18_000]], 'emits at 18 s with no backstop exit before it');
});

test('control: a start-prompt shard with a short chain keeps the 17 s backstop', async (t) => {
  const f = setup(t);
  runShard(t, f, 'start-prompt', { chainLength: 2, tailFlagAtMs: null });
  await advance(t, 25_000);
  assert.deepEqual(f.events, [['exit', 17_000]]);
});

test('control: a start-prompt shard with a short chain publishes right after its tail flag', async (t) => {
  const g = setup(t);
  const run = runShard(t, g, 'start-prompt', { chainLength: 2, tailFlagAtMs: 300 });
  await advance(t, 3_000);
  await run;
  assert.deepEqual(g.events.map(([event]) => event), ['control-enqueued', 'write', 'rename']);
  assert.equal(timeOf(g.events, 'rename'), 1_300);
});

test('a start-prompt shard with a long chain is backstopped at ladder + step budget + margin', async (t) => {
  const f = setup(t);
  runShard(t, f, 'start-prompt', { chainLength: 16, tailFlagAtMs: null });
  await advance(t, 30_000);
  assert.deepEqual(f.events, [['exit', 16 * 1000 + 3_000 + 1_000]]);
  assert.equal(orchestrator.startPromptBackstopMs(16, { linkMs: 1000, legacy: true }), 20_000);
  assert.equal(orchestrator.startPromptBackstopMs(2, { linkMs: 1000, legacy: true }), 17_000);
});
