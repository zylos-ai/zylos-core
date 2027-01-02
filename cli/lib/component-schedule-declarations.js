import { skillCommands } from './bin-entries.js';
import { getNextRun } from '../../skills/scheduler/scripts/cron-utils.js';

export const validScheduleId = value => typeof value === 'string' && value.length > 0 && !/[^a-z0-9-]/.test(value);

function duration(value, field) {
  const parts = typeof value === 'string' && /^(\d+)([smhdw])$/.exec(value);
  const units = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };
  const seconds = parts ? Number(parts[1]) * units[parts[2]] : NaN;
  if (!Number.isSafeInteger(seconds) || seconds < 1 ||
      (field === 'timeout' && seconds * 1000 > 2 ** 31 - 1)) {
    throw new Error('Invalid schedule ' + field);
  }
  return seconds;
}

export function componentScheduleDeclarations(skill) {
  const schedules = skill?.frontmatter?.schedules;
  if (schedules === undefined) return [];
  if (!Array.isArray(schedules)) throw new Error('SKILL.md schedules must be a list');
  const bins = skillCommands(skill);
  const seen = new Set();
  return schedules.map(entry => {
    if (entry == null || Object.getPrototypeOf(entry) !== Object.prototype) {
      throw new Error('Each SKILL.md schedule must be a mapping');
    }
    const { id, cron, every, run, args = [], timeout } = entry;
    if (!validScheduleId(id) || seen.has(id)) throw new Error('Invalid or duplicate schedule id');
    seen.add(id);
    if (typeof run !== 'string' || !Object.hasOwn(bins, run)) throw new Error('Schedule run must name a bin entry');
    if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
      throw new Error('Schedule args must contain strings without NUL');
    }
    if ((cron === undefined) === (every === undefined)) throw new Error('Schedule requires exactly one of cron and every');
    if (cron !== undefined) {
      if (typeof cron !== 'string' || !cron.trim()) throw new Error('Invalid schedule cron');
      getNextRun(cron);
    }
    return {
      id, run, args,
      ...(cron !== undefined ? { cron } : { every, intervalSeconds: duration(every, 'every') }),
      ...(timeout !== undefined && { timeout, timeoutSeconds: duration(timeout, 'timeout') }),
    };
  });
}

export function formatComponentSchedules(schedules) {
  return schedules.map(({ id, mode, cron, every, run, args, timeout }) =>
    `Scheduled task ${id} (${mode}, ${cron ?? every}, timeout ${timeout ?? 'scheduler default'}): ${run} ${JSON.stringify(args)}`);
}
