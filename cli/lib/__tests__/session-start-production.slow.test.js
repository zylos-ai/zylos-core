// covers: cli/lib/session-start-hooks.js cli/lib/sync-runtime-hooks.js cli/lib/runtime/codex/hooks.js skills/activity-monitor/scripts skills/comm-bridge/scripts
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { desiredSessionStartHooks } from '../sync-runtime-hooks.js';
import { coreSessionStartHooks } from '../runtime/codex/hooks.js';
import { buildChain, withinBudget } from '../../../skills/activity-monitor/scripts/shard-registry.js';
import { shardSpillPath } from '../../../skills/activity-monitor/scripts/session-start-orchestrator.js';
import { readyWindowMs } from '../../../skills/activity-monitor/scripts/startup-clock.js';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const longBody = '字'.repeat(900);

function fixture(t, getHooks) {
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
  for (let index = 0; index < 6; index++) declare(`fixture-${index}`, 10 + index);
  const { chain } = buildChain({ zylosDir: root });
  assert.equal(chain.length, 12);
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

  async function run({ slow = false, noProducer = false, source = 'startup', linkMs = 1000 } = {}) {
    fs.writeFileSync(calls, '');
    const session_id = 'fixture-session';
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('ZYLOS_'))),
      ZYLOS_DIR: root, ZYLOS_PACKAGE_ROOT: repo, ZYLOS_RUN_ID: 'test-run', TMPDIR: root,
      ZYLOS_SHARD_T_LINK_MS: String(linkMs), FIXTURE_CALLS: calls,
    };
    const start = Date.now();
    const results = await Promise.all([...hooks].filter(([name]) => !noProducer || name !== 'component-hooks')
      .map(([name, command]) => new Promise((resolve, reject) => {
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
        child.stdin.end(JSON.stringify({ hook_event_name: 'SessionStart', source, session_id, slow }));
      })));
    return {
      start, results: Object.fromEntries(results.map(result => [result.name, result])),
      calls: fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean),
      ready: source === 'compact' ? null : JSON.parse(fs.readFileSync(ready, 'utf8')),
      spill: shardSpillPath(session_id, 'fixture-0', { tmpdir: root }),
    };
  }
  return { chain, declare, declarations, run };
}

for (const [runtime, getHooks] of [
  ['Claude', zylosDir => desiredSessionStartHooks({ zylosDir, existsSync: () => false })],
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
