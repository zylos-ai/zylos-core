import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from '../../../comm-bridge/scripts/sqlite-driver.js';

const CLI_PATH = fileURLToPath(new URL('../cli.js', import.meta.url));

function cli(args, env = {}) {
  return execFileSync('node', [CLI_PATH, ...args], {
    env: { ...process.env, ...env },
    stdio: 'pipe',
    encoding: 'utf8'
  });
}

/** Run the CLI and return { stdout, stderr, status } without throwing on a non-zero exit */
function cliRaw(args, env = {}) {
  const { stdout, stderr, status } = spawnSync('node', [CLI_PATH, ...args], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 10000
  });
  return { stdout, stderr, status };
}

function withTmpDir(fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scheduler-cli-'));
  const home = path.join(tmpDir, 'home');
  const zylos = path.join(home, 'zylos');
  const shortTmp = path.join(tmpDir, 'tmp');
  const dbPath = path.join(zylos, 'scheduler', 'scheduler.db');
  const env = { HOME: home, ZYLOS_DIR: zylos, PM2_HOME: path.join(home, '.pm2'), TMPDIR: shortTmp,
    TMUX_TMPDIR: shortTmp, TZ: 'UTC', ZYLOS_SESSION_GROUP: 'origin' };
  fs.mkdirSync(shortTmp, { recursive: true });
  for (const name of ['telegram', 'multica']) fs.mkdirSync(path.join(zylos, '.claude/skills', name), { recursive: true });
  // Covers the real CLI entry and text behavior; run for scheduler CLI changes, skip unrelated UI work.
  // No tmux or PM2 is called; all child environment paths and the database are private and removed below.
  for (const target of [env.HOME, env.ZYLOS_DIR, env.PM2_HOME, env.TMPDIR, dbPath]) assert.ok(target.startsWith(tmpDir + path.sep));
  console.log(JSON.stringify({ schedulerCliFixture: tmpDir, ...env, database: dbPath }));
  try {
    return fn({ tmpDir, dbPath, env });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

describe('cli add', () => {
  it('creates a cron task with correct timezone column', () => {
    withTmpDir(({ dbPath, env }) => {
      cli(['add', 'test cron task', '--cron', '0 9 * * *'], env);
      const db = new Database(dbPath);
      try {
        const task = db.prepare('SELECT * FROM tasks LIMIT 1').get();
        assert.equal(task.type, 'recurring');
        assert.equal(task.timezone, 'UTC');
        assert.equal(task.cron_expression, '0 9 * * *');
        assert.equal(task.status, 'pending');
        assert.equal(task.priority, 3);
      } finally {
        db.close();
      }
    });
  });

  it('sets require_idle and reply fields via --block-queue-until-idle', () => {
    withTmpDir(({ dbPath, env }) => {
      cli(['add', 'idle task', '--cron', '0 2 * * *', '--block-queue-until-idle',
           '--reply-channel', 'telegram', '--reply-endpoint', '12345'], env);
      const db = new Database(dbPath);
      try {
        const task = db.prepare('SELECT * FROM tasks LIMIT 1').get();
        assert.equal(task.require_idle, 1);
        assert.equal(task.reply_channel, 'telegram');
        assert.equal(task.reply_endpoint, '12345');
      } finally {
        db.close();
      }
    });
  });

});

describe('cli list --name', () => {
  it('matches the exact name, with "*" as the only wildcard', () => {
    withTmpDir(({ env }) => {
      for (const name of ['digest', 'Digest', 'digest-morning-1', 'digest-morning-2', 'digest-evening-1',
        'job?', 'jobX', '[a]job', 'ajob', '100%_done', '100xxdone']) {
        cli(['add', 'named task', '--in', '30 minutes', '--name', name], env);
      }

      const names = pattern => JSON.parse(cli(['list', '--json', '--name', pattern], env)).map(r => r.name).sort();
      assert.deepEqual(names('digest'), ['digest']);
      assert.deepEqual(names('digest-morning-*'), ['digest-morning-1', 'digest-morning-2']);
      assert.deepEqual(names('*-1'), ['digest-evening-1', 'digest-morning-1']);
      assert.deepEqual(names('job?'), ['job?']);
      assert.deepEqual(names('[a]job'), ['[a]job']);
      assert.deepEqual(names('100%_done'), ['100%_done']);
      assert.deepEqual(names('missing'), []);

      const text = cli(['list', '--name', 'digest'], env);
      assert.ok(text.includes('| digest\n'));
      assert.ok(!text.includes('| Digest'));
      assert.ok(!text.includes('digest-morning'));
    });
  });

  it('fails on an empty pattern instead of listing every task', () => {
    withTmpDir(({ env }) => {
      cli(['add', 'named task', '--in', '30 minutes', '--name', 'digest'], env);
      for (const args of [['list', '--name', ''], ['list', '--name']]) {
        const { stdout, stderr, status } = cliRaw(args, env);
        assert.equal(status, 1);
        assert.equal(stdout, '');
        assert.match(stderr, /--name requires a non-empty pattern/);
      }
      const json = cliRaw(['list', '--json', '--name', ''], env);
      assert.equal(json.status, 1);
      assert.equal(JSON.parse(json.stdout).error.code, 'INVALID_ARGS');
    });
  });
});

describe('cli info', () => {
  function taskRow(dbPath, name) {
    const db = new Database(dbPath);
    try {
      return db.prepare('SELECT * FROM tasks WHERE name = ?').get(name);
    } finally {
      db.close();
    }
  }

  it('finds a task by ID prefix or the get alias, including completed one-time tasks', () => {
    withTmpDir(({ dbPath, env }) => {
      cli(['add', 'finished task', '--in', '30 minutes', '--name', 'finished'], env);
      const { id } = taskRow(dbPath, 'finished');
      const db = new Database(dbPath);
      try {
        db.prepare(`UPDATE tasks SET status = 'completed' WHERE id = ?`).run(id);
      } finally {
        db.close();
      }

      assert.deepEqual(JSON.parse(cli(['list', '--json'], env)), []);
      assert.deepEqual(JSON.parse(cli(['info', id.substring(0, 10), '--json'], env)), taskRow(dbPath, 'finished'));
      assert.equal(JSON.parse(cli(['get', id, '--json'], env)).status, 'completed');
      assert.ok(cli(['info', id], env).includes('Next run:       done'));
    });
  });

  it('prints a readable summary with the full prompt, command and last error', () => {
    withTmpDir(({ dbPath, env }) => {
      const prompt = 'line one of a prompt that is longer than the eighty characters list shows\nline two';
      cli(['add', prompt, '--every', '2 hours', '--name', 'two-line', '--block-queue-until-idle'], env);
      cli(['add', '--cron', '0 8 * * *', '--name', 'disk-check', '--command', 'sh "$ZYLOS_DIR/check.sh"',
        '--timeout', '5 minutes'], env);
      const interval = taskRow(dbPath, 'two-line');
      const script = taskRow(dbPath, 'disk-check');

      const output = cli(['info', interval.id], env);
      assert.ok(output.includes(`Task ${interval.id} (TZ: UTC)`));
      assert.ok(output.includes('Name:           two-line'));
      assert.ok(output.includes('Type:           interval'));
      assert.ok(output.includes('Schedule:       every 7200s'));
      assert.ok(output.includes('Block queue:    until idle'));
      assert.ok(output.includes('Reply:          none'));
      assert.ok(output.includes('Last run:       never'));
      assert.ok(output.includes(`  Prompt:\n    line one of a prompt that is longer than the eighty characters list shows\n    line two\n`));
      assert.ok(!output.includes('Command:'));
      assert.ok(!output.includes('Last error'));

      const db = new Database(dbPath);
      try {
        db.prepare(`UPDATE tasks SET status = 'failed', last_error = 'EXIT_3', failed_at = 1767258000 WHERE id = ?`).run(script.id);
      } finally {
        db.close();
      }
      const scriptOutput = cli(['info', script.id], env);
      assert.ok(scriptOutput.includes('Schedule:       Every day at 8:00 AM (cron 0 8 * * *)'));
      assert.ok(scriptOutput.includes('Status:         failed'));
      assert.ok(scriptOutput.includes('Timeout:        300s\n'));
      assert.ok(scriptOutput.includes('Last error:     EXIT_3 (Jan 1, 2026, 09:00)'));
      assert.ok(scriptOutput.includes('  Command:\n    sh "$ZYLOS_DIR/check.sh"\n'));
      assert.ok(!scriptOutput.includes('Prompt:'));
    });
  });

  it('exits 1 for a missing task, an ambiguous prefix and a missing id', () => {
    withTmpDir(({ env }) => {
      cli(['add', 'first', '--in', '30 minutes'], env);
      cli(['add', 'second', '--in', '30 minutes'], env);

      for (const [args, message] of [
        [['info', 'task-does-not-exist'], /Task not found: task-does-not-exist/],
        [['info', 'task-'], /Ambiguous task ID prefix 'task-'/],
        [['info'], /Task ID is required/],
      ]) {
        const { stdout, stderr, status } = cliRaw(args, env);
        assert.equal(status, 1);
        assert.equal(stdout, '');
        assert.match(stderr, message);
      }

      const json = cliRaw(['info', 'task-', '--json'], env);
      assert.equal(json.status, 1);
      const { error } = JSON.parse(json.stdout);
      assert.equal(error.code, 'TASK_AMBIGUOUS');
      assert.equal(error.matches.length, 2);
    });
  });
});
