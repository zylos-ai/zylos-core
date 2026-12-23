import { usageBounds, usageBucket } from './cost-query.js';

const maxAgeMs = 30_000;
const maxEntries = 64;
const runtimeRetentionMs = 7 * 86_400_000;

export function createUsageSeriesReader(read, { deletionVersion, now = Date.now }) {
  const entries = new Map();
  let lastReadAt;
  let lastVersion;

  return async options => {
    const readAt = now();
    const date = new Date(readAt);
    const { range, since, until, tz, tzFallback, bucket } = usageBounds({ ...options, now: date });
    const version = deletionVersion();
    if (version !== lastVersion || readAt < lastReadAt) entries.clear();
    lastVersion = version;
    lastReadAt = readAt;

    const currentBucket = usageBucket(date, bucket, tz);
    const runtimeEventsUnknown = Date.parse(since) < readAt - runtimeRetentionMs;
    const custom = range === 'custom' ? [since, until] : [];
    const key = JSON.stringify([range, tz, tzFallback, bucket, currentBucket, runtimeEventsUnknown, ...custom]);
    const entry = entries.get(key);
    if (entry && readAt - entry.readAt < maxAgeMs) return entry.value;
    entries.delete(key);
    if (entries.size === maxEntries) entries.delete(entries.keys().next().value);

    const next = { readAt, value: null };
    next.value = read({ ...options, now: date }).catch(error => {
      if (entries.get(key) === next) entries.delete(key);
      throw error;
    });
    entries.set(key, next);
    return next.value;
  };
}
