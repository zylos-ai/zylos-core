import './helpers/pm2-path.js';
import { shellTool } from '../../../skills/comm-bridge/scripts/tool-paths.js';
const pm2Command = shellTool('pm2');
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const { restartServicesWithDeps } = await import('../../commands/service.js');

it('zylos start deletes the host and sandbox PM2 records before starting the ecosystem', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zylos-service-start-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const log = path.join(root, 'pm2.log');
  const pm2 = path.join(root, 'pm2');
  fs.writeFileSync(pm2, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
if (args[0] === 'jlist') console.log('[]');
`, { mode: 0o700 });

  const zylosDir = path.join(process.env.ZYLOS_DIR, 'service-start');
  const ecosystem = path.join(zylosDir, 'pm2/ecosystem.config.cjs');
  fs.mkdirSync(path.dirname(ecosystem), { recursive: true });
  fs.mkdirSync(path.join(zylosDir, '.zylos'));
  fs.writeFileSync(path.join(zylosDir, '.zylos/config.json'), JSON.stringify({ tool_path_pm2: pm2 }));
  const apps = [
    { name: 'host', env: { ZYLOS_COMPONENT: 'host' }, filter_env: [
      'ANTHROPIC_', 'CLAUDE_', 'CLAUDECODE', 'OPENAI_', 'CODEX_', 'GEMINI_',
      'ANTIGRAVITY_', 'AGY_', 'GH_TOKEN', 'GITHUB_TOKEN', 'GITLAB_TOKEN', 'SSH_AUTH_SOCK',
    ] },
    { name: 'sandbox', script: process.execPath, interpreter: 'none',
      args: ['--disable-sigusr1', path.join(root, 'cli/lib/sandbox/runner.js'),
        JSON.stringify({ root: zylosDir, name: 'sandbox', role: 'service' })] },
    { name: 'scheduler' },
  ];
  fs.writeFileSync(ecosystem, `module.exports = { apps: ${JSON.stringify(apps)} };`);

  const cli = fileURLToPath(new URL('../../zylos.js', import.meta.url));
  const output = execFileSync(process.execPath, [cli, 'start'], {
    env: { ...process.env, ZYLOS_DIR: zylosDir, PM2_HOME: path.join(root, 'pm2-home') },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.match(output, /Started services from ecosystem/);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(calls.filter(([command]) => command === 'delete' || command === 'start'), [
    ['delete', 'host'],
    ['delete', 'sandbox'],
    ['start', ecosystem],
  ]);
});

describe('restartServicesWithDeps', () => {

  it('persists already-restarted services before returning false on a later failure', async () => {
    const execCalls = [];
    const messages = [];

    const ok = await restartServicesWithDeps({
      stopIfIdle: async () => false,
      restartFromEcosystemFn: (names) => {
        if (names[0] === 'c4-dispatcher') {
          throw new Error('ecosystem failed');
        }
      },
      restartManagedProcessFn: (name) => {
        if (name === 'c4-dispatcher') {
          throw new Error('fallback failed');
        }
      },
      getCoreEcosystemPathFn: () => '/tmp/ecosystem.config.cjs',
      execSyncFn: (cmd, opts) => execCalls.push({ cmd, opts }),
      logSuccess: (msg) => messages.push(msg),
      logError: (msg) => messages.push(msg),
    });

    assert.equal(ok, false);
    assert.deepStrictEqual(execCalls, [{
      cmd: `${pm2Command} save 2>/dev/null`,
      opts: { stdio: 'inherit' },
    }]);
    assert.equal(messages.some((msg) => String(msg).includes('Failed to restart services')), true);
  });
});
