import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('../', import.meta.url));
const pm2Cli = path.join(repository, 'node_modules/pm2/bin/pm2');
const pm2Package = path.resolve(pm2Cli, '../../package.json');
const helper = new URL('../cli/lib/pm2.js', import.meta.url).href;

// The default Linux suite runs this test under a dedicated test user or in
// an isolated container. Use the locked node_modules/pm2 and synthetic scripts.
// A fresh mkdtemp root holds HOME, PM2_HOME, TMPDIR and ZYLOS_DIR. The private
// daemon gets an explicit environment with no inherited process.env or ZYLOS_*
// values. The fixture uses no tmux or database.
// Allow 30 s for the test, 8 s per direct PM2 command, and 12 s for the helper
// subprocess. Cleanup kills the private daemon, checks fixture PIDs and start
// times to confirm exit, then removes the temporary root.
test('a PM2 service can restart a filtered ecosystem app without replacing its own registration', {
  skip: process.platform !== 'linux' && 'needs Linux /proc and a private PM2 daemon',
  timeout: 30_000,
}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pme-'));
  const pm2Home = path.join(root, 'pm2');
  const tmp = path.join(root, 'tmp');
  const zylosDir = path.join(root, 'zylos');
  const callerDir = path.join(root, 'caller');
  const env = {
    HOME: root, PM2_HOME: pm2Home, TMPDIR: tmp, ZYLOS_DIR: zylosDir,
    PATH: [path.join(repository, 'node_modules/.bin'), path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    TZ: 'Asia/Singapore', CORE_PM2_TEST_SETTING: 'from-caller',
  };
  for (const dir of [pm2Home, tmp, zylosDir, callerDir]) fs.mkdirSync(dir);
  assert.equal(fs.realpathSync(pm2Home), path.join(fs.realpathSync(root), 'pm2'));
  const pm2 = (...args) => execFileSync(process.execPath, [pm2Cli, ...args], { cwd: root, env, encoding: 'utf8', timeout: 8_000 });
  const list = () => JSON.parse(pm2('jlist'));
  t.diagnostic(`PM2 ${JSON.parse(fs.readFileSync(pm2Package, 'utf8')).version}`);

  const source = path.join(root, 'caller.mjs');
  const target = path.join(root, 'component.mjs');
  const config = path.join(root, 'ecosystem.config.cjs');
  const ready = path.join(root, 'caller.json');
  const startTime = pid => {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return fields[0] === 'Z' ? null : fields[19];
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') return null;
      throw error;
    }
  };
  const original = new Map();
  t.after(async () => {
    try {
      if (fs.existsSync(path.join(pm2Home, 'rpc.sock'))) pm2('kill');
    } finally {
      // The baseline can leave its original fixture process outside PM2's list.
      for (const [pid, start] of original) {
        if (start && startTime(pid) === start) process.kill(pid, 'SIGTERM');
        for (let i = 0; i < 40 && startTime(pid) === start; i++) await sleep(25);
        assert.notEqual(startTime(pid), start, `fixture PID ${pid} did not exit`);
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  fs.writeFileSync(source, `
    import fs from 'node:fs';
    const ready = ${JSON.stringify(ready)};
    const temporary = ready + '.' + process.pid;
    fs.writeFileSync(temporary, JSON.stringify(process.env), { mode: 0o600 });
    fs.renameSync(temporary, ready);
    setInterval(() => {}, 1000);
  `);
  fs.writeFileSync(target, 'setInterval(() => {}, 1000);\n');
  fs.writeFileSync(config, `module.exports = ${JSON.stringify({apps: [
    {
      name: 'fixture-caller', script: source, interpreter: process.execPath, cwd: callerDir,
      restart_delay: 100,
      env: { filter_env: 'CALLER_PRIVATE_', km_link: 'false', PM2_INTERACTOR_PROCESSING: 'true' },
    },
    { name: 'fixture-component', script: target, interpreter: process.execPath, filter_env: ['FIXTURE_PRIVATE_'], restart_delay: 5000 },
  ]})};\n`);

  // The daemon starts with only fixture environment and belongs to this runner.
  pm2('start', config, '--only', 'fixture-caller');
  const initial = list().find(app => app.name === 'fixture-caller');
  assert.ok(initial?.pid > 0);
  const initialStart = startTime(initial.pid);
  assert.ok(initialStart, 'fixture caller must be alive before the named restart');
  original.set(initial.pid, initialStart);
  pm2('restart', 'fixture-caller');
  const before = list().find(app => app.name === 'fixture-caller');
  assert.ok(before?.pid > 0);
  const callerStart = startTime(before.pid);
  assert.ok(callerStart, 'fixture caller must be alive before the ecosystem restart');
  original.set(before.pid, callerStart);
  for (let i = 0; i < 100; i++) {
    if (fs.existsSync(ready) && Number(JSON.parse(fs.readFileSync(ready, 'utf8')).restart_time) >= 1) break;
    await sleep(25);
  }
  const callerEnv = JSON.parse(fs.readFileSync(ready, 'utf8'));
  assert.equal(callerEnv.PM2_HOME, pm2Home);
  assert.equal(callerEnv.pm_id, String(before.pm_id));
  assert.equal(callerEnv.pm_exec_path, source);
  assert.equal(callerEnv.cwd, callerDir);
  assert.equal(callerEnv.restart_delay, '100');
  assert.ok(Number(callerEnv.restart_time) >= 1);
  assert.equal(callerEnv.filter_env, 'CALLER_PRIVATE_');
  assert.equal(callerEnv.km_link, 'false');
  assert.equal(callerEnv.PM2_INTERACTOR_PROCESSING, 'true');
  const outcome = execFileSync(process.execPath, ['--input-type=module', '-e', `
    const { restartFromEcosystem } = await import(${JSON.stringify(helper)});
    try {
      restartFromEcosystem(['fixture-component'], { ecosystemPath: process.argv[1], replace: true });
      process.stdout.write(JSON.stringify({ error: null }));
    } catch (error) {
      process.stdout.write(JSON.stringify({ error: error.message }));
    }
  `, config], { cwd: root, env: callerEnv, encoding: 'utf8', timeout: 12_000 });
  assert.equal(JSON.parse(outcome).error, null);

  const after = list();
  const caller = after.find(app => app.name === before.name);
  const component = after.find(app => app.name === 'fixture-component');
  assert.equal(caller?.pm_id, before.pm_id);
  assert.equal(caller?.pid, before.pid);
  assert.equal(caller.pm2_env.pm_exec_path, source);
  assert.equal(caller.pm2_env.restart_delay, before.pm2_env.restart_delay);
  assert.equal(startTime(caller.pid), callerStart);
  assert.ok(component?.pid > 0 && component.pid !== before.pid);
  assert.notEqual(component.pm_id, before.pm_id);
  assert.equal(component.pm2_env.pm_exec_path, target);
  assert.equal(component.pm2_env.restart_delay, 5000);
  assert.equal(component.pm2_env.restart_time, 0);
  assert.deepEqual(component.pm2_env.filter_env, ['FIXTURE_PRIVATE_']);
  assert.equal(component.pm2_env.env.CORE_PM2_TEST_SETTING, 'from-caller');
  // PM2 records its own link status on the new registration.
  assert.equal(component.pm2_env.km_link, false);
  for (const key of ['cwd', 'PM2_INTERACTOR_PROCESSING']) {
    assert.equal(Object.hasOwn(component.pm2_env, key), false, `unexpected PM2 field: ${key}`);
  }
  for (const key of [
    'cwd', 'km_link', 'PM2_INTERACTOR_PROCESSING', 'status', 'pm_uptime',
    'restart_delay', 'restart_time', 'filter_env',
  ]) {
    assert.equal(Object.hasOwn(component.pm2_env.env, key), false, `unexpected PM2 environment key: ${key}`);
  }
});
