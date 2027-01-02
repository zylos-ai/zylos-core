import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reconcileComponentSchedules, removeComponentSchedules, withScheduleDatabase } from '../component-schedule-tasks.js';
import { pauseSwitchSchedules, resumeSwitchSchedules, switchScheduleMatches } from '../sandbox/switch-schedules.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'component-schedules-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const read = () => withScheduleDatabase(root, db => db?.prepare('SELECT * FROM tasks ORDER BY name').all() ?? []);
  return { root, read };
}

test('reconcile adds, changes and removes by ownership, preserving an owner pause', t => {
  const { root, read } = fixture(t);
  const original = { id: 'daily', intervalSeconds: 60 };
  reconcileComponentSchedules(root, 'demo', [original, { id: 'old', intervalSeconds: 100 }]);
  const [daily] = read();
  withScheduleDatabase(root, db => {
    db.prepare("UPDATE tasks SET status = 'paused' WHERE id = ?").run(daily.id);
    db.prepare(`INSERT INTO tasks (id,name,prompt,type,command,next_run_at,created_at,updated_at)
      VALUES('user','demo/daily','','interval',?,1,1,1)`).run(daily.command);
  });
  reconcileComponentSchedules(root, 'demo', [
    { id: 'daily', cron: '0 12 * * *', timeoutSeconds: 20 }, { id: 'new', intervalSeconds: 100 },
  ]);
  const rows = read();
  const updated = rows.find(row => row.id === daily.id);
  assert.equal(updated.status, 'paused');
  assert.equal(updated.cron_expression, '0 12 * * *');
  assert.equal(updated.interval_seconds, null);
  assert.equal(updated.timeout_seconds, 20);
  assert.deepEqual(rows.filter(row => row.owner_component).map(row => row.owner_schedule_id), ['daily', 'new']);
  reconcileComponentSchedules(root, 'demo', [{ id: 'daily', cron: '0 12 * * *', timeoutSeconds: 20 }, { id: 'new', intervalSeconds: 100 }]);
  assert.deepEqual(read(), rows);
  removeComponentSchedules(root, 'demo');
  assert.deepEqual(read().map(row => row.id), ['user']);
});

test('pause requires a successful operation write and rollback respects later owner edits', t => {
  const { root, read } = fixture(t);
  const directory = path.join(root, '.claude/skills/demo');
  const inspect = switchScheduleMatches(root, 'demo', directory, { demo: {} }, {});
  const expected = withScheduleDatabase(root, db => {
    const insert = db.prepare(`INSERT INTO tasks (id,name,prompt,type,command,next_run_at,created_at,updated_at)
      VALUES(?,?,'','interval',?,1,1,1)`);
    for (const id of ['original', 'edited']) insert.run(id, id, 'node ' + directory + '/run.js');
    return inspect(db).affected;
  }, { create: true });
  assert.throws(() => pauseSwitchSchedules(root, inspect, expected, () => { throw new Error('record failed'); }), /record failed/);
  assert.ok(read().every(row => row.status === 'pending'));
  let record;
  pauseSwitchSchedules(root, inspect, expected, value => { record = value; });
  assert.ok(read().every(row => row.status === 'paused'));
  withScheduleDatabase(root, db => db.prepare("UPDATE tasks SET updated_at = ? WHERE id = 'edited'").run(record.stamp + 1));
  resumeSwitchSchedules(root, record);
  assert.deepEqual(read().map(row => [row.id, row.status]), [['edited', 'paused'], ['original', 'pending']]);
});

test('only a verified generated entry is exempt from pause and it is included in the running check', async t => {
  const { rebuildCommandEntries } = await import('../bin-entries.js');
  const { root } = fixture(t);
  const directory = path.join(root, '.claude/skills/demo');
  const registry = { demo: { commandBins: { rollup: 'run.sh' } } };
  fs.mkdirSync(directory, { recursive: true });
  fs.mkdirSync(path.join(root, '.zylos'));
  fs.writeFileSync(path.join(root, '.zylos/components.json'), JSON.stringify(registry));
  fs.writeFileSync(path.join(directory, 'SKILL.md'), '---\nname: demo\nbin:\n  rollup: run.sh\n---\n');
  fs.writeFileSync(path.join(directory, 'run.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  withScheduleDatabase(root, db => {
    const commands = ['rollup', '~/zylos/bin/rollup', path.join(root, 'bin/rollup'),
      '${ZYLOS_DIR}/bin/rollup'];
    const insert = db.prepare(`INSERT INTO tasks (id,name,prompt,type,command,status,next_run_at,created_at,updated_at)
      VALUES(?,'rollup','','interval',?,'running',1,1,1)`);
    const ids = commands.map((command, index) => {
      const id = 'legacy-' + index;
      insert.run(id, command);
      return id;
    });
    const inspect = () => switchScheduleMatches(root, 'demo', directory, registry, registry.demo.commandBins)(db);
    const checkUnverified = () => {
      const { affected, running } = inspect();
      assert.deepEqual(affected.map(task => task.id), ids);
      assert.deepEqual(running, ids);
    };
    checkUnverified();
    rebuildCommandEntries(root);
    assert.deepEqual(inspect(), { affected: [], running: ids });
    const file = path.join(root, 'bin/rollup');
    fs.unlinkSync(file);
    fs.symlinkSync(path.join(directory, 'run.sh'), file);
    checkUnverified();
    fs.unlinkSync(file);
    fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    checkUnverified();
  }, { create: true });
});

test('ignores another component’s running schedule whose ID matches an unverified bin', t => {
  const { root } = fixture(t);
  const directory = path.join(root, '.claude/skills/demo');
  const registry = { demo: { commandBins: { rollup: 'run.sh' } } };
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'SKILL.md'), '---\nbin: { rollup: run.sh }\n---\n');
  fs.writeFileSync(path.join(directory, 'run.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  reconcileComponentSchedules(root, 'other', [{ id: 'rollup', intervalSeconds: 60 }]);
  withScheduleDatabase(root, db => {
    db.prepare("UPDATE tasks SET status = 'running' WHERE owner_component = ?").run('other');
    const inspect = switchScheduleMatches(root, 'demo', directory, registry, registry.demo.commandBins);
    assert.deepEqual(inspect(db), { affected: [], running: [] });
  });
});

test('new declared schedules inherit the workspace timezone and existing schedules keep theirs', t => {
  const { root, read } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2030-01-01T00:00:00Z') });
  const envFile = path.join(root, '.env');
  const cron = '0 8 * * *';
  fs.writeFileSync(envFile, 'TZ=Pacific/Honolulu\n');
  reconcileComponentSchedules(root, 'demo', [{ id: 'first', cron }]);
  fs.writeFileSync(envFile, 'TZ=Europe/Paris\n');
  reconcileComponentSchedules(root, 'demo', [{ id: 'first', cron: '0 9 * * *' }, { id: 'second', cron }]);
  const rows = read();
  assert.deepEqual(rows.map(row => [row.owner_schedule_id, row.timezone]), [
    ['first', 'Pacific/Honolulu'], ['second', 'Europe/Paris'],
  ]);
  // Honolulu is UTC−10, so 09:00 local is 19:00 UTC.
  assert.equal(rows[0].next_run_at, Date.parse('2030-01-01T19:00:00Z') / 1000);
});
