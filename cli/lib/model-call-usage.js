import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { appendEvent } from './event-log.js';
import { legacyRunDir, RUN_FILES } from './session-group-paths.js';

function warnUsageUnavailable() {
  // Output and errors may contain model/tool content. Keep the diagnostic bounded.
  process.stderr.write('Model call usage unavailable\n');
}

export function appendCallUsage({ runtimeId, caller, entries, env }) {
  try {
    if (!entries?.length) return;
    appendEvent(path.join(legacyRunDir(env), RUN_FILES.MODEL_CALLS), {
      v: 1, ts: Date.now(), id: randomUUID(), runtime: runtimeId, caller, entries,
    });
  } catch {
    warnUsageUnavailable();
  }
}

export function recordCallUsage({ runtime, stdout, caller, model, env }) {
  try {
    if (typeof runtime.dream.decodeUsage !== 'function') return;
    const entries = runtime.dream.decodeUsage(stdout, model);
    if (!entries?.length) return;
    appendCallUsage({ runtimeId: runtime.id, caller, entries, env });
  } catch {
    warnUsageUnavailable();
  }
}
