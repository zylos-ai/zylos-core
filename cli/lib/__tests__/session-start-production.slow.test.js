// covers: cli/lib/session-start-hooks.js cli/lib/sync-runtime-hooks.js cli/lib/runtime/codex/hooks.js skills/activity-monitor/scripts skills/comm-bridge/scripts
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
import { flagPath, flagRoot, sessionFlagDir } from '../../../skills/activity-monitor/scripts/shard-sequencer.js';
import { readyWindowMs } from '../../../skills/activity-monitor/scripts/startup-clock.js';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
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
  const hookEntry = path.join(scripts, 'hook-entry.js');
  const hookEntrySource = fs.readFileSync(hookEntry, 'utf8');
  fs.writeFileSync(hookEntry, hookEntrySource.replace(
    '#!/usr/bin/env node\n',
    `#!/usr/bin/env node
import { setTimeout as delayHookLoad } from 'node:timers/promises';
if (process.env.FIXTURE_LOAD_MS) await delayHookLoad(Number(process.env.FIXTURE_LOAD_MS));
if (process.argv.at(-1) === process.env.FIXTURE_SLOW_EXIT) {
  process.once('exit', () => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FIXTURE_SLOW_EXIT_MS));
  });
}
`,
  ));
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

  fs.renameSync(path.join(scripts, 'shard-registry.js'), path.join(scripts, 'shard-registry-real.js'));
  fs.writeFileSync(path.join(scripts, 'shard-registry.js'), `
    export * from './shard-registry-real.js';
    import { buildChain as realChain } from './shard-registry-real.js';
    import { appendFileSync } from 'node:fs';
    import { setTimeout as sleep } from 'node:timers/promises';
    export function buildChain({ zylosDir = process.env.ZYLOS_DIR } = {}) {
      const { chain, warnings } = realChain({ zylosDir });
      return { warnings, chain: chain.map(shard => ({ ...shard, async emit(payload, { signal }) {
        appendFileSync(process.env.FIXTURE_CALLS, shard.name + '\\n');
        if (shard.name === 'identity' && payload.identityDelay) await sleep(payload.identityDelay);
        if (shard.name === 'identity' && payload.lingeringEmitter) {
          setTimeout(() => {}, 45_000);
          await sleep(60_000, null, { signal });
        }
        if (payload.slow && shard.name === 'identity') await sleep(60_000, null, { signal });
        if (payload.slow && ['custom', 'references'].includes(shard.name)) {
          await sleep(2050, null, { signal });
        }
        return shard.name === 'fixture-0' ? ${JSON.stringify(longBody)} : 'body for ' + shard.name;
      } })) };
    }
    export function resolveShard(name, options) {
      const { chain, warnings } = buildChain(options);
      if (['fg', 'start-prompt'].includes(name)) return { kind: 'side-effect', chain, warnings };
      const shard = chain.find(entry => entry.name === name);
      return shard ? { kind: 'content', shard, chain, warnings } : null;
    }
  `);

  // Exercise the real READY write with isolated replacements for pane identity,
  // the prompt queue and the router wake. No tmux, PM2 or database is needed.
  fs.writeFileSync(path.join(scripts, 'bootstrap-identity.js'), `
    export const isSubsession = () => false;
    export const readBootstrapIdentity = async () => ({});
  `);
  fs.writeFileSync(path.join(scripts, 'bootstrap-scope.js'), `
    export const bootstrapScope = async () => ({ dir: process.env.ZYLOS_DIR });
  `);
  fs.writeFileSync(path.join(scripts, 'session-start-prompt.js'), `
    export const enqueueStartupPrompt = async () => ({ skipped: true, reason: 'fixture' });
  `);
  fs.writeFileSync(path.join(scripts, 'session-foreground.js'), 'export const handleSessionForeground = async () => {};');
  const calls = path.join(root, 'emitter-calls');
  const ready = path.join(root, 'current-session.json');

  async function run({
    slow = false, noProducer = false, source = 'startup', linkMs = 1000, skipped = [],
    payload = {}, waitForRegistration = false, loadMs = 0, slowExit = '', slowExitMs = 0,
  } = {}) {
    fs.writeFileSync(calls, '');
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('ZYLOS_'))),
      ZYLOS_DIR: root, ZYLOS_PACKAGE_ROOT: repo, ZYLOS_RUN_ID: 'test-run', TMPDIR: root,
      ZYLOS_SHARD_T_LINK_MS: String(linkMs), FIXTURE_CALLS: calls,
      FIXTURE_LOAD_MS: String(loadMs), FIXTURE_SLOW_EXIT: slowExit, FIXTURE_SLOW_EXIT_MS: String(slowExitMs),
    };
    const start = Date.now();
    const launch = ([name, command]) => new Promise((resolve, reject) => {
      const child = spawn(command, { shell: true, env, stdio: ['pipe', 'pipe', 'pipe'], timeout: 21_000 });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (code, signal) => {
        if (code !== 0) reject(new Error(`${name} hook exited ${code ?? signal}: ${stderr}`));
        else resolve({ name, stdout, elapsedMs: Date.now() - start });
      });
      child.stdin.on('error', reject);
      child.stdin.end(JSON.stringify({ hook_event_name: 'SessionStart', source, session_id: sessionId, slow, ...payload }));
    });
    const results = await Promise.all([...hooks]
      .filter(([name]) => !skipped.includes(name) && (!noProducer || name !== 'component-hooks'))
      .map(async entry => {
        if (waitForRegistration && entry[0] === 'component-hooks') {
          const request = path.join(sessionFlagDir(sessionId, { tmpdir: root }), 'results', `${source}-identity.request`);
          while (!fs.existsSync(request) && Date.now() - start < 2500) await sleep(10);
          assert.ok(fs.existsSync(request), 'consumer registered before the producer was launched');
        }
        return launch(entry);
      }));
    return {
      start, results: Object.fromEntries(results.map(result => [result.name, result])),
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
    it('bounds serial slot work and publishes READY within the existing window', { timeout: 25_000 }, async t => {
      const { chain, run } = fixture(t, getHooks);
      const { start, results, calls, ready } = await run({ slow: true });
      for (const [index, name] of ['identity', 'custom', 'references'].entries()) {
        assert.match(results[name].stdout, new RegExp(`\\[${index + 1}/12\\] ${name}`));
        assert.match(results[name].stdout, new RegExp(`${name.toUpperCase()} UNAVAILABLE`));
        assert.ok(results[name].elapsedMs < 5_500 + index * 1000 + 2000, JSON.stringify(results[name]));
      }
      assert.match(results['c4-conversations'].stdout, /body for c4-conversations/);
      assert.deepEqual(calls, chain.map(({ name }) => name));
      assert.equal(ready.sessionId, 'fixture-session');
      assert.equal(ready.runId, 'test-run');
      assert.equal(readyWindowMs(chain.length), 19_000);
      assert.ok(ready.ts >= start && ready.ts - start < 17_000);
    });

    it('keeps configured slots and spill bytes and never uses an old result or a local emitter', { timeout: 25_000 }, async t => {
      const { chain, declare, declarations, run } = fixture(t, getHooks);
      fs.rmSync(path.join(declarations, 'fixture-1.json'));
      declare('new-shard', 25);
      const first = await run({ source: 'compact', linkMs: 100 });
      assert.match(first.results['fixture-1'].stdout, /\[7\/12\].*fixture-1/);
      assert.match(first.results['fixture-1'].stdout, /FIXTURE-1 UNAVAILABLE/);
      assert.deepEqual(first.calls, chain.map(({ name }) => name).filter(name => name !== 'fixture-1'));
      assert.ok(withinBudget(first.results['fixture-0'].stdout, chain[5].budget));
      assert.equal(fs.readFileSync(first.spill, 'utf8'), longBody);
      assert.match(first.results['fixture-0'].stdout, /shard output truncated/);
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

  it('exits the tail before READY when a late consumer never registers', { timeout: 21_000 }, async t => {
    const { root, run } = fixture(t, claudeHooks);
    const { ready, results } = await run({ skipped: ['fixture-5'] });
    assert.match(results['component-hooks'].stdout, /body for component-hooks/);
    const tailFlag = fs.statSync(flagPath(sessionId, 'component-hooks', { tmpdir: root }));
    assert.ok(Math.floor(tailFlag.mtimeMs) <= ready.ts, 'tail delivered before READY');
  });

  it('lets a slow predecessor finish before injecting its successor', { timeout: 12_000 }, async t => {
    const { root, run } = fixture(t, claudeHooks);
    const { results } = await run({ source: 'compact', payload: { identityDelay: 1800 } });
    assert.match(results.identity.stdout, /body for identity/);
    assert.match(results.custom.stdout, /\[2\/12\] custom ===\nbody for custom/);
    const mtime = name => fs.statSync(flagPath(sessionId, name, { tmpdir: root })).mtimeMs;
    assert.ok(mtime('identity') <= mtime('custom'), 'identity exited ahead of custom');
  });

  it('exits the tail and publishes its flag even if a timed-out emitter leaves a timer', { timeout: 21_000 }, async t => {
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
    const { results, ready, start } = await run({ loadMs: 6000 });
    assert.match(results.identity.stdout, /\[1\/10\] identity ===\nbody for identity/);
    assert.doesNotMatch(results.identity.stdout, /UNAVAILABLE/);
    assert.match(results['component-hooks'].stdout, /\[10\/10\] component-hooks ===\nbody for component-hooks/);
    // Adjacent hooks can exit in reverse order under load after writing their
    // completion flags. The pre-existing injection ordering issue is tracked separately.
    let previousMtime = -Infinity;
    for (const { name, chainIndex } of chain) {
      const header = results[name].stdout.split('\n', 1)[0];
      assert.equal(header, `=== ZYLOS STARTUP CONTEXT [${chainIndex + 1}/10] ${name} ===`);
      const mtime = fs.statSync(flagPath(sessionId, name, { tmpdir: root })).mtimeMs;
      assert.ok(mtime >= previousMtime, `${name} completed before its predecessor`);
      previousMtime = mtime;
    }
    assert.ok(ready.ts - start < readyWindowMs(chain.length));
  });

  it('waits for a registered tail predecessor when an earlier consumer is absent', { timeout: 12_000 }, async t => {
    const { root, run } = fixture(t, claudeHooks);
    const { results } = await run({
      source: 'compact', linkMs: 300, skipped: ['identity'], slowExit: 'fixture-5', slowExitMs: 500,
    });
    assert.match(results['component-hooks'].stdout, /\[12\/12\] component-hooks ===\nbody for component-hooks/);
    const mtime = name => fs.statSync(flagPath(sessionId, name, { tmpdir: root })).mtimeMs;
    assert.ok(mtime('fixture-5') <= mtime('component-hooks'));
  });
});
