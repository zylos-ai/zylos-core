import path from 'node:path';
import { UNSUPPORTED } from '../contract.js';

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
  accountQuota: UNSUPPORTED,
  legacyAccountRecord: UNSUPPORTED,
  healthQuota: UNSUPPORTED,
});
