import fs from 'node:fs';
import path from 'node:path';
import { readWorkspaceTimezone } from './env.js';
import Database from '../../skills/comm-bridge/scripts/sqlite-driver.js';
import { assertCoreDatabaseAvailable, guardDatabase } from '../../skills/comm-bridge/scripts/sqlite-schema.js';
import { getNextRun } from '../../skills/scheduler/scripts/cron-utils.js';
import { generateId, now } from '../../skills/scheduler/scripts/database.js';
import * as schema from '../../skills/scheduler/scripts/schema.js';
import { validIdentifier } from '../../skills/dashboard/public/js/wb/sandbox-profile.js';

export function withScheduleDatabase(root, callback, { readonly = false, create = false } = {}) {
  const directory = path.join(root, 'scheduler');
  const file = path.join(directory, 'scheduler.db');
  if (!create && !fs.existsSync(file)) return callback(null);
  assertCoreDatabaseAvailable(root);
  if (create) fs.mkdirSync(directory, { recursive: true });
  const db = new Database(file, { readonly, fileMustExist: !create });
  try {
    guardDatabase(db, schema);
    if (create) db.pragma('journal_mode = WAL');
    return callback(db);
  } finally {
    db.close();
  }
}

export function reconcileComponentSchedules(root, name, schedules) {
  if (!validIdentifier(name)) {
    if (schedules.length) throw new Error('Invalid scheduled component name');
    return;
  }
  withScheduleDatabase(root, db => {
    if (!db) return;
    db.transaction(() => {
      const existing = db.prepare('SELECT * FROM tasks WHERE owner_component = ?').all(name);
      const byId = new Map(existing.map(task => [task.owner_schedule_id, task]));
      const timestamp = now();
      const insert = db.prepare(`
        INSERT INTO tasks (id, name, prompt, command, type, cron_expression, interval_seconds,
          timeout_seconds, next_run_at, created_at, updated_at, timezone, owner_component, owner_schedule_id)
        VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const update = db.prepare(`
        UPDATE tasks SET command = ?, type = ?, cron_expression = ?, interval_seconds = ?,
          timeout_seconds = ?, next_run_at = ?, updated_at = ? WHERE id = ?
      `);
      let workspaceTimezone;
      for (const { id, cron = null, intervalSeconds = null, timeoutSeconds = null } of schedules) {
        const task = byId.get(id);
        byId.delete(id);
        const type = cron === null ? 'interval' : 'recurring';
        const command = 'zylos component schedule-run ' + name + ' ' + id;
        const timezone = task ? task.timezone : (workspaceTimezone ??= readWorkspaceTimezone(root));
        const changedTiming = task?.type !== type || task.cron_expression !== cron ||
          task.interval_seconds !== intervalSeconds;
        const next = changedTiming
          ? cron === null ? timestamp + intervalSeconds : getNextRun(cron, timezone)
          : task.next_run_at;
        if (!task) {
          insert.run(generateId(), name + '/' + id, command, type, cron, intervalSeconds,
            timeoutSeconds, next, timestamp, timestamp, timezone, name, id);
        } else if (changedTiming || task.timeout_seconds !== timeoutSeconds || task.command !== command) {
          update.run(command, type, cron, intervalSeconds, timeoutSeconds, next, timestamp, task.id);
        }
      }
      const remove = db.prepare('DELETE FROM tasks WHERE id = ?');
      for (const task of byId.values()) remove.run(task.id);
    }).immediate();
  }, { create: schedules.length > 0 });
}

export function removeComponentSchedules(root, name) {
  withScheduleDatabase(root, db => db?.prepare('DELETE FROM tasks WHERE owner_component = ?').run(name));
}
