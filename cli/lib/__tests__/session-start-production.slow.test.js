// covers: cli/lib/session-start-hooks.js cli/lib/sync-runtime-hooks.js cli/lib/runtime/codex/hooks.js skills/activity-monitor/scripts skills/comm-bridge/scripts cli/lib/__tests__/fixtures/session-start-hook-preload.mjs cli/lib/__tests__/fixtures/session-start-hook-loader.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { desiredSessionStartHooks } from '../sync-runtime-hooks.js';
import { coreSessionStartHooks } from '../runtime/codex/hooks.js';
import { buildChain, withinBudget } from '../../../skills/activity-monitor/scripts/shard-registry.js';
import { shardSpillPath } from '../../../skills/activity-monitor/scripts/session-start-orchestrator.js';
import { DEFAULT_T_LINK_MS, flagPath, flagRoot, sessionFlagDir, sweepStaleFlags } from '../../../skills/activity-monitor/scripts/shard-sequencer.js';
import { contentShardBackstopMs, contentShardDeadlinesMs, readyWindowMs, STARTUP_FIXED_BOUNDARIES } from '../../../skills/activity-monitor/scripts/startup-clock.js';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const preload = new URL('./fixtures/session-start-hook-preload.mjs', import.meta.url).href;
const longBody = '字'.repeat(900);
const sessionId = 'fixture-session';
const claudeHooks = zylosDir => desiredSessionStartHooks({ zylosDir, existsSync: () => false });

function fixture(t, getHooks, { declarationsCount = 6 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shard-production-'));
  const controller = new AbortController();
  const signal = AbortSignal.any([t.signal, controller.signal]);
  const activeHooks = new Set();
  t.after(async () => {
    controller.abort();
    await Promise.all(activeHooks);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const skills = path.join(root, '.claude', 'skills');
  const scripts = path.join(skills, 'activity-monitor', 'scripts');
  fs.mkdirSync(scripts, { recursive: true });
  fs.cpSync(path.join(repo, 'skills/activity-monitor/scripts'), scripts, {
    recursive: true, filter: source => path.basename(source) !== '__tests__',
  });
  fs.symlinkSync(path.join(repo, 'skills/comm-bridge'), path.join(skills, 'comm-bridge'));
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');

  const declarations = path.join(root, '.zylos', 'shards.d');
  fs.mkdirSync(declarations, { recursive: true });
  const declare = (name, order) => fs.writeFileSync(path.join(declarations, `${name}.json`), JSON.stringify({
    name, order, emitter: 'skills/fixture/emitter.mjs',
    ...(name === 'fixture-0' ? { budget: { maxChars: 550, maxTokens: 250 } } : {}),
  }));
  for (let index = 0; index < declarationsCount; index++) declare(`fixture-${index}`, 10 + index);
  const { chain } = buildChain({ zylosDir: root });
  assert.equal(chain.length, declarationsCount + 6);
  const commands = getHooks(root).map(({ command }) => command);
  const hooks = new Map(commands.map(command => [command.match(/ --shard (\S+)$/)[1], command]));
  assert.deepEqual([...hooks.keys()], [...chain.map(({ name }) => name), 'fg', 'start-prompt']);

  const producer = chain.at(-1).name;
  const calls = path.join(root, 'emitter-calls');
  const ready = path.join(root, 'current-session.json');

  async function run({
    slow = false, noProducer = false, source = 'startup', linkMs = 1000, skipped = [],
    lateShard, lateMs = 0, lateAfterShard, producerInputDelayMs = 0, killProducer = false,
    slowWrite = '', slowWriteMs = 0, waitForExitBeforeWrite = '', identityWriteAfterReferencesStartMs = 0,
    stallBeforeOutput = '', stallAfterOutput = '',
    payload = {}, waitForRegistration = false, loadMs = 0, slowExit = '', slowExitAfterFlag = '', slowExitMs = 0,
  } = {}) {
    fs.writeFileSync(calls, '');
    const stdinMarker = producerInputDelayMs ? path.join(root, `producer-stdin-${randomUUID()}`) : '';
    const exitMarkers = waitForExitBeforeWrite ? fs.mkdtempSync(path.join(root, 'hook-exits-')) : '';
    const referencesStartMarker = identityWriteAfterReferencesStartMs
      ? path.join(root, `references-start-${randomUUID()}`) : '';
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('ZYLOS_'))),
      HOME: root, ZYLOS_DIR: root, ZYLOS_PACKAGE_ROOT: repo, ZYLOS_RUN_ID: 'test-run', TMPDIR: root,
      FIXTURE_LINK_MS: String(linkMs), FIXTURE_CALLS: calls,
      FIXTURE_PRODUCER_STDIN_MARKER: stdinMarker, FIXTURE_PRODUCER: producer,
      FIXTURE_SLOW_WRITE: slowWrite, FIXTURE_SLOW_WRITE_MS: String(slowWriteMs),
      FIXTURE_REFERENCES_START_MARKER: referencesStartMarker,
      FIXTURE_IDENTITY_WRITE_MARKER: exitMarkers ? path.join(exitMarkers, waitForExitBeforeWrite) : referencesStartMarker,
      FIXTURE_IDENTITY_WRITE_AFTER_MARKER_MS: String(exitMarkers ? 500 : identityWriteAfterReferencesStartMs),
      FIXTURE_STALL_BEFORE_OUTPUT: stallBeforeOutput, FIXTURE_STALL_AFTER_OUTPUT: stallAfterOutput,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${preload}`].filter(Boolean).join(' '),
      FIXTURE_HOOK_SCRIPTS: scripts, FIXTURE_SLOW_EXIT_AFTER_FLAG: slowExitAfterFlag,
      FIXTURE_LOAD_MS: String(loadMs), FIXTURE_SLOW_EXIT: slowExit, FIXTURE_SLOW_EXIT_MS: String(slowExitMs),
    };
    const start = Date.now();
    const closeOrder = [];
    let releaseLateShard;
    const lateShardReady = lateAfterShard ? new Promise(resolve => { releaseLateShard = resolve; }) : null;
    const requestPath = name => path.join(sessionFlagDir(sessionId, { tmpdir: root }), 'results', `${source}-${name}.request`);
    const launch = ([name, command]) => new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const child = spawn(command, {
        shell: true, env, stdio: ['pipe', 'pipe', 'pipe'],
        timeout: readyWindowMs(chain.length) + 5000, signal, killSignal: 'SIGKILL',
      });
      const closed = new Promise(done => child.once('close', done));
      activeHooks.add(closed);
      closed.then(() => activeHooks.delete(closed));
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      child.on('error', reject);
      const kill = killProducer && name === producer;
      const killTimer = kill ? setTimeout(() => child.kill('SIGKILL'), 250) : null;
      child.on('close', (code, signal) => {
        clearTimeout(killTimer);
        if (kill && signal === 'SIGKILL') resolve({ name, stdout, stderr, elapsedMs: Date.now() - start });
        else if (code !== 0) reject(new Error(`${name} hook exited ${code ?? signal}: ${stderr}`));
        else {
          if (exitMarkers) fs.writeFileSync(path.join(exitMarkers, name), '');
          closeOrder.push(name);
          if (name === lateAfterShard) releaseLateShard();
          resolve({ name, stdout, stderr, elapsedMs: Date.now() - start });
        }
      });
      child.stdin.on('error', reject);
      const sendPayload = () => {
        if (!child.stdin.destroyed) child.stdin.end(JSON.stringify({
          hook_event_name: 'SessionStart', source, session_id: sessionId, slow, ...payload,
        }));
      };
      if (name === producer && producerInputDelayMs) {
        const sendLatePayload = async () => {
          const markerDeadline = Date.now() + 5000;
          while (!fs.existsSync(stdinMarker) && Date.now() < markerDeadline && !child.stdin.destroyed) {
            await sleep(10, null, { signal });
          }
          assert.ok(fs.existsSync(stdinMarker), 'producer began reading stdin');
          await sleep(producerInputDelayMs, null, { signal });
          sendPayload();
        };
        sendLatePayload().catch(reject);
      } else {
        sendPayload();
      }
    });
    const results = await Promise.all([...hooks]
      .filter(([name]) => !skipped.includes(name) && (!noProducer || name !== producer))
      .map(async entry => {
        if (waitForRegistration && entry[0] === producer) {
          const request = requestPath('identity');
          while (!fs.existsSync(request) && Date.now() - start < 2500) await sleep(10, null, { signal });
          assert.ok(fs.existsSync(request), 'consumer registered before the producer was launched');
        }
        if (entry[0] === lateShard) {
          if (lateShardReady) await lateShardReady;
          if (lateMs) await sleep(lateMs, null, { signal });
        }
        return launch(entry);
      }));
    return {
      start, closeOrder, requestPath, results: Object.fromEntries(results.map(result => [result.name, result])),
      calls: fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean),
      ready: source === 'compact' ? null : JSON.parse(fs.readFileSync(ready, 'utf8')),
      spill: shardSpillPath(sessionId, 'fixture-0', { tmpdir: root }),
    };
  }
  return { chain, declare, declarations, root, run };
}

for (const [runtime, getHooks] of [
  ['Claude', claudeHooks],
  ['Codex', coreSessionStartHooks],
]) {
  describe(`${runtime} generated SessionStart hooks`, () => {
    it('limits a slow emitter and publishes READY after the batch within the derived window', { timeout: 25_000 }, async t => {
      const { chain, root, run } = fixture(t, getHooks);
      const { start, results, calls, ready } = await run({ slow: true });
      const timing = fs.readFileSync(path.join(root, 'activity-monitor', 'hook-timing.log'), 'utf8');
      for (const [index, name] of ['identity', 'references', 'custom'].entries()) {
        assert.match(results[name].stdout, new RegExp(`\\[${index + 1}/12\\] ${name}`));
        if (name === 'identity') assert.match(results[name].stdout, /IDENTITY UNAVAILABLE/);
        else assert.match(results[name].stdout, new RegExp(`body for ${name}`));
      }
      for (const { name } of chain) {
        assert.match(timing, new RegExp(`hook=session-start-orchestrator:shard-${name}:.*:gate=exit(?=[: ])`));
      }
      assert.match(results['c4-conversations'].stdout, /body for c4-conversations/);
      assert.deepEqual(calls, computeOrder(chain));
      assert.equal(ready.sessionId, 'fixture-session');
      assert.equal(ready.runId, 'test-run');
      assert.ok(ready.ts >= start && ready.ts - start < readyWindowMs(chain.length));
      const tailFlag = fs.statSync(flagPath(sessionId, 'onboarding', { tmpdir: root }));
      assert.ok(Math.floor(tailFlag.mtimeMs) <= ready.ts, 'tail delivered before READY');
    });

    it('keeps configured slots and spill bytes and never uses an old result or a local emitter', { timeout: 25_000 }, async t => {
      const { chain, declare, declarations, root, run } = fixture(t, getHooks);
      fs.rmSync(path.join(declarations, 'fixture-1.json'));
      declare('new-shard', 25);
      const first = await run({ source: 'compact', linkMs: 100 });
      assert.match(first.results['fixture-1'].stdout, /\[5\/12\].*fixture-1/);
      assert.match(first.results['fixture-1'].stdout, /FIXTURE-1 UNAVAILABLE/);
      assert.deepEqual(first.calls, computeOrder(chain).filter(name => name !== 'fixture-1'));
      assert.ok(withinBudget(first.results['fixture-0'].stdout, chain.find(({ name }) => name === 'fixture-0').budget));
      assert.equal(fs.readFileSync(first.spill, 'utf8'), longBody);
      assert.match(first.results['fixture-0'].stdout, /shard output truncated/);
      assert.ok(first.results['fixture-0'].stdout.includes(`Read the full copy first: ${first.spill}]`));
      assert.equal(fs.existsSync(shardSpillPath(null, 'fixture-0', { tmpdir: root })), false);
      const second = await run({ source: 'compact', noProducer: true, linkMs: 100 });
      assert.deepEqual(second.calls, []);
      for (const { name, chainIndex } of chain.slice(0, -1)) {
        assert.match(second.results[name].stdout, new RegExp(`\\[${chainIndex + 1}/12\\] ${name}`));
        assert.match(second.results[name].stdout, new RegExp(`${name.toUpperCase()} UNAVAILABLE`));
      }
    });
  });
}


describe('SessionStart producer fallback and cleanup', () => {
  it('repairs an owned group-writable flag root and keeps using the producer', { timeout: 12_000 }, async t => {
    const { chain, root, run } = fixture(t, claudeHooks);
    const flags = flagRoot({ tmpdir: root });
    fs.mkdirSync(flags);
    fs.chmodSync(flags, 0o775);
    const { results, calls } = await run({ source: 'compact' });
    assert.match(results.identity.stdout, /body for identity/);
    assert.deepEqual(calls, computeOrder(chain));
    assert.equal(fs.statSync(flags).mode & 0o777, 0o700);
  });

  it('keeps registered consumers when a seven-hour-old session compacts', { timeout: 22_000 }, async t => {
    const { root, run } = fixture(t, claudeHooks);
    const session = sessionFlagDir(sessionId, { tmpdir: root });
    fs.mkdirSync(flagRoot({ tmpdir: root }), { mode: 0o700 });
    fs.mkdirSync(session, { mode: 0o700 });
    fs.mkdirSync(path.join(session, 'results'), { mode: 0o700 });
    const old = new Date(Date.now() - 7 * 60 * 60 * 1000);
    fs.utimesSync(session, old, old);
    const { results } = await run({ source: 'compact', waitForRegistration: true });
    assert.match(results.identity.stdout, /body for identity/);
    assert.match(results.custom.stdout, /body for custom/);
    assert.ok(fs.statSync(session).mtimeMs > old.getTime());
  });

  it('emits each configured section locally for an empty payload', { timeout: 12_000 }, async t => {
    const { chain, run } = fixture(t, claudeHooks);
    const { results, calls } = await run({ source: 'compact', payload: {
      hook_event_name: undefined, source: undefined, session_id: undefined, slow: undefined,
    } });
    assert.deepEqual(calls.sort(), chain.map(({ name }) => name).sort());
    assert.match(results.identity.stdout, /\[1\/12\] identity ===\nbody for identity/);
    assert.match(results.custom.stdout, /\[3\/12\] custom ===\nbody for custom/);
  });

  it('exits the tail before READY when a late consumer never registers', { timeout: 33_000 }, async t => {
    const { root, run } = fixture(t, claudeHooks);
    const { ready, results } = await run({ linkMs: 300, skipped: ['fixture-5'] });
    assert.match(results.onboarding.stdout, /body for onboarding/);
    const tailFlag = fs.statSync(flagPath(sessionId, 'onboarding', { tmpdir: root }));
    assert.ok(Math.floor(tailFlag.mtimeMs) <= ready.ts, 'tail delivered before READY');
  });

  it('lets a slow predecessor finish before injecting its successor', { timeout: 12_000 }, async t => {
    const { run } = fixture(t, claudeHooks);
    const { results, closeOrder } = await run({ source: 'compact', payload: { identityDelay: 1800 } });
    assert.match(results.identity.stdout, /body for identity/);
    assert.match(results.custom.stdout, /\[3\/12\] custom ===\nbody for custom/);
    assert.ok(closeOrder.indexOf('identity') < closeOrder.indexOf('custom'), 'identity exited ahead of custom');
  });

  it('exits the tail and publishes its flag even if a timed-out emitter leaves a timer', { timeout: 27_000 }, async t => {
    const { root, run } = fixture(t, claudeHooks);
    const { ready, results } = await run({ payload: { lingeringEmitter: true } });
    assert.match(results.identity.stdout, /IDENTITY UNAVAILABLE/);
    assert.match(results.onboarding.stdout, /body for onboarding/);
    const tailFlag = fs.statSync(flagPath(sessionId, 'onboarding', { tmpdir: root }));
    assert.ok(Math.floor(tailFlag.mtimeMs) <= ready.ts, 'tail exited before READY');
  });
});


describe('SessionStart slot ordering under slow hook loading', () => {
  it('retains all ten slots in order after six seconds of hook loading', { timeout: 20_000 }, async t => {
    const { chain, root, run } = fixture(t, claudeHooks, { declarationsCount: 4 });
    const { closeOrder, results, ready } = await run({ loadMs: 6000 });
    assertContentOrder(chain, closeOrder);
    assert.match(results.identity.stdout, /\[1\/10\] identity ===\nbody for identity/);
    assert.doesNotMatch(results.identity.stdout, /UNAVAILABLE/);
    assert.match(results.onboarding.stdout, /\[10\/10\] onboarding ===\nbody for onboarding/);
    for (const { name, chainIndex } of chain) {
      const header = results[name].stdout.split('\n', 1)[0];
      assert.equal(header, `=== ZYLOS STARTUP CONTEXT [${chainIndex + 1}/10] ${name} ===`);
    }
    const tailFlag = fs.statSync(flagPath(sessionId, 'onboarding', { tmpdir: root }));
    assert.ok(Math.floor(tailFlag.mtimeMs) <= ready.ts, 'tail delivered before READY');
  });

  const missingConsumerChainLength = 12;
  const missingConsumerLinkMs = 300;
  const tailGateMs = contentShardDeadlinesMs(missingConsumerChainLength, missingConsumerChainLength - 1, {
    linkMs: missingConsumerLinkMs,
    fixedBoundaries: 4,
  }).gateMs;
  it('waits for a registered tail predecessor when an earlier consumer is absent', { timeout: tailGateMs + 5000 }, async t => {
    const { chain, run } = fixture(t, claudeHooks);
    assert.equal(chain.length, missingConsumerChainLength);
    const { results, closeOrder } = await run({
      source: 'compact', linkMs: missingConsumerLinkMs, skipped: ['identity'], slowExit: 'fixture-5', slowExitMs: 500,
    });
    assert.match(results.onboarding.stdout, /\[12\/12\] onboarding ===\nbody for onboarding/);
    assert.ok(closeOrder.indexOf('fixture-5') < closeOrder.indexOf('c4-conversations'));
  });
});


function assertContentOrder(chain, closeOrder, { missing } = {}) {
  const order = closeOrder.filter(name => name !== 'fg' && name !== 'start-prompt' && name !== missing);
  const prefix = ['identity', 'references'].filter(name => name !== missing);
  assert.deepEqual(order.slice(0, prefix.length), prefix);
  assert.deepEqual(order.slice(-2), ['c4-conversations', 'onboarding']);
  assert.deepEqual(order.slice(prefix.length, -2).sort(), chain.slice(2, -2).map(({ name }) => name).sort());
}

function computeOrder(chain) {
  return [...chain.slice(0, 2), ...chain.slice(-2), ...chain.slice(2, -2)].map(({ name }) => name);
}

describe('SessionStart output ordering', () => {
  it('lets middle shards overtake a slow middle shard and waits for all of them before c4', { timeout: 15_000 }, async t => {
    const { chain, run } = fixture(t, claudeHooks, { declarationsCount: 4 });
    const { closeOrder } = await run({ source: 'compact', slowWrite: 'custom', slowWriteMs: 2000 });
    assert.ok(closeOrder.indexOf('fixture-0') < closeOrder.indexOf('custom'));
    assertContentOrder(chain, closeOrder);
  });

  it('waits for a predecessor with two seconds of work after stdout', { timeout: 15_000 }, async t => {
    const { chain, root, run } = fixture(t, claudeHooks, { declarationsCount: 4 });
    const { results, closeOrder } = await run({
      source: 'compact', slowExitAfterFlag: 'identity', slowExitMs: 2000,
    });
    assert.match(results.identity.stdout, /body for identity/);
    assert.match(results.references.stdout, /body for references/);
    assertContentOrder(chain, closeOrder);
    const timing = fs.readFileSync(path.join(root, 'activity-monitor', 'hook-timing.log'), 'utf8');
    assert.match(timing, /hook=session-start-orchestrator:shard-references:.*:gate=exit /);
  });

  it('waits for the references backstop before injecting the middle shards', { timeout: 29_000 }, async t => {
    const { chain, root, run } = fixture(t, claudeHooks, { declarationsCount: 4 });
    const { results, closeOrder } = await run({ source: 'compact', stallBeforeOutput: 'references' });
    assert.equal(results.references.stdout, '');
    assert.match(results.references.stderr, /total budget .* exceeded; exiting/);
    assert.ok(closeOrder.indexOf('references') < closeOrder.indexOf('custom'));
    assertContentOrder(chain, closeOrder.filter(name => results[name].stdout), { missing: 'references' });
    const timing = fs.readFileSync(path.join(root, 'activity-monitor', 'hook-timing.log'), 'utf8');
    for (const { name } of chain.slice(2, -2)) {
      assert.match(timing, new RegExp(`hook=session-start-orchestrator:shard-${name}:.*:gate=exit(?=[: ])`));
    }
  });

  it('waits for the identity backstop when identity stalls after stdout', { timeout: 29_000 }, async t => {
    const { chain, root, run } = fixture(t, claudeHooks, { declarationsCount: 4 });
    const { results, closeOrder } = await run({ source: 'compact', stallAfterOutput: 'identity' });
    assert.match(results.identity.stdout, /body for identity/);
    assert.match(results.identity.stderr, /total budget .* exceeded; exiting/);
    assertContentOrder(chain, closeOrder);
    const timing = fs.readFileSync(path.join(root, 'activity-monitor', 'hook-timing.log'), 'utf8');
    assert.match(timing, /hook=session-start-orchestrator:shard-references:.*:gate=exit /);
  });

  it('waits past G for a registered predecessor that started late', { timeout: 29_000 }, async t => {
    const { chain, root, run } = fixture(t, claudeHooks, { declarationsCount: 4 });
    const { gateMs } = contentShardDeadlinesMs(chain.length, 1, { fixedBoundaries: 1 });
    const { results, closeOrder } = await run({
      source: 'compact', lateShard: 'identity', lateMs: 3000,
      identityWriteAfterReferencesStartMs: gateMs + 400,
    });
    assert.match(results.identity.stdout, /body for identity/);
    assert.match(results.references.stdout, /body for references/);
    assertContentOrder(chain, closeOrder);
    const timing = fs.readFileSync(path.join(root, 'activity-monitor', 'hook-timing.log'), 'utf8');
    const referencesTiming = timing.match(/hook=session-start-orchestrator:shard-references:[^\n]*:gate=exit duration=(\d+)ms/);
    assert.ok(referencesTiming, 'references exited through its predecessor gate');
    assert.ok(Number(referencesTiming[1]) > gateMs, `references duration ${referencesTiming[1]}ms must exceed G (${gateMs}ms)`);
  });

  it('omits the successor if a late registered predecessor outlives its backstop', { timeout: 29_000 }, async t => {
    const { chain, run } = fixture(t, claudeHooks, { declarationsCount: 4 });
    const linkMs = DEFAULT_T_LINK_MS;
    const backstopMs = name => {
      const { predecessors, fixedBoundaries } = chain.find(shard => shard.name === name);
      return contentShardBackstopMs(chain.length, predecessors.length, { linkMs, fixedBoundaries });
    };
    const identityBackstop = backstopMs('identity');
    const referencesBackstop = backstopMs('references');
    const middleBackstop = backstopMs('custom');
    // Let references time out before identity exits, with time for the middle shards to deliver.
    const lateMs = (referencesBackstop + middleBackstop) / 2 - identityBackstop;
    const { results, closeOrder } = await run({
      source: 'compact', linkMs, lateShard: 'identity', lateMs, stallBeforeOutput: 'identity',
    });
    assert.equal(results.references.stdout, '');
    assert.equal(results.identity.stdout, '');
    assert.match(results.references.stderr, /shard=references gate=backstop:identity/);
    assert.ok(closeOrder.indexOf('references') < closeOrder.indexOf('identity'));
    const injected = closeOrder.filter(name => results[name].stdout);
    assert.deepEqual(injected.slice(-2), ['c4-conversations', 'onboarding']);
    assert.deepEqual(injected.slice(0, -2).sort(), chain.slice(2, -2).map(({ name }) => name).sort());
  });

  it('keeps the middle shards behind identity when references reaches its backstop first', { timeout: 29_000 }, async t => {
    const { chain, run } = fixture(t, claudeHooks, { declarationsCount: 4 });
    const { results, closeOrder } = await run({
      source: 'compact', lateShard: 'identity', lateMs: 3000, waitForExitBeforeWrite: 'references',
    });
    assert.equal(results.references.stdout, '');
    assert.match(results.references.stderr, /shard=references gate=backstop:identity/);
    assert.match(results.identity.stdout, /body for identity/);
    assert.ok(closeOrder.indexOf('references') < closeOrder.indexOf('identity'));
    assertContentOrder(chain, closeOrder, { missing: 'references' });
  });

  const unregisteredPredecessorChainLength = 10;
  const unregisteredPredecessorTailGateMs = contentShardDeadlinesMs(
    unregisteredPredecessorChainLength, unregisteredPredecessorChainLength - 1,
    { fixedBoundaries: STARTUP_FIXED_BOUNDARIES },
  ).gateMs;
  it('releases at G and logs a predecessor that never registers', { timeout: unregisteredPredecessorTailGateMs + 5000 }, async t => {
    const { chain, root, run } = fixture(t, claudeHooks, {
      declarationsCount: unregisteredPredecessorChainLength - 6,
    });
    assert.equal(chain.length, unregisteredPredecessorChainLength);
    const { results, closeOrder } = await run({ source: 'compact', skipped: ['identity'] });
    const gate = contentShardDeadlinesMs(chain.length, 1, { fixedBoundaries: 1 }).gateMs;
    assert.ok(results.references.elapsedMs >= gate - 25);
    assert.match(results.references.stdout, /body for references/);
    assertContentOrder(chain, closeOrder, { missing: 'identity' });
    const timing = fs.readFileSync(path.join(root, 'activity-monitor', 'hook-timing.log'), 'utf8');
    assert.match(timing, /hook=session-start-orchestrator:shard-references:.*:gate=cap:identity:unregistered /);
  });

  it('keeps references in a six-shard chain after identity reaches its backstop', { timeout: 25_000 }, async t => {
    const { chain, run } = fixture(t, claudeHooks, { declarationsCount: 0 });
    const { results, closeOrder } = await run({ source: 'compact', stallBeforeOutput: 'identity' });
    assert.equal(results.identity.stdout, '');
    assert.match(results.identity.stderr, /total budget 17000ms exceeded; exiting/);
    assert.match(results.references.stdout, /body for references/);
    assert.ok(closeOrder.indexOf('identity') < closeOrder.indexOf('references'));
    assertContentOrder(chain, closeOrder, { missing: 'identity' });
  });

});

describe('SessionStart batch production', () => {
  it('publishes every section after blocking work even when a consumer starts late', { timeout: 17_000 }, async t => {
    const { chain, run } = fixture(t, claudeHooks, { declarationsCount: 4 });
    const { results, closeOrder } = await run({
      source: 'compact', lateShard: 'identity', lateMs: 2000,
      payload: { identityDelay: 900, blockShard: 'custom', blockMs: 4850 },
    });
    for (const { name } of chain) assert.doesNotMatch(results[name].stdout, /UNAVAILABLE/);
    assertContentOrder(chain, closeOrder);
  });

  it('hands off a completed result to a consumer that registers after the batch', { timeout: 12_000 }, async t => {
    const { chain, run } = fixture(t, claudeHooks, { declarationsCount: 4 });
    const { results, closeOrder } = await run({ source: 'compact', lateShard: 'identity', lateMs: 1500 });
    assert.match(results.identity.stdout, /body for identity/);
    assertContentOrder(chain, closeOrder);
  });

  it('skips a fresh request for an exited process and delivers to the late replacement', { timeout: 20_000 }, async t => {
    const { root, run } = fixture(t, claudeHooks, { declarationsCount: 4 });
    const exited = spawnSync(process.execPath, ['-e', ''], { timeout: 2000 });
    assert.equal(exited.status, 0);
    assert.throws(() => process.kill(exited.pid, 0), { code: 'ESRCH' });

    const directory = path.join(sessionFlagDir(sessionId, { tmpdir: root }), 'results');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const receipt = randomUUID();
    fs.writeFileSync(path.join(directory, 'startup-identity.request'), JSON.stringify({
      pid: exited.pid, start: null, receipt,
    }));
    // References can exit only after the batch has been published. Its gate
    // sees the old identity registration and lets references finish.
    const { results, requestPath } = await run({
      linkMs: 100, lateShard: 'identity', lateAfterShard: 'references',
      slowExit: 'fixture-3', slowExitMs: 3000,
    });
    assert.match(results.custom.stdout, /body for custom/);
    assert.match(results.identity.stdout, /body for identity/);
    assert.notEqual(JSON.parse(fs.readFileSync(requestPath('identity'), 'utf8')).receipt, receipt);
    assert.equal(fs.existsSync(path.join(directory, `${receipt}.json`)), false);
  });

  it('accepts a late producer payload and delivers every section in order', { timeout: 15_000 }, async t => {
    const { chain, run } = fixture(t, claudeHooks, { declarationsCount: 4 });
    const { results, closeOrder } = await run({ source: 'compact', producerInputDelayMs: 1500 });
    for (const { name } of chain) assert.doesNotMatch(results[name].stdout, /UNAVAILABLE/);
    assertContentOrder(chain, closeOrder);
  });

  it('keeps all earlier content and exits in order when a middle shard runs out of compute time', { timeout: 15_000 }, async t => {
    const { chain, run } = fixture(t, claudeHooks, { declarationsCount: 4 });
    const linkMs = 100;
    const { computeMs } = contentShardDeadlinesMs(chain.length, chain.length - 1, { linkMs });
    const firstDelay = Math.max(1000, computeMs - 2000);
    const { results, closeOrder } = await run({
      source: 'compact', linkMs,
      payload: { identityDelay: firstDelay, delayShard: 'component-hooks', delayMs: 2600 },
    });
    for (const { name } of chain.filter(({ name }) => name !== 'component-hooks')) {
      assert.doesNotMatch(results[name].stdout, /UNAVAILABLE/);
    }
    assert.match(results['component-hooks'].stdout, /COMPONENT-HOOKS UNAVAILABLE/);
    assert.ok(results.identity.elapsedMs >= computeMs - 50, 'identity waits for batch completion');
    assertContentOrder(chain, closeOrder);
  });

  it('computes c4 and onboarding before a component exhausts the compute budget', { timeout: 20_000 }, async t => {
    const { chain, run } = fixture(t, claudeHooks, { declarationsCount: 4 });
    const { results, calls, closeOrder } = await run({
      source: 'compact', linkMs: 100,
      payload: { identityDelay: 1250, delayShard: 'fixture-0', delayMs: 6000 },
    });
    assert.deepEqual(calls.slice(0, 4), ['identity', 'references', 'c4-conversations', 'onboarding']);
    assert.match(results['fixture-0'].stdout, /FIXTURE-0 UNAVAILABLE/);
    assert.match(results['c4-conversations'].stdout, /body for c4-conversations/);
    assert.match(results.onboarding.stdout, /body for onboarding/);
    assertContentOrder(chain, closeOrder);
  });

  it('uses the shared result deadline when the producer is killed', { timeout: 24_000 }, async t => {
    const { chain, run } = fixture(t, claudeHooks, { declarationsCount: 4 });
    const linkMs = 100;
    const { results } = await run({
      source: 'compact', linkMs, killProducer: true, payload: { identityDelay: 2000 },
    });
    const { resultMs } = contentShardDeadlinesMs(chain.length, 0, { linkMs });
    for (const { name } of chain.slice(0, -1)) {
      assert.match(results[name].stdout, /UNAVAILABLE/);
      assert.ok(results[name].elapsedMs >= resultMs - 25 && results[name].elapsedMs < resultMs + 2500);
    }
  });

  it('keeps a consumed request until the session sweep', { timeout: 12_000 }, async t => {
    const { root, run } = fixture(t, claudeHooks);
    const { requestPath, results } = await run({ source: 'compact' });
    assert.match(results.identity.stdout, /body for identity/);
    const { pid, receipt } = JSON.parse(fs.readFileSync(requestPath('identity'), 'utf8'));
    assert.ok(pid > 0);
    assert.equal(fs.existsSync(path.join(path.dirname(requestPath('identity')), `${receipt}.json`)), false);
    const old = new Date(Date.now() - 7 * 60 * 60 * 1000);
    fs.utimesSync(sessionFlagDir(sessionId, { tmpdir: root }), old, old);
    assert.equal(sweepStaleFlags({ tmpdir: root }), 1);
    assert.equal(fs.existsSync(requestPath('identity')), false);
  });
});
