import fs from 'node:fs';
import { sessionGroupRunRoot, zylosRoot } from './session-group-paths.js';
import { currentRecordedWeekly } from './session-usage-reader.js';
import { UNSUPPORTED } from './runtime/contract.js';
import { findRuntime } from './runtime/index.js';
import { BUILTIN_CREDENTIAL, recordCredential } from './runtime-credential.js';
import { readCredentialVersions } from './credentials/store.js';

/** Use the producing sample's timestamp for every non-builtin credential. */
export function bucketAccountSamples(samples, versions) {
  const buckets = new Map();
  for (const sample of samples) {
    const credential = recordCredential(sample);
    if (credential === null) continue;
    if (credential !== BUILTIN_CREDENTIAL) {
      const updatedAt = versions.get(credential)?.updatedAt;
      if (!Number.isFinite(updatedAt) || updatedAt < 0 ||
          !Number.isSafeInteger(sample.recordedAt) || sample.recordedAt < updatedAt) continue;
    }
    if (!buckets.has(credential)) buckets.set(credential, []);
    buckets.get(credential).push(sample);
  }
  return buckets;
}

export function readLiveAccountUsageByCredential(samples, versions) {
  const live = new Map();
  for (const [credential, bucket] of bucketAccountSamples(samples, versions)) {
    const latest = bucket.reduce((a, b) => b.mtime > a.mtime ? b : a);
    live.set(credential, latest.value);
  }
  return live;
}

/** The latest evidence in each bucket decides the result, including no-quota responses. */
export async function readRecordedAccountUsageByCredential(runtimeId, env, now, liveSamples = [], {
  versions = readCredentialVersions(runtimeId, { root: zylosRoot(env) }),
  credentials = [BUILTIN_CREDENTIAL, ...versions.keys()],
} = {}) {
  const runtime = await findRuntime(runtimeId);
  const usage = runtime?.usage ?? UNSUPPORTED;
  if (usage === UNSUPPORTED || usage.accountQuota === UNSUPPORTED) return new Map();
  const { accountQuota, legacyAccountRecord } = usage;
  const samples = liveSamples.map(sample => ({ ...sample, live: true }));
  let groups = [];
  try { groups = fs.readdirSync(sessionGroupRunRoot(env), { withFileTypes: true }); } catch {}
  for (const group of groups) {
    if (!group.isDirectory()) continue;
    try {
      samples.push(...accountQuota.readRecordedSamples({ sessionGroup: group.name, env, now }));
    } catch { /* An unreadable group cannot hide other recorded account samples. */ }
  }
  const buckets = bucketAccountSamples(samples.filter(
    ({ recordedAt }) => Number.isFinite(recordedAt) && recordedAt >= 0 && recordedAt <= now,
  ), versions);
  const result = new Map();
  for (const credential of credentials) {
    let latest = buckets.get(credential)?.reduce((a, b) => b.recordedAt > a.recordedAt ? b : a);
    if (!latest && legacyAccountRecord !== UNSUPPORTED) {
      const sample = legacyAccountRecord({ env, credential });
      if (sample && Number.isFinite(sample.recordedAt) && sample.recordedAt >= 0 && sample.recordedAt <= now) {
        latest = bucketAccountSamples([{ ...sample, credential }], versions).get(credential)?.[0];
      }
    }
    if (latest && (latest.value?.pools?.length || currentRecordedWeekly(latest.value, latest.recordedAt, now))) {
      const { value, recordedAt, live = false } = latest;
      result.set(credential, { value, recordedAt, live });
    }
  }
  return result;
}

export async function readRecordedAccountUsage(runtimeId, env, now, liveSamples, {
  credential = BUILTIN_CREDENTIAL, versions,
} = {}) {
  const records = await readRecordedAccountUsageByCredential(runtimeId, env, now, liveSamples, {
    credentials: [credential], versions,
  });
  return records.get(credential) ?? null;
}

function quotaWindow(usedPercent, rawReset, now) {
  if (!Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) return null;
  if (rawReset === null) return { usedPercent, resetsAt: null };
  const resetsAt = typeof rawReset === 'string' ? Date.parse(rawReset) / 1000 : rawReset;
  return Number.isSafeInteger(resetsAt) && resetsAt >= 0 && resetsAt * 1000 > now
    ? { usedPercent, resetsAt } : null;
}

function quotaWindows(value, now) {
  const usage = normalizeAccountUsage(value);
  return {
    fiveHour: quotaWindow(usage?.fiveHourPercent, usage?.fiveHourResets, now),
    sevenDay: quotaWindow(usage?.weeklyAllPercent, usage?.weeklyAllResets, now),
  };
}

/** Project only the public quota fields from an already selected account snapshot. */
export function projectCredentialQuotas(records, now = Date.now()) {
  const quotas = new Map();
  for (const [credential, { value, recordedAt, live }] of records) {
    const windows = quotaWindows(value, now);
    const pools = value?.pools?.map(({ id, label, ...pool }) => ({ id, label, ...quotaWindows(pool, now) }));
    if (windows.fiveHour || windows.sevenDay || pools?.some(pool => pool.fiveHour || pool.sevenDay)) {
      quotas.set(credential, { recordedAt, live, ...windows, ...(pools?.length && { pools }) });
    }
  }
  return quotas;
}
/** The account reader has already selected one matching live source. */
export function normalizeAccountUsage(limits) {
  if (!limits || typeof limits !== 'object') return null;
  const five = limits.fiveHour ?? limits.five_hour ?? limits.primary;
  const weekly = limits.sevenDay ?? limits.seven_day ?? limits.secondary;
  const sonnet = limits.seven_day_sonnet ?? limits.sonnet;
  const percent = value => { const n=value?.usedPercentage ?? value?.used_percentage ?? value?.used_percent; return Number.isFinite(n) ? n : null; };
  const reset = value => value?.resetsAt ?? value?.resets_at ?? null;
  if ([five,weekly,sonnet].every(value => percent(value) === null)) return null;
  return {sessionPercent:null,sessionResets:null,fiveHourPercent:percent(five),fiveHourResets:reset(five),
    weeklyAllPercent:percent(weekly),weeklyAllResets:reset(weekly),weeklySonnetPercent:percent(sonnet),weeklySonnetResets:reset(sonnet)};
}
