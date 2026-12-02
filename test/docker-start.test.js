import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const startupScript = new URL('../docker/start.sh', import.meta.url);

// Exercise the real bootstrap with private HOME and stand-ins for PM2 and
// the installer. Run for Docker startup changes. No network or daemon.
function start(t, { saved = false, installerSaves = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'docker-start-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dump = path.join(home, '.pm2/dump.pm2');
  const log = path.join(home, 'calls');
  const startup = path.join(home, 'start.sh');
  fs.mkdirSync(path.dirname(dump));
  if (saved) fs.writeFileSync(dump, '[]');
  fs.copyFileSync(startupScript, startup);
  fs.writeFileSync(path.join(home, 'install.sh'), `#!/bin/sh
printf 'install %s\\n' "$*" >> "$HOME/calls"
${installerSaves ? 'printf "[]" > "$HOME/.pm2/dump.pm2"' : ''}
exit 1
`, { mode: 0o700 });
  fs.writeFileSync(path.join(home, 'pm2'), `#!/bin/sh
printf 'pm2 %s\\n' "$*" >> "$HOME/calls"
`, { mode: 0o700 });
  const result = spawnSync('/bin/sh', [startup], {
    cwd: home, env: { HOME: home, PATH: `${home}:/usr/bin:/bin` },
    encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  return { ...result, calls: fs.readFileSync(log, 'utf8').trim().split('\n') };
}

test('a saved PM2 list resumes without reinstalling', t => {
  const result = start(t, { saved: true });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, ['pm2 resurrect --no-daemon']);
});

test('initial startup restores saved services even if the installer reports partial completion', t => {
  const result = start(t, { installerSaves: true });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, ['install --yes --quiet', 'pm2 kill', 'pm2 resurrect --no-daemon']);
});

test('initial startup exits for retry when installation saves no PM2 list', t => {
  const result = start(t);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /did not save a PM2 process list/);
  assert.deepEqual(result.calls, ['install --yes --quiet']);
});
