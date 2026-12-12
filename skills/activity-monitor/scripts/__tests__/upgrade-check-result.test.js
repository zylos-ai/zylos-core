import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const SCRIPT = path.resolve('skills/activity-monitor/scripts/upgrade-check.js');

// Fixture instance: zylos reports core 0.9.2, git lists v0.9.3 and v1.0.0 for every repository (core stays on its major version), and C4 records its arguments.
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-check-result-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'fixture-bin');
  for (const dir of [bin, 'activity-monitor', '.zylos', 'tmp', 'pm2', '.claude/skills/comm-bridge/scripts']) {
    fs.mkdirSync(path.resolve(root, dir), { recursive: true });
  }
  fs.writeFileSync(path.join(root, '.zylos/components.json'), JSON.stringify({
    telegram: { repo: 'zylos-ai/zylos-telegram', version: '0.9.0' },
    pages: { repo: 'zylos-ai/zylos-pages', version: '1.0.0' },
  }));
  fs.writeFileSync(path.join(root, '.zylos/config.json'), JSON.stringify({ session_mode: 'single' }));
  fs.writeFileSync(path.join(bin, 'zylos'), "#!/bin/sh\nprintf '%s\\n' '0.9.2'\n", { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'git'), "#!/bin/sh\nprintf 'x\\trefs/tags/v1.0.0\\nx\\trefs/tags/v0.9.3\\n'\n", { mode: 0o755 });
  fs.writeFileSync(path.join(root, '.claude/skills/comm-bridge/scripts/c4-control.js'), `
    import fs from 'node:fs';
    fs.writeFileSync(process.env.UPGRADE_CHECK_CAPTURE, JSON.stringify(process.argv.slice(2)));
    process.stdout.write('control 12\\n');
  `);
  const env = { ...process.env, HOME: root, ZYLOS_DIR: root, PM2_HOME: path.join(root, 'pm2'), TMPDIR: path.join(root, 'tmp'),
    PATH: `${bin}:${process.env.PATH}`, UPGRADE_CHECK_CAPTURE: path.join(root, 'control.json') };
  console.log(JSON.stringify({ HOME: root, ZYLOS_DIR: root, PM2_HOME: env.PM2_HOME, TMPDIR: env.TMPDIR, tmux: 'unused', databases: 'unused; C4 fixture captures arguments only' }));
  return {
    run: args => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env }),
    result: () => JSON.parse(fs.readFileSync(path.join(root, 'activity-monitor/upgrade-check-result.json'), 'utf8')),
    notified: () => fs.existsSync(env.UPGRADE_CHECK_CAPTURE),
  };
}

// Boundary: the result file Dashboard reads and the two ways the check runs (the daily run notifies, Dashboard's
// check-only run must not). Run when upgrade-check.js or the result format changes; skip for unrelated monitor work.
test('every upgrade check writes the result file; only the daily run notifies', t => {
  const checkOnly = fixture(t);
  const quiet = checkOnly.run(['--no-notify']);
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.equal(checkOnly.notified(), false);
  const written = checkOnly.result();
  assert.equal(written.version, 1);
  assert.ok(!Number.isNaN(Date.parse(written.checkedAt)));
  assert.deepEqual(written.core, { current: '0.9.2', latest: '0.9.3', updateAvailable: true });
  assert.deepEqual(written.components, {
    telegram: { current: '0.9.0', latest: '1.0.0', updateAvailable: true },
    pages: { current: '1.0.0', latest: '1.0.0', updateAvailable: false },
  });
  assert.deepEqual(written.failed, []);

  const daily = fixture(t);
  const loud = daily.run([]);
  assert.equal(loud.status, 0, loud.stderr);
  assert.equal(daily.notified(), true);
  assert.deepEqual(daily.result().components, written.components);
});
