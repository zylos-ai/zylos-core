import fs from 'node:fs';
import path from 'node:path';
import { UNSUPPORTED } from '../contract.js';
import { groupRunDir, zylosRoot } from '../../session-group-paths.js';
import { BUILTIN_CREDENTIAL, liveCredential, quotaStateFiles, recordCredential } from '../../runtime-credential.js';
import { readJsonSample } from '../../session-usage-reader.js';

/** Before Claude's first API response, missing rate_limits is not account evidence.
 * API duration also survives compaction, when current_usage can become null. */
function claudeAccountSample(sample, credential) {
  if (sample.error) return null;
  const { value } = sample, usage = value.context_window;
  const positive = number => Number.isFinite(number) && number > 0;
  const responded = (usage?.current_usage !== null && typeof usage?.current_usage === 'object' && !Array.isArray(usage.current_usage)) ||
    positive(value.cost?.total_api_duration_ms);
  if (!value.rate_limits && !responded) return null;
  return { value: value.rate_limits ?? null,
    recordedAt: credential === BUILTIN_CREDENTIAL && !Object.hasOwn(value.zylos ?? {}, 'capturedAt')
      ? sample.mtime : value.zylos?.capturedAt };
}

const accountQuota = Object.freeze({
  readLiveSample({ sessionGroup, identity, env, fileCache }) {
    const sample = readJsonSample(path.join(groupRunDir(sessionGroup ?? 'origin', env), 'statusline.json'), 'usage', fileCache);
    if (sample.error || sample.identity.runId !== identity.runId || sample.identity.sessionId !== identity.sessionId || !sample.value.rate_limits) return null;
    return { value: sample.value.rate_limits, mtime: sample.mtime, recordedAt: sample.sampledAt ?? (liveCredential(identity) === BUILTIN_CREDENTIAL ? sample.mtime : null) };
  },
  readRecordedSamples({ sessionGroup, env }) {
    const source = readJsonSample(path.join(groupRunDir(sessionGroup, env), 'statusline.json'), 'usage');
    const credential = recordCredential(source.value?.zylos);
    if (credential === null) return [];
    const sample = claudeAccountSample(source, credential);
    return sample ? [{ ...sample, credential }] : [];
  },
  stateFile: 'usage.json',
  alertStateFile: 'usage-alert-state.json',
  sampleOnStart: false,
});

function transcriptRoot({ home }) {
  return path.join(home, '.claude', 'projects');
}

export const usage = Object.freeze({
  transcript: Object.freeze({
    root: transcriptRoot,
    projectDir({ home, zylosDir }) {
      return path.join(transcriptRoot({ home }), fs.realpathSync(zylosDir).replace(/[^a-zA-Z0-9]/g, '-'));
    },
    isTranscriptFile: UNSUPPORTED,
    pathMarker: '/.claude/',
  }),
  accountQuota,
  legacyAccountRecord({ env, credential }) {
    const sample = readJsonSample(path.join(zylosRoot(env), 'activity-monitor', quotaStateFiles(accountQuota, credential).stateFile), 'status');
    if (sample.error) return null;
    return { value: { seven_day: { used_percentage: sample.value.weeklyAll?.percent,
      resets_at: sample.value.weeklyAll?.resets } }, recordedAt: Date.parse(sample.value.lastCheck) };
  },
  healthQuota({ runDir, runId, sessionId }) {
    try {
      const file = path.join(runDir, 'statusline.json');
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 1024 * 1024) return null;
      const sample = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (sample?.session_id !== sessionId || sample.zylos?.v !== 1 || sample.zylos.runId !== runId) return null;
      return { observedAt: sample.zylos.capturedAt, rateLimits: sample.rate_limits };
    } catch { return null; }
  },
});
