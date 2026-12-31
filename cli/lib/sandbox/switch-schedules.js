import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { verifiedCommandEntry } from '../bin-entries.js';
import { now } from '../../../skills/scheduler/scripts/database.js';
import { withScheduleDatabase } from '../component-schedule-tasks.js';

export function switchScheduleMatches(root, name, directory, registry, bins) {
  const data = registry[name]?.dataDir || path.join(root, 'components', name);
  const references = [directory, data];
  const names = new Map(Object.keys(bins).map(bin => [
    bin, verifiedCommandEntry(root, bin, name, registry),
  ]));
  return db => {
    const affected = [];
    const running = [];
    const tasks = db?.prepare(`
      SELECT id, name, command, status, updated_at, owner_component
      FROM tasks WHERE command IS NOT NULL ORDER BY id
    `).all() ?? [];
    for (const task of tasks) {
      if (task.owner_component === name) {
        if (task.status === 'running') running.push(task.id);
        continue;
      }
      if (task.owner_component != null) continue;
      const words = task.command
        .replace(/~\/zylos(?=\/)/g, root)
        .replace(/\$(?:ZYLOS_DIR|\{ZYLOS_DIR\})(?=\/)/g, root)
        .split(/[\s"';&|()<>=]+/);
      const direct = words.some(word => references.some(dir => word === dir || word.startsWith(dir + '/')));
      const entries = words.flatMap(word => {
        const bin = path.basename(word);
        return names.has(bin) && (word === bin || word === path.join(root, 'bin', bin)) ? [names.get(bin)] : [];
      });
      if (direct || entries.includes(false)) {
        const { id, name, command, status, updated_at } = task;
        affected.push({ id, name, command, status, updated_at });
      }
      if (task.status === 'running' && (direct || entries.length)) running.push(task.id);
    }
    return { affected, running };
  };
}

export function projectSwitchSchedules(tasks) {
  return tasks.map(({ id, name, command, status }) => [
    id, name, command, status === 'pending' || status === 'running',
  ]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

export function pauseSwitchSchedules(root, inspect, expected, record) {
  const approved = projectSwitchSchedules(expected);
  return withScheduleDatabase(root, db => {
    const pause = () => {
      const { affected, running } = inspect(db);
      if (running.length) throw Object.assign(new Error('Component schedule running: ' + running.join(', ')),
        { code: 'SCHEDULE_RUNNING' });
      if (!isDeepStrictEqual(projectSwitchSchedules(affected), approved)) {
        throw Object.assign(new Error('Switch approval does not match the current scheduled tasks'),
          { code: 'approval_mismatch' });
      }
      const pending = { stamp: now(), ids: affected.filter(task => task.status === 'pending').map(task => task.id) };
      if (!pending.ids.length) return pending;
      record(pending);
      const update = db.prepare("UPDATE tasks SET status = 'paused', updated_at = ? WHERE id = ? AND status = 'pending'");
      for (const id of pending.ids) {
        if (update.run(pending.stamp, id).changes !== 1) throw new Error('Could not pause scheduled task ' + id);
      }
      return pending;
    };
    return db ? db.transaction(pause).immediate() : pause();
  });
}

export function resumeSwitchSchedules(root, { ids, stamp }) {
  if (!ids.length) return;
  withScheduleDatabase(root, db => {
    if (!db) return;
    // A same-second manual edit can match the stamp. A successful rollback has already restored Host mode.
    const resume = db.prepare("UPDATE tasks SET status = 'pending', updated_at = ? WHERE id = ? AND status = 'paused' AND updated_at = ?");
    db.transaction(() => {
      for (const id of ids) resume.run(now(), id, stamp);
    }).immediate();
  });
}
