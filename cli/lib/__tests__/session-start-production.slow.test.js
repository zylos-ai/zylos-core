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
import { flagPath, flagRoot, sessionFlagDir, sweepStaleFlags } from '../../../skills/activity-monitor/scripts/shard-sequencer.js';
import { contentShardDeadlinesMs, readyWindowMs } from '../../../skills/activity-monitor/scripts/startup-clock.js';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const preload = new URL('./fixtures/session-start-hook-preload.mjs', import.meta.url).href;
const longBody = '字'.repeat(900);
const sessionId = 'fixture-session';
const claudeHooks = zylosDir => desiredSessionStartHooks({ zylosDir, existsSync: () => false });

function fixture(t, getHooks, { declarationsCount = 6 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shard-production-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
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

  const calls = path.join(root, 'emitter-calls');
  const ready = path.join(root, 'current-session.json');

  async function run({
    slow = false, noProducer = false, source = 'startup', linkMs = 1000, skipped = [],
    lateShard, lateMs = 0, lateAfterShard, producerInputDelayMs = 0, killProducer = false,
    payload = {}, waitForRegistration = false, loadMs = 0, slowExit = '', slowExitAfterFlag = '', slowExitMs = 0,
  } = {}) {
    fs.writeFileSync(calls, '');
    const stdinMarker = producerInputDelayMs ? path.join(root, `producer-stdin-${randomUUID()}`) : '';
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('ZYLOS_'))),
      ZYLOS_DIR: root, ZYLOS_PACKAGE_ROOT: repo, ZYLOS_RUN_ID: 'test-run', TMPDIR: root,
      FIXTURE_LINK_MS: String(linkMs), FIXTURE_CALLS: calls,
      FIXTURE_PRODUCER_STDIN_MARKER: stdinMarker,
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
      const child = spawn(command, { shell: true, env, stdio: ['pipe', 'pipe', 'pipe'], timeout: 27_000 });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      child.on('error', reject);
      const kill = killProducer && name === 'component-hooks';
      const killTimer = kill ? setTimeout(() => child.kill('SIGKILL'), 250) : null;
      child.on('close', (code, signal) => {
        clearTimeout(killTimer);
        if (kill && signal === 'SIGKILL') resolve({ name, stdout, elapsedMs: Date.now() - start });
        else if (code !== 0) reject(new Error(`${name} hook exited ${code ?? signal}: ${stderr}`));
        else {
          closeOrder.push(name);
          if (name === lateAfterShard) releaseLateShard();
          resolve({ name, stdout, elapsedMs: Date.now() - start });
        }
      });
      child.stdin.on('error', reject);
      const sendPayload = () => {
        if (!child.stdin.destroyed) child.stdin.end(JSON.stringify({
          hook_event_name: 'SessionStart', source, session_id: sessionId, slow, ...payload,
        }));
      };
      if (name === 'component-hooks' && producerInputDelayMs) {
        const sendLatePayload = async () => {
          const markerDeadline = Date.now() + 5000;
          while (!fs.existsSync(stdinMarker) && Date.now() < markerDeadline && !child.stdin.destroyed) {
            await sleep(10);
          }
          assert.ok(fs.existsSync(stdinMarker), 'producer began reading stdin');
          await sleep(producerInputDelayMs);
          sendPayload();
        };
        sendLatePayload().catch(reject);
      } else {
        sendPayload();
      }
    });
    const results = await Promise.all([...hooks]
      .filter(([name]) => !skipped.includes(name) && (!noProducer || name !== 'component-hooks'))
      .map(async entry => {
        if (waitForRegistration && entry[0] === 'component-hooks') {
          const request = requestPath('identity');
          while (!fs.existsSync(request) && Date.now() - start < 2500) await sleep(10);
          assert.ok(fs.existsSync(request), 'consumer registered before the producer was launched');
        }
        if (entry[0] === lateShard) {
          if (lateShardReady) await lateShardReady;
          if (lateMs) await sleep(lateMs);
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
      for (const [index, name] of ['identity', 'custom', 'references'].entries()) {
        assert.match(results[name].stdout, new RegExp(`\\[${index + 1}/12\\] ${name}`));
        if (name === 'identity') assert.match(results[name].stdout, /IDENTITY UNAVAILABLE/);
        else assert.match(results[name].stdout, new RegExp(`body for ${name}`));
      }
      assert.match(results['c4-conversations'].stdout, /body for c4-conversations/);
      assert.deepEqual(calls, chain.map(({ name }) => name));
      assert.equal(ready.sessionId, 'fixture-session');
      assert.equal(ready.runId, 'test-run');
      assert.ok(ready.ts >= start && ready.ts - start < readyWindowMs(chain.length));
      const tailFlag = fs.statSync(flagPath(sessionId, 'component-hooks', { tmpdir: root }));
      assert.ok(Math.floor(tailFlag.mtimeMs) <= ready.ts, 'tail delivered before READY');
    });

    it('keeps configured slots and spill bytes and never uses an old result or a local emitter', { timeout: 25_000 }, async t => {
      const { chain, declare, declarations, root, run } = fixture(t, getHooks);
      fs.rmSync(path.join(declarations, 'fixture-1.json'));
      declare('new-shard', 25);
      const first = await run({ source: 'compact', linkMs: 100 });
      assert.match(first.results['fixture-1'].stdout, /\[7\/12\].*fixture-1/);
      assert.match(first.results['fixture-1'].stdout, /FIXTURE-1 UNAVAILABLE/);
      assert.deepEqual(first.calls, chain.map(({ name }) => name).filter(name => name !== 'fixture-1'));
      assert.ok(withinBudget(first.results['fixture-0'].stdout, chain[5].budget));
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
    assert.deepEqual(calls, chain.map(({ name }) => name));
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
    assert.match(results.custom.stdout, /\[2\/12\] custom ===\nbody for custom/);
  });

  it('exits the tail before READY when a late consumer never registers', { timeout: 27_000 }, async t => {
    const { root, run } = fixture(t, claudeHooks);
    const { ready, results } = await run({ skipped: ['fixture-5'] });
    assert.match(results['component-hooks'].stdout, /body for component-hooks/);
    const tailFlag = fs.statSync(flagPath(sessionId, 'component-hooks', { tmpdir: root }));
    assert.ok(Math.floor(tailFlag.mtimeMs) <= ready.ts, 'tail delivered before READY');
  });

  it('lets a slow predecessor finish before injecting its successor', { timeout: 12_000 }, async t => {
    const { run } = fixture(t, claudeHooks);
    const { results, closeOrder } = await run({ source: 'compact', payload: { identityDelay: 1800 } });
    assert.match(results.identity.stdout, /body for identity/);
    assert.match(results.custom.stdout, /\[2\/12\] custom ===\nbody for custom/);
    assert.ok(closeOrder.indexOf('identity') < closeOrder.indexOf('custom'), 'identity exited ahead of custom');
  });

  it('exits the tail and publishes its flag even if a timed-out emitter leaves a timer', { timeout: 27_000 }, async t => {
    const { root, run } = fixture(t, claudeHooks);
    const { ready, results } = await run({ payload: { lingeringEmitter: true } });
    assert.match(results.identity.stdout, /IDENTITY UNAVAILABLE/);
    assert.match(results['component-hooks'].stdout, /body for component-hooks/);
    const tailFlag = fs.statSync(flagPath(sessionId, 'component-hooks', { tmpdir: root }));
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
    assert.match(results['component-hooks'].stdout, /\[10\/10\] component-hooks ===\nbody for component-hooks/);
    for (const { name, chainIndex } of chain) {
      const header = results[name].stdout.split('\n', 1)[0];
      assert.equal(header, `=== ZYLOS STARTUP CONTEXT [${chainIndex + 1}/10] ${name} ===`);
    }
    const tailFlag = fs.statSync(flagPath(sessionId, 'component-hooks', { tmpdir: root }));
    assert.ok(Math.floor(tailFlag.mtimeMs) <= ready.ts, 'tail delivered before READY');
  });

  const missingConsumerChainLength = 12;
  const missingConsumerLinkMs = 300;
  const tailGateMs = contentShardDeadlinesMs(missingConsumerChainLength, missingConsumerChainLength - 1, {
    linkMs: missingConsumerLinkMs,
  }).gateMs;
  it('waits for a registered tail predecessor when an earlier consumer is absent', { timeout: tailGateMs + 5000 }, async t => {
    const { chain, run } = fixture(t, claudeHooks);
    assert.equal(chain.length, missingConsumerChainLength);
    const { results, closeOrder } = await run({
      source: 'compact', linkMs: missingConsumerLinkMs, skipped: ['identity'], slowExit: 'fixture-5', slowExitMs: 500,
    });
    assert.match(results['component-hooks'].stdout, /\[12\/12\] component-hooks ===\nbody for component-hooks/);
    assert.ok(closeOrder.indexOf('fixture-5') < closeOrder.indexOf('component-hooks'));
  });
});


describe('SessionStart output after predecessor process exit', () => {
  it('delivers the configured order when a predecessor lingers after its exit handlers begin', { timeout: 15_000 }, async t => {
    const { chain, run } = fixture(t, claudeHooks, { declarationsCount: 4 });
    const { results, closeOrder } = await run({
      source: 'compact', slowExitAfterFlag: 'identity', slowExitMs: 1200,
    });
    assert.match(results.identity.stdout, /body for identity/);
    assert.match(results.custom.stdout, /body for custom/);
    assert.deepEqual(closeOrder.filter(name => name !== 'fg' && name !== 'start-prompt'),
      chain.map(({ name }) => name));
  });

  it('stops waiting at the successor gate when its predecessor stays alive', { timeout: 19_000 }, async t => {
    const { chain, run } = fixture(t, claudeHooks, { declarationsCount: 4 });
    const linkMs = 100;
    const { results, closeOrder } = await run({
      source: 'compact', linkMs, slowExitAfterFlag: 'identity', slowExitMs: 9500,
    });
    assert.match(results.custom.stdout, /body for custom/);
    const { gateMs } = contentShardDeadlinesMs(chain.length, 1, { linkMs });
    assert.ok(results.custom.elapsedMs >= gateMs - 25 && results.custom.elapsedMs < gateMs + 1500);
    const productionGateMs = contentShardDeadlinesMs(chain.length, 1).gateMs;
    assert.ok(results.custom.elapsedMs < productionGateMs, 'the hook uses the fixture link interval');
    assert.ok(closeOrder.indexOf('custom') < closeOrder.indexOf('identity'));
    assert.deepEqual(closeOrder.filter(name => chain.slice(1).some(shard => shard.name === name)),
      chain.slice(1).map(({ name }) => name));
  });
});

function assertContentOrder(chain, closeOrder) {
  assert.deepEqual(closeOrder.filter(name => name !== 'fg' && name !== 'start-prompt'),
    chain.map(({ name }) => name));
}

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
    // Custom can exit only after the batch has been published. Its predecessor
    // gate sees the old identity registration and lets custom finish.
    const { results, requestPath } = await run({
      linkMs: 100, lateShard: 'identity', lateAfterShard: 'custom',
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

  it('keeps all earlier content and exits in order when the tail runs out of compute time', { timeout: 15_000 }, async t => {
    const { chain, run } = fixture(t, claudeHooks, { declarationsCount: 4 });
    const linkMs = 100;
    const { computeMs } = contentShardDeadlinesMs(chain.length, chain.length - 1, { linkMs });
    const firstDelay = Math.max(1000, computeMs - 2000);
    const { results, closeOrder } = await run({
      source: 'compact', linkMs,
      payload: { identityDelay: firstDelay, delayShard: 'component-hooks', delayMs: 2600 },
    });
    for (const { name } of chain.slice(0, -1)) assert.doesNotMatch(results[name].stdout, /UNAVAILABLE/);
    assert.match(results['component-hooks'].stdout, /COMPONENT-HOOKS UNAVAILABLE/);
    assert.ok(results.identity.elapsedMs >= computeMs - 50, 'identity waits for batch completion');
    assertContentOrder(chain, closeOrder);
  });

  it('uses the shared result deadline when the producer is killed', { timeout: 15_000 }, async t => {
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
