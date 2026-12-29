import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

test('Core filters host component apps and preserves explicitly configured environment', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'component-pm2-env-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const generated = path.join(root, 'generated');
  const custom = path.join(root, 'custom');
  for (const dir of [generated, custom, path.join(root, '.zylos')]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(root, '.zylos', 'components.json'), JSON.stringify({
    generated: { skillDir: generated }, custom: { skillDir: custom },
  }));
  fs.writeFileSync(path.join(generated, 'SKILL.md'),
    '---\nlifecycle:\n  service:\n    name: generated\n    entry: service.js\n---\n');
  fs.writeFileSync(path.join(custom, 'ecosystem.config.cjs'), `
    module.exports = { apps: [{
      name: 'custom', script: 'service.js',
      env: { ANTHROPIC_BASE_URL: 'configured', GH_TOKEN: 'configured', COMPONENT_SETTING: 'enabled' },
      filter_env: ['COMPONENT_PRIVATE_'],
    }] };
  `);

  const patterns = [
    'ANTHROPIC_', 'CLAUDE_', 'CLAUDECODE', 'OPENAI_', 'CODEX_', 'GEMINI_',
    'ANTIGRAVITY_', 'AGY_', 'GH_TOKEN', 'GITHUB_TOKEN', 'GITLAB_TOKEN', 'SSH_AUTH_SOCK',
  ];
  const keys = [
    'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_SESSION_ID',
    'CLAUDECODE', 'ANTIGRAVITY_CSRF_TOKEN', 'GH_TOKEN', 'SSH_AUTH_SOCK',
  ];
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { createRequire } from 'node:module';
    import { filteredComponentServices } from './cli/lib/pm2.js';
    const require = createRequire(import.meta.url);
    const config = require.resolve('./templates/pm2/ecosystem.config.cjs');
    const filtered = filteredComponentServices(config);
    const apps = require(config).apps.filter(app => app.name === 'custom' || app.name === 'generated');
    process.stdout.write(JSON.stringify({ filtered, apps }));
  `], {
    cwd: new URL('../', import.meta.url),
    env: { ...process.env, ZYLOS_DIR: root, ...Object.fromEntries(keys.map(key => [key, 'inherited'])) },
    encoding: 'utf8',
    timeout: 5000,
  });
  const { filtered, apps } = JSON.parse(output);
  assert.deepEqual(filtered.sort(), ['custom', 'generated']);
  const generatedApp = apps.find(app => app.name === 'generated');
  const customApp = apps.find(app => app.name === 'custom');
  assert.deepEqual(generatedApp.filter_env, patterns);
  assert.deepEqual(customApp.filter_env, ['COMPONENT_PRIVATE_', ...patterns]);
  for (const key of keys) assert.equal(Object.hasOwn(generatedApp.env, key), false);
  assert.equal(customApp.env.ANTHROPIC_BASE_URL, 'configured');
  assert.equal(customApp.env.GH_TOKEN, 'configured');
  assert.equal(customApp.env.COMPONENT_SETTING, 'enabled');
});

test('only Node interpreters receive the signal flag and host process title', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'component-pm2-interpreters-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const custom = path.join(root, 'custom');
  fs.mkdirSync(custom);
  fs.mkdirSync(path.join(root, '.zylos'));
  fs.writeFileSync(path.join(root, '.zylos', 'components.json'), JSON.stringify({ custom: { skillDir: custom } }));
  const others = ['ts', 'pl', 'tsx', 'coffee', 'ls', 'sh', 'py', 'rb', 'php'].map(ext =>
    ({ name: 'custom-' + ext, script: 'service.' + ext }));
  others.push({ name: 'custom-bun', script: 'service.js', exec_interpreter: 'bun' });
  const node = [
    { name: 'custom-mjs', script: 'service.mjs' },
    { name: 'custom-cjs', script: 'service.cjs' },
    { name: 'custom-explicit', script: 'service.ts', interpreter: '/usr/bin/node' },
  ];
  fs.writeFileSync(path.join(custom, 'ecosystem.config.cjs'), `module.exports = ${JSON.stringify({ apps: [...others, ...node] })};`);
  const apps = JSON.parse(execFileSync(process.execPath, ['--input-type=commonjs', '-e', `
    const { apps } = require('./templates/pm2/ecosystem.config.cjs');
    process.stdout.write(JSON.stringify(apps.filter(app => app.env.ZYLOS_COMPONENT === 'custom')));
  `], {
    cwd: new URL('../', import.meta.url),
    env: { ...process.env, ZYLOS_DIR: root, ZYLOS_SANDBOX_GATEWAY: '1' },
    encoding: 'utf8', timeout: 5000,
  }));
  assert.equal(apps.length, others.length + node.length);
  for (const app of apps) {
    const isNode = node.some(item => item.name === app.name);
    assert.deepEqual(app.node_args, isNode ? ['--disable-sigusr1'] : undefined, app.script);
    assert.equal(app.env.PROCESS_TITLE, isNode ? 'node --disable-sigusr1 ' + app.name : undefined, app.script);
  }
});

test('Core gives every host component app its component identity and Core services an empty one', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'component-pm2-identity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const generated = path.join(root, 'generated');
  const custom = path.join(root, 'custom');
  for (const dir of [generated, custom, path.join(root, '.zylos'), path.join(root, 'bin'), path.join(root, 'http')]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(root, 'bin', 'caddy'), '');
  fs.writeFileSync(path.join(root, 'http', 'Caddyfile'), '');
  fs.writeFileSync(path.join(root, '.zylos', 'components.json'), JSON.stringify({
    generated: { skillDir: generated }, custom: { skillDir: custom },
  }));
  fs.writeFileSync(path.join(generated, 'SKILL.md'),
    '---\nlifecycle:\n  service:\n    name: generated\n    entry: service.js\n---\n');
  fs.writeFileSync(path.join(custom, 'ecosystem.config.cjs'), `
    module.exports = { apps: [
      { name: 'custom', script: 'service.js', node_args: ['--trace-warnings'] },
      { name: 'custom-shell', script: 'service.sh', interpreter: 'bash' },
      { name: 'custom-worker', script: 'worker.js', env: { ZYLOS_COMPONENT: 'generated' } },
    ] };
  `);
  const output = execFileSync(process.execPath, ['--input-type=commonjs', '-e', `
    const { apps } = require('./templates/pm2/ecosystem.config.cjs');
    const assert = require('node:assert/strict');
    for (const app of apps) {
      if (app.name === 'custom-shell' || app.name === 'caddy') assert.equal(app.node_args, undefined);
      else assert.deepEqual(app.node_args, app.name === 'custom'
        ? ['--trace-warnings', '--disable-sigusr1'] : ['--disable-sigusr1']);
      if (app.env.ZYLOS_COMPONENT && app.name !== 'custom-shell') {
        assert.equal(app.env.PROCESS_TITLE, 'node --disable-sigusr1 ' + app.name);
      }
    }
    process.stdout.write(JSON.stringify(Object.fromEntries(apps.map(app => [app.name, app.env.ZYLOS_COMPONENT ?? null]))));
  `], {
    cwd: new URL('../', import.meta.url),
    env: { ...process.env, ZYLOS_DIR: root, ZYLOS_SANDBOX_GATEWAY: '1' },
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.deepEqual(JSON.parse(output), {
    'sandbox-gateway': '', 'zylos-dashboard': '', scheduler: '', 'c4-dispatcher': '', 'activity-monitor': '', caddy: '',
    generated: 'generated', custom: 'custom', 'custom-worker': 'custom', 'custom-shell': 'custom',
  });
});

test('Core classifies only component services from the deployed ecosystem template', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'component-pm2-classify-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const components = {};
  for (const name of ['host', 'sandboxed']) {
    const skillDir = path.join(root, name);
    fs.mkdirSync(skillDir);
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'),
      `---\nlifecycle:\n  service:\n    name: ${name}-service\n    entry: service.js\n---\n`);
    components[name] = { skillDir };
  }
  for (const directory of ['.zylos', 'bin', 'http', 'sandbox/profiles/components']) {
    fs.mkdirSync(path.join(root, directory), { recursive: true });
  }
  fs.writeFileSync(path.join(root, '.zylos/components.json'), JSON.stringify(components));
  fs.writeFileSync(path.join(root, 'bin/caddy'), '');
  fs.writeFileSync(path.join(root, 'http/Caddyfile'), '');
  // An unreadable profile selects the sandbox runner without starting a sandbox.
  fs.writeFileSync(path.join(root, 'sandbox/profiles/components/sandboxed.json'), '{invalid');
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { createRequire } from 'node:module';
    import { componentServiceNames } from './cli/lib/pm2.js';
    const require = createRequire(import.meta.url);
    const template = require.resolve('./templates/pm2/ecosystem.config.cjs');
    const names = componentServiceNames(template);
    const apps = require(template).apps.map(app => app.name);
    process.stdout.write(JSON.stringify({ names, apps }));
  `], {
    cwd: new URL('../', import.meta.url),
    env: { ...process.env, ZYLOS_DIR: root, ZYLOS_SANDBOX_GATEWAY: '1' },
    encoding: 'utf8',
    timeout: 5000,
  });
  const { names, apps } = JSON.parse(output);
  assert.deepEqual(names.sort(), ['host-service', 'sandboxed-service']);
  assert.deepEqual(apps.filter(name => !names.includes(name)).sort(), [
    'activity-monitor', 'c4-dispatcher', 'caddy', 'sandbox-gateway', 'scheduler', 'zylos-dashboard',
  ]);
});
