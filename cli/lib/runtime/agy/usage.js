import path from 'node:path';
import { UNSUPPORTED } from '../contract.js';
import { groupRunDir, RUN_FILES } from '../../session-group-paths.js';
import { readJsonSample } from '../../session-usage-reader.js';

const pools = [
  { id: 'gemini', label: 'Gemini', buckets: ['gemini-5h', 'gemini-weekly'] },
  { id: 'third-party', label: 'Claude/GPT', buckets: ['3p-5h', '3p-weekly'] },
];
const windows = ['five_hour', 'seven_day'];

export function quotaPoolForModel(model) {
  if (typeof model !== 'string') return null;
  const id = model.toLowerCase();
  if (/^gemini-\d[\w.-]*$/.test(id) && !id.includes('orchestrator')) return pools[0].id;
  if (/^(?:claude-(?:opus|sonnet|haiku)-\d|gpt-\d)[\w.-]*$/.test(id)) return pools[1].id;
  return null;
}

export function normalizeQuotaBuckets(quota) {
  const buckets = {};
  for (const pool of pools) {
    for (const id of pool.buckets) {
      const bucket = quota?.[id];
      if (bucket?.disabled || !Number.isFinite(bucket?.remaining_fraction) ||
          bucket.remaining_fraction < 0 || bucket.remaining_fraction > 1) continue;
      const reset = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN;
      if (!Number.isFinite(reset)) continue;
      buckets[id] = { remaining_fraction: bucket.remaining_fraction, reset_time: new Date(reset).toISOString() };
    }
  }
  return buckets;
}

function readRateLimits(quota, now) {
  const buckets = normalizeQuotaBuckets(quota);
  const limits = pools.map(({ id, label, buckets: ids }) => {
    const pool = { id, label };
    for (const [index, key] of ids.entries()) {
      const bucket = buckets[key];
      if (!bucket) continue;
      const reset = Math.floor(Date.parse(bucket.reset_time) / 1000);
      if (reset <= now / 1000 || reset > now / 1000 + 8 * 86400) continue;
      pool[windows[index]] = { used_percentage: (1 - bucket.remaining_fraction) * 100, resets_at: reset };
    }
    return pool;
  });
  const [{ five_hour, seven_day }] = limits;
  return limits.some(pool => pool.five_hour || pool.seven_day)
    ? { five_hour, seven_day, pools: limits }
    : null;
}

function readRecord(runDir, now, identity, fileCache) {
  const sample = readJsonSample(path.join(runDir, RUN_FILES.STATUSLINE), 'usage', fileCache);
  if (sample.error || !Number.isSafeInteger(sample.sampledAt) || sample.sampledAt > now ||
      !identity.runId || !identity.sessionId ||
      sample.identity.runId !== identity.runId || sample.identity.sessionId !== identity.sessionId) return null;
  return { value: readRateLimits(sample.value.quota, now), mtime: sample.mtime, recordedAt: sample.sampledAt };
}

function root({ home }) {
  return path.join(home, '.gemini', 'antigravity-cli', 'brain');
}

export const transcript = Object.freeze({
  root,
  projectDir: UNSUPPORTED,
  isTranscriptFile: file => path.basename(file) === 'transcript.jsonl',
  pathMarker: '/.gemini/antigravity-cli/',
  pathForSession(options, sessionId) {
    if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(sessionId)) return null;
    return path.join(root(options), sessionId, '.system_generated', 'logs', 'transcript.jsonl');
  },
});

export const usage = Object.freeze({
  transcript,
  legacyAccountRecord: UNSUPPORTED,
  accountQuota: Object.freeze({
    readLiveSample({ sessionGroup, identity, env, now = Date.now(), fileCache }) {
      return readRecord(groupRunDir(sessionGroup ?? 'origin', env), now, identity, fileCache);
    },
    // A stopped run cannot prove which subscription is currently signed in.
    // The recorded projection can still use the latest identity-validated live sample.
    readRecordedSample: () => null,
    stateFile: 'usage-agy.json',
    alertStateFile: 'usage-agy-alert-state.json',
    sampleOnStart: false,
  }),
  healthQuota({ runDir, runId, sessionId }) {
    const record = readRecord(runDir, Date.now(), { runId, sessionId });
    return record && { observedAt: record.recordedAt, rateLimits: record.value };
  },
});
