/**
 * Shared utilities for zylos-memory scripts.
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import { parse } from 'dotenv';

export const ZYLOS_DIR = process.env.ZYLOS_DIR || path.join(os.homedir(), 'zylos');
export const MEMORY_DIR = path.join(ZYLOS_DIR, 'memory');
export const SESSIONS_DIR = path.join(MEMORY_DIR, 'sessions');

export const OPTIONAL_BUDGET_FILES = new Set([
  'reference/projects/INDEX.md',
  'reference/decisions/INDEX.md'
]);

export const REFERENCE_FILES = [
  'reference/decisions/INDEX.md',
  'reference/projects/INDEX.md',
  'reference/preferences.md',
  'reference/ideas.md'
];

/**
 * Load TZ from ~/zylos/.env and return it.
 * Side effect: sets process.env.TZ, which changes Date behavior process-wide.
 * @returns {string|null} timezone string or null
 */
export function loadTimezoneFromEnv(root = ZYLOS_DIR, targetEnv = process.env) {
  const envPath = path.join(root, '.env');
  try {
    const envText = fs.readFileSync(envPath, 'utf8');
    const env = parse(envText);
    if (env.TZ) {
      targetEnv.TZ = env.TZ;
      return env.TZ;
    }
  } catch {
    // .env may not exist on fresh setups
  }

  return targetEnv.TZ || null;
}

const MAX_WALK_DEPTH = 10;

/**
 * Recursively walk a directory and return file metadata.
 * Skips dot-files and limits recursion depth.
 * @param {string} rootDir - Directory to walk
 * @param {string} [prefix=''] - Relative path prefix for output
 * @param {number} [depth=0] - Current recursion depth
 * @returns {Array<{path: string, sizeBytes: number, modifiedAt: string, ageDays: number}>}
 */
export function walkFiles(rootDir, prefix = '', depth = 0) {
  const out = [];

  if (!fs.existsSync(rootDir) || depth > MAX_WALK_DEPTH) {
    return out;
  }

  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) {
      continue;
    }

    const fullPath = path.join(rootDir, entry.name);
    const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;

    if (entry.isDirectory()) {
      out.push(...walkFiles(fullPath, relPath, depth + 1));
      continue;
    }

    const stat = fs.statSync(fullPath);
    out.push({
      path: relPath,
      sizeBytes: stat.size,
      modifiedAt: stat.mtime.toISOString(),
      ageDays: Math.floor((Date.now() - stat.mtimeMs) / (1000 * 60 * 60 * 24))
    });
  }

  return out;
}

export function dateInTimeZone(date, tz) {
  return calendarInTimeZone(date, tz).date;
}

export function calendarInTimeZone(date, tz) {
  if (tz) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(date);
      const { year, month, day, hour } = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
      return { date: `${year}-${month}-${day}`, hour: Number(hour) };
    } catch {
      // Invalid TZ value falls back to local date below
    }
  }

  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return { date: `${year}-${month}-${day}`, hour: date.getHours() };
}

/** Convert a calendar date to the first instant of that date in the workspace. */
export function midnightInTimeZone(date, timeZone) {
  const utcMidnight = Date.parse(`${date}T00:00:00Z`);
  const day = 86_400_000;
  const formatter = new Intl.DateTimeFormat('en', { timeZone, timeZoneName: 'longOffset' });
  const candidates = [...new Set([utcMidnight - day, utcMidnight, utcMidnight + day].map(time => {
    const offset = formatter.formatToParts(time).find(part => part.type === 'timeZoneName').value;
    if (offset === 'GMT') return utcMidnight;
    const [, sign, hours, minutes, seconds = '0'] = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(offset);
    const milliseconds = (Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)) * 1000;
    return utcMidnight - (sign === '+' ? milliseconds : -milliseconds);
  }))].sort((a, b) => a - b);
  if (candidates.length === 1) return new Date(candidates[0]).toISOString();
  // A change of offset can repeat or skip midnight. Bisect around each
  // candidate and use the first crossing of the local date.
  let lower = candidates[0] - 1000;
  for (const upper of candidates) {
    if (dateInTimeZone(new Date(upper), timeZone) < date) {
      lower = upper;
      continue;
    }
    let high = upper;
    while (high - lower > 1) {
      const middle = Math.floor((lower + high) / 2);
      if (dateInTimeZone(new Date(middle), timeZone) < date) lower = middle;
      else high = middle;
    }
    return new Date(high).toISOString();
  }
  throw new Error(`Cannot resolve midnight for ${date} in ${timeZone}`);
}
