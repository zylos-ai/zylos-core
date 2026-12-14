import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { DEFAULT_SHARD_BUDGET } from '../shard-registry.js';
import * as orchestrator from '../session-start-orchestrator.js';
import { CHAIN_START_FILE, publishChainStart, readChainStart } from '../bootstrap-chain.js';

const { EXIT_CRITICAL_GRACE_MS, startPromptBackstopMs } = orchestrator;
const flush = () => new Promise(resolve => setImmediate(resolve));
async function advance(t, totalMs, stepMs = 50) {
  for (let elapsed = 0; elapsed < totalMs; elapsed += stepMs) {
    t.mock.timers.tick(stepMs);
    for (let i = 0; i < 5; i++) await flush();
  }
}
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bootstrap-chain-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const chainOf = length => Array.from({ length }, (_, chainIndex) => ({
  name: `shard-${chainIndex}`, chainIndex, budget: { ...DEFAULT_SHARD_BUDGET }, emit: async () => `body ${chainIndex}`,
}));
const resolverFor = chain => name => (name === 'start-prompt' || name === 'fg')
  ? { kind: 'side-effect', name, chain, warnings: [] }
  : (chain.find(entry => entry.name === name) ? { kind: 'content', shard: chain.find(entry => entry.name === name), chain, warnings: [] } : null);

test('the start-prompt shard records its window start and length before waiting for the chain tail', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 5_000 });
  t.mock.method(console, 'error', () => {});
  const dir = tempDir(t);
  const events = [];
  const chain = chainOf(24);
  const run = orchestrator.runShardProcess('start-prompt', {
    readPayload: async () => ({ session_id: 'sess-chain', source: 'startup' }),
    backstopOptions: { exit: () => events.push(['exit', Date.now()]) },
    shardOptions: {
      stdout: { fd: fs.openSync(os.devNull, 'w') },
      linkMs: 1000,
      resolveShardImpl: resolverFor(chain),
      // The tail flag arrives at +20 s; the record must already exist before that.
      waitForFlagImpl: () => new Promise(resolve => setTimeout(() => { events.push(['tail', Date.now()]); resolve({ ok: true, waitedMs: 20_000 }); }, 20_000)),
      writeFlagImpl: () => {},
      registerExitFlagImpl: () => {},
      actions: {
        foreground: async () => {},
        startupPrompt: async () => { events.push(['ready', Date.now()]); },
        chainStart: async (payload, window) => {
          events.push(['chain-start', Date.now()]);
          return publishChainStart(payload, { ...window, env: { ZYLOS_RUN_ID: 'run-chain' }, scopeReader: async () => ({ dir }) });
        },
      },
    },
  });
  await advance(t, 25_000);
  await run;
  const record = readChainStart(dir);
  assert.deepEqual(record, {
    runId: 'run-chain',
    startedAt: 5_000,
    windowMs: startPromptBackstopMs(24, { linkMs: 1000 }) + EXIT_CRITICAL_GRACE_MS,
  });
  assert.equal(record.windowMs, 30_000, '24 shards: 24 s ladder + 3 s step + 1 s margin + 2 s grace');
  const order = events.map(([name]) => name);
  assert.ok(order.indexOf('chain-start') < order.indexOf('tail'), `record before the tail wait ends; ${JSON.stringify(events)}`);
});

test('a failing chain-start record does not stop the start-prompt shard from publishing READY', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  t.mock.method(console, 'error', () => {});
  const events = [];
  const run = orchestrator.runShardProcess('start-prompt', {
    readPayload: async () => ({ session_id: 'sess-chain', source: 'startup' }),
    backstopOptions: { exit: () => events.push('exit') },
    shardOptions: {
      stdout: { fd: fs.openSync(os.devNull, 'w') },
      linkMs: 1000,
      resolveShardImpl: resolverFor(chainOf(4)),
      waitForFlagImpl: async () => ({ ok: true, waitedMs: 0 }),
      writeFlagImpl: () => {},
      registerExitFlagImpl: () => {},
      actions: {
        foreground: async () => {},
        startupPrompt: async () => { events.push('ready'); },
        chainStart: async () => { throw new Error('disk full'); },
      },
    },
  });
  await advance(t, 1_000);
  await run;
  assert.deepEqual(events.filter(name => name === 'ready'), ['ready']);
});

test('publishChainStart writes only for a startup or clear of a run, atomically, next to the ready file', async t => {
  const dir = tempDir(t);
  const scopeReader = async () => ({ dir });
  const env = { ZYLOS_RUN_ID: 'run-x' };
  assert.deepEqual(await publishChainStart({ source: 'compact', session_id: 's' }, { startedAt: 1, windowMs: 2, env, scopeReader }), { skipped: true });
  assert.deepEqual(await publishChainStart({ source: 'startup', session_id: 's' }, { startedAt: 1, windowMs: 2, env: {}, scopeReader }),
    { skipped: true, reason: 'identity_missing' });
  assert.equal(fs.existsSync(path.join(dir, CHAIN_START_FILE)), false);
  await assert.rejects(publishChainStart({ source: 'startup', session_id: 's' }, { startedAt: 1, windowMs: 0, env, scopeReader }));
  const record = await publishChainStart({ source: 'clear', session_id: 's' }, { startedAt: 1_000, windowMs: 30_000, env, scopeReader });
  assert.deepEqual(record, { runId: 'run-x', startedAt: 1_000, windowMs: 30_000 });
  assert.deepEqual(readChainStart(dir), record);
  assert.deepEqual(fs.readdirSync(dir), [CHAIN_START_FILE], 'no temporary file left behind');
});

test('readChainStart returns null for a missing or malformed record', t => {
  const dir = tempDir(t);
  assert.equal(readChainStart(dir), null);
  for (const bad of ['not json', '{}', '{"runId":"r","startedAt":1}', '{"runId":"","startedAt":1,"windowMs":2}', '{"runId":"r","startedAt":1,"windowMs":0}']) {
    fs.writeFileSync(path.join(dir, CHAIN_START_FILE), bad);
    assert.equal(readChainStart(dir), null, bad);
  }
});
