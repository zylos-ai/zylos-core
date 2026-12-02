import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const entrypoint = fileURLToPath(new URL('../docker/entrypoint.sh', import.meta.url));

// Runs the real entrypoint with private HOME/PM2 state and stand-ins for Zylos
// and PM2. Run when container startup or daemon supervision changes. Real
// container installation, upgrade and restart are covered by Docker rehearsal.
test('container starts only missing apps and exits when its PM2 daemon dies', { skip: process.platform !== 'linux' }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'docker-entrypoint-'));
  const bin = path.join(home, 'bin');
  const pm2Home = path.join(home, '.pm2');
  const ecosystem = path.join(home, 'zylos/pm2/ecosystem.config.cjs');
  const calls = path.join(home, 'pm2-calls');
  const stderr = path.join(home, 'stderr');
  fs.mkdirSync(bin);
  fs.mkdirSync(pm2Home);
  fs.mkdirSync(path.dirname(ecosystem), { recursive: true });
  fs.writeFileSync(ecosystem, 'module.exports = {apps: [{name:"zylos-dashboard"}, {name:"scheduler"}]};\n');
  fs.writeFileSync(path.join(pm2Home, 'pm2.pid'), String(process.pid));
  fs.writeFileSync(path.join(pm2Home, 'rpc.sock'), '');

  fs.writeFileSync(path.join(bin, 'zylos'), `#!/bin/bash
set -eu
if [ "$1" = --version ]; then echo 1.0.0; exit; fi
[ "$1" = init ]
[ ! -e "$PM2_HOME/pm2.pid" ]
[ ! -e "$PM2_HOME/rpc.sock" ]
printf '%s' "$DAEMON_PID" > "$PM2_HOME/pm2.pid"
`, { mode: 0o700 });
  fs.writeFileSync(path.join(bin, 'pm2'), `#!/bin/bash
set -eu
printf '%s\\n' "$*" >> "$HOME/pm2-calls"
if [ "$1" = jlist ]; then printf '%s\\n' '[{"name":"zylos-dashboard"}]'; fi
`, { mode: 0o700 });

  const daemon = spawn('sleep', ['15'], {
    argv0: `PM2 v7.0.4: God Daemon (${pm2Home})`,
    stdio: 'ignore',
  });
  const daemonExited = once(daemon, 'exit');
  let container, containerExited;
  const stopContainer = () => {
    if (!container?.pid) return;
    try { process.kill(-container.pid, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  };
  t.after(async () => {
    stopContainer();
    daemon.kill('SIGKILL');
    await Promise.allSettled([daemonExited, containerExited]);
    fs.rmSync(home, { recursive: true, force: true });
  });
  await once(daemon, 'spawn');
  const log = fs.openSync(stderr, 'w');
  try {
    container = spawn('bash', [entrypoint], {
      cwd: home,
      stdio: ['ignore', 'pipe', log],
      env: {
        HOME: home, PM2_HOME: pm2Home, TMPDIR: home, TZ: 'Asia/Singapore',
        PATH: [bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
        ANTHROPIC_API_KEY: 'test-placeholder', DAEMON_PID: String(daemon.pid),
      },
      detached: true,
    });
  } finally {
    fs.closeSync(log);
  }
  containerExited = once(container, 'exit');
  let output = '';
  container.stdout.on('data', chunk => {
    output = (output + chunk).slice(-512);
    if (output.includes('Monitoring PM2')) {
      container.stdout.removeAllListeners('data');
      container.stdout.resume();
      daemon.kill('SIGTERM');
    }
  });
  const deadline = setTimeout(stopContainer, 10000);
  const [status] = await containerExited.finally(() => clearTimeout(deadline));
  const error = fs.readFileSync(stderr, 'utf8');
  assert.equal(status, 1, error);
  assert.match(error, /PM2 daemon exited unexpectedly/);
  assert.equal(fs.readFileSync(calls, 'utf8'), `jlist\nstart ${ecosystem} --only scheduler\nsave\n`);
});
