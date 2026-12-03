import { cachedDateTimeFormat } from '../date-format-cache.js';

export const CRON_MODULE = new URL('../../../../scheduler/scripts/cron-utils.js', import.meta.url).href;
const ENABLED = new Set(['pending', 'running']);
const DAY = 86400;
const MAX_RUNS = 2000;

export async function importOrNull(specifier) {
  try {
    return await import(specifier);
  } catch {
    return null;
  }
}

/**
 * Upcoming runs of one task. A task whose cron cannot be evaluated is marked
 * unavailable without affecting the others.
 */
export function nextRuns(task, n, from, tz, cronUtils, { until = null } = {}) {
  if (!ENABLED.has(task.status)) return [];
  if (task.type === 'recurring') {
    if (!cronUtils) return { unavailable: true, reason: 'cron_preview_unavailable' };
    try {
      const iterator = cronUtils.createCronIterator(task.cron_expression, tz, new Date(from * 1000));
      // Dense minute rules use one parsed boundary, then epoch-minute arithmetic.
      // Check local minutes for steps that do not divide the hour or cross an
      // offset change; this preserves the rule across half-hour DST changes too.
      const fields = String(task.cron_expression).trim().split(/\s+/);
      if (fields.length === 5 && fields.slice(1).every(field => field === '*') &&
        /^(?:\*|\*\/[1-9]\d*|0-59)$/.test(fields[0])) {
        const first = iterator.next();
        const step = fields[0].startsWith('*/') ? Number(fields[0].slice(2)) : 1;
        if (step === 1) return runSeries(first, 60, n, until);
        const minute = cachedDateTimeFormat('en-US', { timeZone: tz, minute: 'numeric', numberingSystem: 'latn' });
        const runs = [];
        const limit = until === null ? n : MAX_RUNS;
        for (let at = first; runs.length < limit; at += 60) {
          if (Number(minute.format(new Date(at * 1000))) % step !== 0) continue;
          runs.push(at);
          if (until !== null && runs.length >= n && at > until) return runs;
        }
        if (until !== null) runs.truncated = true;
        return runs;
      }
      const runs = [];
      const limit = until === null ? n : MAX_RUNS;
      for (let index = 0; index < limit; index++) {
        const at = iterator.next();
        runs.push(at);
        if (until !== null && runs.length >= n && at > until) return runs;
      }
      if (until !== null) runs.truncated = true;
      return runs;
    } catch {
      return { unavailable: true, reason: 'cron_preview_unavailable' };
    }
  }
  if (task.type === 'interval') {
    if (!(task.interval_seconds > 0) || task.next_run_at == null) return [];
    const step = task.interval_seconds;
    // Old anchors are advanced arithmetically, without walking past executions.
    const start = task.next_run_at > from ? task.next_run_at
      : task.next_run_at + (Math.floor((from - task.next_run_at) / step) + 1) * step;
    return runSeries(start, step, n, until);
  }
  return task.next_run_at == null ? [] : [task.next_run_at];
}

function runSeries(start, step, n, until) {
  const required = until === null ? n : Math.max(n, Math.floor((until - start) / step) + 2);
  const runs = Array.from({ length: Math.min(required, MAX_RUNS) }, (_, k) => start + k * step);
  if (required > MAX_RUNS) runs.truncated = true;
  return runs;
}

function listPreview(tasks, from, tz, cronUtils) {
  const until = from + DAY;
  const runsByTask = new Map();
  let next24h = 0;
  let partialPreview = false;
  for (const task of tasks) {
    const upcoming = nextRuns(task, 1, from, tz, cronUtils, { until });
    if (!Array.isArray(upcoming) || upcoming.truncated) partialPreview = true;
    const in24h = Array.isArray(upcoming) ? upcoming.filter(time => time > from && time <= until) : [];
    next24h += in24h.length;
    if (in24h.length) runsByTask.set(task.id, in24h);
  }
  return { next24h, partialPreview, runsByTask };
}

// Only the fields that control execution times cross the worker boundary.
export function scheduleFields({ id, type, status, cron_expression, interval_seconds, next_run_at }) {
  return { id, type, status, cron_expression, interval_seconds, next_run_at };
}

export async function readSchedulePreviews({ tasks, from, tz, list = false }, cronModule = CRON_MODULE) {
  const cronUtils = tasks.some(task => task.type === 'recurring') ? await importOrNull(cronModule) : null;
  if (list) return listPreview(tasks, from, tz, cronUtils);
  const until = from + DAY;
  return tasks.map(task => {
    const upcoming = nextRuns(task, 5, from, tz, cronUtils, { until });
    if (!Array.isArray(upcoming)) return upcoming;
    const runs = upcoming.filter(time => time > from);
    return { runs: runs.slice(0, 5), in24h: runs.filter(time => time <= until),
      ...(upcoming.truncated ? { truncated: true } : {}) };
  });
}
