import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertIsolatedTestHome } from '../test-home-guard.js';

assertIsolatedTestHome();
const previousZylosDir = process.env.ZYLOS_DIR;
const ZYLOS_DIR = fs.mkdtempSync(path.join(process.env.HOME, 'host-component-start-'));
process.env.ZYLOS_DIR = ZYLOS_DIR;
after(() => {
  if (previousZylosDir === undefined) delete process.env.ZYLOS_DIR;
  else process.env.ZYLOS_DIR = previousZylosDir;
  fs.rmSync(ZYLOS_DIR, { recursive: true, force: true });
});

// Load the mock PM2 before Core can cache its tool paths.
await import('./helpers/pm2-path.js');
const { shellTool, toolPath } = await import('../../../skills/comm-bridge/scripts/tool-paths.js');
const pm2Command = shellTool('pm2');
const { registerService } = await import('../service.js');
const { step8_startService } = await import('../upgrade.js');

const template = fileURLToPath(new URL('../../../templates/pm2/ecosystem.config.cjs', import.meta.url));
const coreEcosystem = path.join(ZYLOS_DIR, 'pm2', 'ecosystem.config.cjs');

// A host component "demo" whose own ecosystem declares two apps. coreEcosystem selects the deployed Core ecosystem:
// 'current' copies the template, 'legacy' predates identity injection, 'legacy-filtered' predates it and generated
// demo's app from SKILL.md with filter_env, 'broken' throws when evaluated, null leaves it missing.
const SENSITIVE_COMPONENT_ENV = [
  'ANTHROPIC_', 'CLAUDE_', 'CLAUDECODE', 'OPENAI_', 'CODEX_', 'GEMINI_',
  'ANTIGRAVITY_', 'AGY_', 'GH_TOKEN', 'GITHUB_TOKEN', 'GITLAB_TOKEN', 'SSH_AUTH_SOCK',
];
function fixture(t, { coreEcosystem: core = 'current', componentEcosystem = true, existingService = false } = {}) {
  const skillDir = path.join(ZYLOS_DIR, '.claude/skills/demo');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.mkdirSync(path.join(ZYLOS_DIR, '.zylos'), { recursive: true });
  fs.mkdirSync(path.dirname(coreEcosystem), { recursive: true });
  t.after(() => {
    for (const dir of ['.claude', '.zylos', 'pm2']) fs.rmSync(path.join(ZYLOS_DIR, dir), { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(ZYLOS_DIR, '.zylos/components.json'), JSON.stringify({ demo: { skillDir } }));
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: demo\nlifecycle:\n  service:\n    name: zylos-demo\n    entry: service.js\n---\n');
  fs.writeFileSync(path.join(skillDir, 'service.js'), '');
  if (componentEcosystem) {
    fs.writeFileSync(path.join(skillDir, 'ecosystem.config.cjs'),
      "module.exports = { apps: [{ name: 'zylos-demo', script: 'service.js' }, { name: 'zylos-demo-worker', script: 'worker.js' }] };\n");
  }
  if (core === 'current') fs.copyFileSync(template, coreEcosystem);
  if (core === 'legacy') fs.writeFileSync(coreEcosystem, "module.exports = { apps: [{ name: 'zylos-demo', env: {} }] };\n");
  if (core === 'legacy-filtered') {
    fs.writeFileSync(coreEcosystem, `module.exports = { apps: [{ name: 'zylos-demo', env: {}, filter_env: ${JSON.stringify(SENSITIVE_COMPONENT_ENV)} }] };\n`);
  }
  if (core === 'broken') fs.writeFileSync(coreEcosystem, "throw new Error('broken Core ecosystem');\n");

  // The caller itself may carry another component's name; host starts must not pass it on.
  const previous = process.env.ZYLOS_COMPONENT;
  process.env.ZYLOS_COMPONENT = 'caller';
  t.after(() => {
    if (previous === undefined) delete process.env.ZYLOS_COMPONENT; else process.env.ZYLOS_COMPONENT = previous;
  });

  const calls = [];
  const running = new Set(existingService ? ['zylos-demo'] : []);
  const startsWithEnvironment = [];
  const record = (command, opts = {}) => {
    calls.push({ command, component: opts.env?.ZYLOS_COMPONENT });
    if (command.includes(' start ')) startsWithEnvironment.push(opts.env);
  };
  const deps = {
    execSync(command, opts) {
      record(command, opts);
      if (command.startsWith(`${pm2Command} jlist`)) {
        const env = { DEPLOYED: 'before', ZYLOS_COMPONENT: 'old', OPENAI_TEST: 'synthetic' };
        return JSON.stringify([...running].map(name => ({ name, pm2_env: { status: 'online', ...env, env } })));
      }
      const only = command.match(/--only "([^"]+)"/);
      if (only) running.add(only[1]);
      const deleted = command.startsWith(pm2Command) && command.slice(pm2Command.length).match(/^ delete "([^"]+)"/);
      if (deleted) running.delete(deleted[1]);
      return '';
    },
    execFileSync(file, args, opts) {
      record([file, ...args].join(' '), opts);
    },
  };
  return { skillDir, calls, deps, startsWithEnvironment };
}

const starts = calls => calls.filter(call => call.command.startsWith(pm2Command + ' start ') ||
  call.command.startsWith(toolPath('pm2') + ' start '));

test('zylos add starts every app of a host component from the Core ecosystem', t => {
  const { skillDir, calls, deps } = fixture(t);
  assert.deepEqual(registerService({ name: 'demo', entry: 'service.js', skillDir, type: 'pm2' }, deps), { success: true });
  assert.deepEqual(starts(calls).map(call => call.command), [
    `${pm2Command} start "${coreEcosystem}" --only "zylos-demo" --update-env 2>/dev/null`,
    `${pm2Command} start "${coreEcosystem}" --only "zylos-demo-worker" --update-env 2>/dev/null`,
  ]);
  // The identity comes from the generated app definitions, never from the caller's environment.
  assert.ok(starts(calls).every(call => call.component === undefined));
  assert.ok(calls.some(call => call.command.startsWith(`${pm2Command} save`)));
});

test('zylos add replaces independently registered services using their existing environment', async t => {
  for (const componentEcosystem of [false, true]) {
    await t.test(componentEcosystem ? 'ecosystem entry' : 'script entry', t => {
      const previousToken = process.env.NPM_TOKEN;
      process.env.NPM_TOKEN = 'synthetic';
      t.after(() => {
        if (previousToken === undefined) delete process.env.NPM_TOKEN;
        else process.env.NPM_TOKEN = previousToken;
      });
      const { skillDir, calls, deps, startsWithEnvironment } = fixture(t, {
        coreEcosystem: null, componentEcosystem, existingService: true,
      });
      assert.deepEqual(registerService({ name: 'demo', entry: 'service.js', skillDir, type: 'pm2' }, deps), { success: true });
      assert.match(calls[0].command, / jlist /);
      assert.match(calls[1].command, / delete /);
      const [env] = startsWithEnvironment;
      assert.equal(env.DEPLOYED, 'before');
      assert.equal(env.ZYLOS_COMPONENT, 'demo');
      assert.equal(env.OPENAI_TEST, undefined);
      assert.equal(env.NPM_TOKEN, undefined);
    });
  }
});

test('zylos add without a Core ecosystem that knows the component passes the identity to PM2 itself', async t => {
  for (const core of [null, 'legacy', 'broken']) {
    await t.test(`own ecosystem, Core ecosystem ${core ?? 'missing'}`, t => {
      const { skillDir, calls, deps } = fixture(t, { coreEcosystem: core });
      assert.deepEqual(registerService({ name: 'demo', entry: 'service.js', skillDir, type: 'pm2' }, deps), { success: true });
      assert.deepEqual(starts(calls), [{ command: `${pm2Command} start "${path.join(skillDir, 'ecosystem.config.cjs')}"`, component: 'demo' }]);
    });
  }
  await t.test('entry script only', t => {
    const { skillDir, calls, deps } = fixture(t, { coreEcosystem: null, componentEcosystem: false });
    assert.deepEqual(registerService({ name: 'demo', entry: 'service.js', skillDir, type: 'pm2' }, deps), { success: true });
    assert.deepEqual(starts(calls), [{ command: `${pm2Command} start "${path.join(skillDir, 'service.js')}" --name "zylos-demo"`, component: 'demo' }]);
  });
});

test('zylos upgrade restarts a host component service from the Core ecosystem', t => {
  const { skillDir, calls, deps } = fixture(t);
  const result = step8_startService({ component: 'demo', skillDir, serviceWasRunning: true }, deps);
  assert.equal(result.status, 'done', result.error);
  assert.deepEqual(starts(calls).map(call => call.command), [`${pm2Command} start "${coreEcosystem}" --only "zylos-demo" --update-env 2>/dev/null`]);
});

test('zylos upgrade without a Core ecosystem that knows the component passes the identity to PM2 itself', async t => {
  for (const core of ['legacy', 'broken']) {
    await t.test(`own ecosystem, Core ecosystem ${core}`, t => {
      const { skillDir, calls, deps } = fixture(t, { coreEcosystem: core, existingService: true });
      const result = step8_startService({ component: 'demo', skillDir, serviceWasRunning: true }, deps);
      assert.equal(result.status, 'done', result.error);
      assert.deepEqual(starts(calls), [{
        command: `${pm2Command} start "${path.join(skillDir, 'ecosystem.config.cjs')}" --only "zylos-demo" --update-env 2>/dev/null`, component: 'demo',
      }]);
    });
  }
  await t.test('filtered app of a Core ecosystem that predates the injection', t => {
    const { skillDir, calls, deps } = fixture(t, {
      coreEcosystem: 'legacy-filtered', componentEcosystem: false, existingService: true,
    });
    const result = step8_startService({ component: 'demo', skillDir, serviceWasRunning: true }, deps);
    assert.equal(result.status, 'done', result.error);
    assert.deepEqual(starts(calls), [{ command: `${pm2Command} start "${coreEcosystem}" --only "zylos-demo" --update-env 2>/dev/null`, component: 'demo' }]);
  });
  await t.test('entry script only', t => {
    const { skillDir, calls, deps, startsWithEnvironment } = fixture(t, {
      coreEcosystem: null, componentEcosystem: false, existingService: true,
    });
    const result = step8_startService({ component: 'demo', skillDir, serviceWasRunning: true }, deps);
    assert.equal(result.status, 'done', result.error);
    assert.deepEqual(starts(calls), [{ command: `${toolPath('pm2')} start ${path.join(skillDir, 'service.js')} --name zylos-demo`, component: 'demo' }]);
    assert.equal(startsWithEnvironment[0].DEPLOYED, 'before');
    assert.equal(startsWithEnvironment[0].OPENAI_TEST, undefined);
  });
});
