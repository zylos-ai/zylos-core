import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('../', import.meta.url));
const pm2Cli = path.join(repository, 'node_modules/pm2/bin/pm2');

test('the frozen recovery copy strips the same PM2 registration keys as the CLI', () => {
  const keys = file => {
    const source = fs.readFileSync(path.join(repository, 'cli/lib', file), 'utf8');
    const match = source.match(/^const PM2_APP_ENV_KEYS = \[([\s\S]*?)^\];/m);
    assert.ok(match, `missing PM2 registration keys in ${file}`);
    return [...match[1].matchAll(/'([^']+)'/g)].map(([, key]) => key).sort();
  };
  assert.deepEqual(keys('upgrade-maintenance.cjs'), keys('pm2.js'));
});

function fixture(t, target, { filtered = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pml-'));
  const pm2Home = path.join(root, 'pm2-home');
  const zylosDir = path.join(root, 'zylos');
  const skills = path.join(zylosDir, '.claude/skills');
  const dashboard = path.join(skills, 'dashboard');
  const caller = path.join(root, 'caller.mjs');
  const script = path.join(dashboard, 'src/index.js');
  const ecosystem = path.join(zylosDir, 'pm2/ecosystem.config.cjs');
  const env = {
    HOME: root, PM2_HOME: pm2Home, TMPDIR: root, ZYLOS_DIR: zylosDir, TZ: 'Asia/Singapore',
    PATH: [path.join(repository, 'node_modules/.bin'), path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
  };
  for (const dir of [pm2Home, path.dirname(ecosystem), path.dirname(script), path.join(dashboard, 'hooks')]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const pm2 = (...args) => execFileSync(process.execPath, [pm2Cli, ...args], {
    env, cwd: root, encoding: 'utf8', timeout: 8_000,
  });
  const list = () => JSON.parse(pm2('jlist').replace(/^[\s\S]*?(?=^\[)/m, ''));
  t.after(() => {
    if (fs.existsSync(path.join(pm2Home, 'rpc.sock'))) pm2('kill');
    fs.rmSync(root, { recursive: true, force: true });
  });
  const serviceSource = 'setInterval(() => {}, 1000);\n';
  fs.writeFileSync(caller, serviceSource);
  fs.writeFileSync(script, serviceSource);
  fs.writeFileSync(path.join(dashboard, 'hooks/post-install.js'), '');
  fs.writeFileSync(ecosystem, `module.exports = ${JSON.stringify({ apps: [
    { name: 'fixture-caller', script: caller, interpreter: process.execPath, kill_timeout: 7000 },
    {
      name: target, script, cwd: dashboard, interpreter: process.execPath, kill_timeout: 3000,
      ...(filtered ? { filter_env: ['FIXTURE_PRIVATE_'] } : {}),
      ...(target === 'zylos-demo' ? {
        args: [path.join(skills, 'cli/lib/sandbox/runner.js'), JSON.stringify({ name: 'demo', root: zylosDir })],
      } : {}),
    },
  ] })};\n`);
  pm2('start', ecosystem, '--only', 'fixture-caller');
  const original = list().find(app => app.name === 'fixture-caller');
  assert.ok(original?.pid > 0);
  const run = (operation, inherited = true) => execFileSync(process.execPath, [
    '--input-type=module', '-e', operation, zylosDir, ecosystem, target, skills, script,
  ], {
    cwd: repository, encoding: 'utf8', timeout: 18_000,
    env: {
      ...env, CORE_PM2_TEST_SETTING: 'retained',
      ...(inherited ? { pm_id: String(original.pm_id), kill_timeout: String(original.pm2_env.kill_timeout) } : {}),
    },
  });
  function assertRegistration() {
    const apps = list();
    const current = apps.find(app => app.name === 'fixture-caller');
    const service = apps.find(app => app.name === target);
    assert.equal(current?.pid, original.pid, 'the caller stays registered');
    assert.equal(current.pm_id, original.pm_id);
    assert.ok(service?.pid > 0);
    assert.notEqual(service.pm_id, original.pm_id);
    assert.equal(service.pm2_env.kill_timeout, 3000);
    assert.equal(service.pm2_env.env.CORE_PM2_TEST_SETTING, 'retained');
  }
  return { pm2, ecosystem, run, assertRegistration };
}

const linux = { skip: process.platform !== 'linux' && 'needs Linux and a private PM2 daemon', timeout: 30_000 };

for (const entry of ['applyDashboardRegistration', 'restoreDashboardService']) {
  test(`Dashboard ${entry} preserves the target PM2 registration`, linux, t => {
    const f = fixture(t, 'zylos-dashboard');
    f.run(`
      import assert from 'node:assert/strict';
      import { ${entry} } from './cli/lib/dashboard-install.js';
      assert.deepEqual(${entry}({ zylosDir: process.argv[1] }), { state: 'done' });
    `);
    f.assertRegistration();
  });
}

test('Gateway startup preserves the target PM2 registration', linux, t => {
  const f = fixture(t, 'sandbox-gateway');
  f.run(`
    import assert from 'node:assert/strict';
    import { ensureSandboxGateway } from './cli/lib/sandbox/gateway-lifecycle.js';
    assert.equal((await ensureSandboxGateway(process.argv[1], {
      restart: true, request: async () => ({ status: 200 }),
    })).status, 200);
  `);
  f.assertRegistration();
});

test('Sandbox upgrade startup preserves the target PM2 registration', linux, t => {
  const f = fixture(t, 'zylos-demo');
  f.run(`
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import { previewComponentProfile } from './cli/lib/sandbox/profile.js';
    import { sandboxSocketDir } from './cli/lib/sandbox/run-record.js';
    import { commitComponentUpgrade } from './cli/lib/sandbox/upgrade-transaction.js';

    const [root, , , skills, script] = process.argv.slice(1);
    const name = 'demo';
    const opId = 'test-operation';
    const live = path.join(skills, name);
    const stagingDir = path.join(root, '.zylos/staging', name + '-' + opId);
    const data = path.join(root, 'components', name);
    const profiles = path.join(root, 'sandbox/profiles/components');
    const runDir = path.join(root, 'sandbox/run');
    for (const dir of [live, stagingDir, data, profiles, runDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const targetProfile = { ...previewComponentProfile(root, name, live).profile, enabled: true, autoUpgrade: true };
    fs.writeFileSync(path.join(profiles, name + '.json'), JSON.stringify(targetProfile), { mode: 0o600 });
    const id = 'ready';
    const bootId = 'fixture-boot';
    const startTime = '1234';
    fs.writeFileSync(script, \`
      const fs = require('node:fs');
      const record = \${JSON.stringify({
        id, bootId, kind: 'component', target: 'component:demo', state: 'running',
        socketDir: sandboxSocketDir(root, id), profileHash: 'a'.repeat(64),
        runnerPidStartTime: startTime, childPidStartTime: startTime, innerPidStartTime: startTime,
        startedAt: 'fixture', lastError: null,
      })};
      for (const key of ['runnerPid', 'pgid', 'childPid', 'innerPid']) record[key] = process.pid;
      fs.writeFileSync(\${JSON.stringify(path.join(runDir, id + '.json'))}, JSON.stringify(record));
      setInterval(() => {}, 1000);
    \`);
    // Simulate sandbox process identity while exercising the real upgrade and PM2 paths.
    const read = fs.promises.readFile.bind(fs.promises);
    fs.promises.readFile = (file, ...args) => {
      if (file === '/proc/sys/kernel/random/boot_id') return Promise.resolve(bootId);
      const pid = /^\\/proc\\/(\\d+)\\/stat$/.exec(file)?.[1];
      if (pid) {
        const fields = Array(20).fill('0');
        fields[0] = 'S';
        fields[2] = pid;
        fields[19] = startTime;
        return Promise.resolve(pid + ' (fixture) ' + fields.join(' '));
      }
      return read(file, ...args);
    };
    const result = await commitComponentUpgrade(root, name, {
      opId, stagingDir, targetProfile, serviceName: 'zylos-demo', previousServiceName: null, checkEligibility() {},
    }, {
      boot: () => bootId, stat: () => ({ startTime }), drain: async () => {},
      reconcile: async () => ({ action: 'skipped', success: true }), alert: assert.fail,
    });
    assert.equal(result.status, 'upgraded');
  `);
  f.assertRegistration();
});

test('Core recovery by name preserves the target PM2 registration', linux, t => {
  const f = fixture(t, 'fixture-service');
  f.pm2('start', f.ecosystem, '--only', 'fixture-service');
  f.run(`
    import maintenance from './cli/lib/upgrade-maintenance.cjs';
    maintenance.restartService(process.argv[3]);
  `);
  f.assertRegistration();
});

for (const inherited of [false, true]) {
  test(`Core recovery starts a missing filtered service with ${inherited ? 'a PM2' : 'a clean'} caller environment`, linux, t => {
    const f = fixture(t, 'fixture-service', { filtered: true });
    f.run(`
      import maintenance from './cli/lib/upgrade-maintenance.cjs';
      const [zylosDir, ecosystem, name, skillsDir, script] = process.argv.slice(1);
      maintenance.start({
        zylosDir, skillsDir,
        initialIdentity: { ecosystemHash: maintenance.hash(ecosystem) },
        originalServices: [{ name, script }],
      });
    `, inherited);
    f.assertRegistration();
  });
}
