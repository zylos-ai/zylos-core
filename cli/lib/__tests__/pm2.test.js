import './helpers/pm2-path.js';
import { shellTool } from '../../../skills/comm-bridge/scripts/tool-paths.js';
const pm2Command = shellTool('pm2');
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import * as pm2 from '../pm2.js';
const { componentPm2Environment, createPm2Helpers } = pm2;

function recordCall(calls, cmd, opts) {
  if (cmd.startsWith(`${pm2Command} start `)) {
    assert.equal(Object.hasOwn(opts.env, 'ZYLOS_RUN_ID'), false);
    assert.equal(Object.hasOwn(opts.env, 'ZYLOS_SESSION_GROUP'), false);
    const { env, ...rest } = opts;
    calls.push({ cmd, opts: rest });
  } else calls.push({ cmd, opts });
}

describe('PM2 ecosystem restart helpers', () => {
  it('identifies component services by host identity, legacy host filter, or sandbox wrapper', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm2-ecosystem-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const ecosystem = path.join(dir, 'ecosystem.config.cjs');
    const runner = path.join(dir, 'cli/lib/sandbox/runner.js');
    const options = JSON.stringify({ root: dir, name: 'sandbox', role: 'service' });
    const apps = [
      { name: 'host', env: { ZYLOS_COMPONENT: 'sample' } },
      { name: 'legacy-host', filter_env: [
        'ANTHROPIC_', 'CLAUDE_', 'CLAUDECODE', 'OPENAI_', 'CODEX_', 'GEMINI_',
        'ANTIGRAVITY_', 'AGY_', 'GH_TOKEN', 'GITHUB_TOKEN', 'GITLAB_TOKEN', 'SSH_AUTH_SOCK',
      ] },
      { name: 'sandbox', script: process.execPath, interpreter: 'none', args: ['--disable-sigusr1', runner, options] },
      { name: 'legacy-sandbox', script: process.execPath, interpreter: 'none', args: [runner, JSON.stringify({ root: dir, name: 'legacy-sandbox' })] },
      { name: 'scheduler', env: { ZYLOS_COMPONENT: '' } },
      { name: 'legacy-core' },
      { name: 'partial-filter', filter_env: ['OPENAI_'] },
      { name: 'other-interpreter', script: process.execPath, interpreter: 'node', args: ['--disable-sigusr1', runner, options] },
      { name: 'other-script', script: process.execPath, interpreter: 'none', args: ['--disable-sigusr1', runner + '.bak', options] },
      { name: 'other-path', script: process.execPath, interpreter: 'none', args: ['--disable-sigusr1', path.join(dir, 'other-cli/lib/sandbox/runner.js'), options] },
    ];
    fs.writeFileSync(ecosystem, `module.exports = { apps: ${JSON.stringify(apps)} };`);
    assert.deepEqual(pm2.componentServiceNames(ecosystem), ['host', 'legacy-host', 'sandbox', 'legacy-sandbox']);
    assert.deepEqual(pm2.componentServiceNames(path.join(dir, 'missing.cjs')), []);
    fs.writeFileSync(ecosystem, 'throw new Error("broken ecosystem");');
    assert.throws(() => pm2.componentServiceNames(ecosystem), /broken ecosystem/);
  });

  it('matches PM2 environment filter patterns without changing the parent or ordinary component environment', () => {
    const hostEnv = {
      ANTHROPIC_AUTH_TOKEN: 'synthetic',
      ANTHROPIC_BASE_URL: 'synthetic',
      CLAUDE_CODE_SESSION_ID: 'synthetic',
      CLAUDECODE: 'synthetic',
      OPENAI_API_KEY: 'synthetic',
      CODEX_THREAD_ID: 'synthetic',
      GEMINI_API_KEY: 'synthetic',
      ANTIGRAVITY_CSRF_TOKEN: 'synthetic',
      AGY_SESSION_ID: 'synthetic',
      GH_TOKEN: 'synthetic',
      PARENT_GITHUB_TOKEN: 'synthetic',
      GITLAB_TOKEN: 'synthetic',
      SSH_AUTH_SOCK: 'synthetic',
      ZYLOS_SESSION_GROUP: 'test',
      ZYLOS_DIR: '/isolated/zylos',
      COMPONENT_SETTING: 'enabled',
      TELEGRAM_BOT_TOKEN: 'synthetic',
    };
    const originalEnv = { ...hostEnv };
    assert.deepEqual(componentPm2Environment(hostEnv), {
      ZYLOS_DIR: '/isolated/zylos',
      COMPONENT_SETTING: 'enabled',
      TELEGRAM_BOT_TOKEN: 'synthetic',
    });
    assert.deepEqual(hostEnv, originalEnv);
  });

  it('recreates a filtered service before starting from its ecosystem', () => {
    const commands = [];
    const { restartManagedProcess } = createPm2Helpers({
      exists: () => true,
      exec: command => {
        commands.push(command.split(' ')[1]);
        if (command.startsWith(`${pm2Command} jlist`)) return '[{"name":"sample","pm2_env":{"env":{}}}]';
      },
    });
    restartManagedProcess('sample', { ecosystemPath: '/isolated/ecosystem.config.cjs', replace: true });
    assert.deepEqual(commands, ['jlist', 'delete', 'start', 'jlist']);
  });

  it('blocks a replacement start when the old PM2 record could not be deleted', () => {
    const failure = new Error('delete failed');
    const { restartFromEcosystem } = createPm2Helpers({
      exists: () => true,
      exec: command => {
        if (command.startsWith(`${pm2Command} delete`)) throw failure;
        if (command.startsWith(`${pm2Command} jlist`)) return '[{"name":"sample","pm2_env":{"env":{}}}]';
        assert.fail('A stale record must never be restarted');
      },
    });
    assert.throws(() => restartFromEcosystem(['sample'], { replace: true }), failure);
  });

  it('rebuilds each app using its own PM2 environment and explicit overrides', () => {
    const starts = [];
    const rows = ['one', 'two'].map(name => ({
      name, pm2_env: {
        VALUE: name, DEPLOYED: 'platform', EMPTY: '', NUMBER: 1,
        PM2_HOME: '/stale',
        instance_var: 'WORKER_ID', increment_var: 'PORT', WORKER_ID: '3', PORT: '8831',
        unique_id: 'old', ZYLOS_COMPONENT: 'old', ZYLOS_SYSTEM_SEND: '1', OPENAI_TEST: 'synthetic',
        version: '1.0.0', node_version: '24.0.0', script: 'service.js', _: '/usr/bin/pm2',
        PM2_USAGE: 'CLI', PM2_JSON_PROCESSING: 'true', _pm2_version: '7.0.1', [name]: '{}',
        env: { VALUE: 'inner', INNER_ONLY: 'unused' },
      },
    }));
    const { restartFromEcosystem } = createPm2Helpers({
      exists: () => true,
      exec(command, options) {
        if (command.includes(' jlist ')) return JSON.stringify(rows);
        if (command.includes(' start ')) starts.push(options.env);
      },
    });
    restartFromEcosystem(['one', 'two'], { replace: true, host: true,
      overrides: { ZYLOS_COMPONENT: 'current' }, env: { HTTPS_PROXY: 'caller', NPM_TOKEN: 'synthetic' } });
    for (const [index, name] of ['one', 'two'].entries()) {
      const { PM2_HOME, ZYLOS_DIR, ...env } = starts[index];
      assert.equal(PM2_HOME, process.env.PM2_HOME || path.join(process.env.HOME, '.pm2'));
      assert.equal(ZYLOS_DIR, process.env.ZYLOS_DIR);
      assert.equal(env.DEPLOYED, 'platform');
      assert.deepEqual(env, { VALUE: name, DEPLOYED: 'platform', EMPTY: '', ZYLOS_COMPONENT: 'current' });
    }
  });

  it('validates all replacement snapshots before deleting any service', () => {
    for (const rows of [
      [{ name: 'one', pm2_env: { env: {} } }, { name: 'two', pm2_env: [] }],
      [{ name: 'one', pm2_env: { env: {} } }, { name: 'two', pm2_env: { env: {} } },
        { name: 'two', pm2_env: { DIFFERENT: 'value', env: {} } }],
    ]) {
      const { restartFromEcosystem } = createPm2Helpers({
        exists: () => true,
        exec(command) {
          assert.ok(command.includes(' jlist '), command);
          return JSON.stringify(rows);
        },
      });
      assert.throws(() => restartFromEcosystem(['one', 'two'], { replace: true }), /PM2 environment.*two/);
    }
  });

  it('restarts all named services through ecosystem config', () => {
    const calls = [];
    const { restartFromEcosystem } = createPm2Helpers({
      exists: (file) => file === '/tmp/ecosystem.config.cjs',
      exec: (cmd, opts) => recordCall(calls, cmd, opts),
    });

    restartFromEcosystem(['activity-monitor', 'c4-dispatcher'], {
      ecosystemPath: '/tmp/ecosystem.config.cjs',
      stdio: 'inherit',
      save: true,
    });

    assert.deepStrictEqual(calls, [
      {
        cmd: `${pm2Command} start "/tmp/ecosystem.config.cjs" --only "activity-monitor" --update-env 2>/dev/null`,
        opts: { stdio: 'inherit' },
      },
      {
        cmd: `${pm2Command} start "/tmp/ecosystem.config.cjs" --only "c4-dispatcher" --update-env 2>/dev/null`,
        opts: { stdio: 'inherit' },
      },
      {
        cmd: `${pm2Command} save 2>/dev/null`,
        opts: { stdio: 'inherit' },
      },
    ]);
  });

  it('uses a bounded named restart stop timeout without updating the process environment', () => {
    const calls = [];
    const { restartManagedProcess } = createPm2Helpers({ exec: command => calls.push(command) });
    restartManagedProcess('c4-dispatcher', { killTimeoutMs: 10000 });
    assert.deepEqual(calls, [`${pm2Command} restart "c4-dispatcher" --kill-timeout 10000 2>/dev/null`]);
    assert.throws(() => restartManagedProcess('c4-dispatcher', { killTimeoutMs: '10000; echo unsafe' }), TypeError);
    assert.equal(calls.length, 1);
  });

  it('preserves ordinary environment keys when the caller is outside PM2', () => {
    const env = { name: 'deployment', status: 'ready' };
    const calls = [];
    const { restartFromEcosystem } = createPm2Helpers({
      exists: () => true,
      exec: (command, options) => calls.push(options.env),
    });
    restartFromEcosystem(['sample'], { ecosystemPath: '/isolated/ecosystem.config.cjs', env });
    assert.deepEqual(calls, [{ name: 'deployment', status: 'ready' }]);
  });

});
