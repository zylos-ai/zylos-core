import test from 'node:test';
import assert from 'node:assert/strict';
import Database from '../../comm-bridge/scripts/sqlite-driver.js';
import { scheduleEnv } from './fixtures/schedule-env.js';

// Integration: the real schedule reader and SQLite WAL database, with a second
// real connection committing between SELECTs. The driver wrapper only observes
// SQL through better-sqlite3's verbose callback; it never changes SQL or results.
// Run for changes to schedule snapshot/query boundaries; skip rendering-only
// edits. scheduleEnv asserts/prints isolated HOME, ZYLOS_DIR, PM2_HOME, short
// TMPDIR, private tmux directory and database paths before creating the schema.
// No PM2, tmux, network or live installation access. All connections and fixture
// directories are removed by teardown, including failed reads.
const NOW = 1800000000;
let importCase = 0;

async function fixture(t) {
  const f = scheduleEnv(t);
  f.agent(['list']);
  const writer = f.open();
  assert.equal(writer.pragma('journal_mode = WAL', { simple: true }), 'wal');
  const insert = writer.prepare(`INSERT INTO tasks
    (id, name, prompt, type, status, next_run_at, created_at, updated_at)
    VALUES (?, ?, ?, 'one-time', ?, ?, ?, ?)`);
  const task = (id, status = 'pending') => insert.run(id, id, `Prompt ${id}`, status, NOW + 60, NOW, NOW);
  let beforeQuery = null;
  t.mock.module('../../comm-bridge/scripts/sqlite-driver.js', {
    defaultExport: function ObservedDatabase(file, options) {
      assert.equal(file, f.dbPath);
      assert.equal(options.readonly, true);
      return new Database(file, { ...options, verbose: sql => beforeQuery?.(sql) });
    },
  });
  const { createScheduleRead, scheduleListQuery } = await import(`../src/lib/workbench/schedule-read.js?snapshot=${++importCase}`);
  const reader = createScheduleRead({ zylosDir: f.zylosDir, now: () => NOW * 1000, scheduleTz: async () => ({ tz: 'UTC' }) });
  const query = params => scheduleListQuery(new URLSearchParams(params));
  return { ...f, writer, task, reader, query, onQuery: fn => { beforeQuery = fn; } };
}

test('a failed snapshot read releases its transaction and connection', async t => {
  const f = await fixture(t);
  f.task('pending');
  f.onQuery(sql => {
    if (!sql.startsWith('SELECT status, count(*)')) return;
    f.onQuery(null);
    throw Error('read interrupted');
  });
  await assert.rejects(f.reader.read(), error => error.statusCode === 503 && error.code === 'unavailable');
  const checkpoint = f.writer.pragma('wal_checkpoint(TRUNCATE)');
  assert.equal(checkpoint[0].busy, 0);
  f.writer.prepare("UPDATE tasks SET status = 'completed' WHERE id = 'pending'").run();
  const page = await f.reader.read(undefined, f.query({ status: 'completed' }));
  assert.equal(page.counts.completed, 1);
  assert.equal(page.items[0].status, 'completed');
});

test('the list preview expires and refreshes with the enabled schedules or time zone', async t => {
  const f = scheduleEnv(t);
  f.agent(['list']);
  const db = f.open();
  const add = db.prepare(`INSERT INTO tasks
    (id, name, prompt, type, status, cron_expression, next_run_at, created_at, updated_at)
    VALUES (?, ?, 'Prompt', 'recurring', 'pending', '0 8 * * *', ?, ?, ?)`);
  add.run('daily', 'Daily', NOW + 86400, NOW, NOW);
  let at = NOW * 1000;
  let tz = 'UTC';
  const cronModule = 'data:text/javascript,' + encodeURIComponent(`
    export let reads = 0;
    export function createCronIterator(expression, tz, from) {
      reads++;
      let next = from.getTime() / 1000;
      return { next() { return next += 86400; } };
    }
  `);
  const cron = await import(cronModule);
  const { createScheduleRead, scheduleListQuery } = await import('../src/lib/workbench/schedule-read.js');
  const reader = createScheduleRead({ zylosDir: f.zylosDir, now: () => at, scheduleTz: async () => ({ tz }), cronModule });
  // Exclude enabled rows from the page so the counter only measures the list-wide preview.
  const query = scheduleListQuery(new URLSearchParams({ status: 'completed' }));
  const read = () => reader.read(undefined, query);

  const first = await read();
  assert.equal(first.kpi.next24h, 1);
  assert.equal(cron.reads, 1);
  at += 59_999;
  db.prepare("UPDATE tasks SET name = 'Renamed', priority = 2 WHERE id = 'daily'").run();
  const hit = await read();
  assert.equal(cron.reads, 1);
  assert.deepEqual(hit.timelineTasks, [{ ...first.timelineTasks[0], name: 'Renamed', priority: 2 }]);

  at++;
  assert.equal((await read()).kpi.next24h, 1);
  assert.equal(cron.reads, 2);
  db.prepare("UPDATE tasks SET cron_expression = '0 10 * * *' WHERE id = 'daily'").run();
  await read();
  assert.equal(cron.reads, 3);
  db.prepare("UPDATE tasks SET status = 'paused' WHERE id = 'daily'").run();
  assert.equal((await read()).kpi.next24h, 0);
  assert.equal(cron.reads, 3);
  add.run('new', 'New', NOW + 86400, NOW, NOW);
  assert.equal((await read()).timelineTasks[0].id, 'new');
  assert.equal(cron.reads, 4);

  tz = 'America/New_York';
  await read();
  assert.equal(cron.reads, 5);

  db.prepare(`INSERT INTO tasks
    (id, name, prompt, type, status, interval_seconds, next_run_at, created_at, updated_at)
    VALUES ('interval', 'Interval', 'Prompt', 'interval', 'pending', ?, ?, ?, ?)`)
    .run(6 * 3600, NOW + 3600, NOW, NOW);
  const withInterval = await read();
  assert.equal(withInterval.kpi.next24h, 5);
  assert.deepEqual(withInterval.timelineTasks.find(task => task.id === 'interval')?.nextRuns.in24h,
    [1, 7, 13, 19].map(hours => NOW + hours * 3600));
});
