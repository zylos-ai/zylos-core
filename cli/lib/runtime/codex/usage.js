import path from 'node:path';
import { UNSUPPORTED } from '../contract.js';
import { readCodexSampleForIdentity, readRecordedCodexSamples } from './rollout.js';

export const usage = Object.freeze({
  transcript: Object.freeze({
    root({ home }) { return path.join(home, '.codex', 'sessions'); },
    projectDir: UNSUPPORTED,
    isTranscriptFile(file) { return /^rollout-[^/]+\.jsonl$/.test(path.basename(file)); },
    pathMarker: '/.codex/',
  }),
  accountQuota: Object.freeze({
    readLiveSample({ sessionGroup, identity, env, fileCache }) {
      const found = readCodexSampleForIdentity({ sessionGroup, identity, env, account: true, fileCache });
      if (!found?.sample.rateLimits) return null;
      return { value: found.sample.rateLimits, mtime: found.mtime, recordedAt: found.sample.capturedAt };
    },
    readRecordedSamples({ sessionGroup, env }) {
      return readRecordedCodexSamples({ sessionGroup, env }).map(({ sample, credential }) =>
        ({ value: sample.rateLimits, recordedAt: sample.capturedAt, credential }));
    },
    stateFile: 'usage-codex.json',
    alertStateFile: 'usage-codex-alert-state.json',
    sampleOnStart: true,
  }),
  legacyAccountRecord: UNSUPPORTED,
  healthQuota: UNSUPPORTED,
});
