import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { bootstrapScope } from './bootstrap-scope.js';
import { enqueueStartupPrompt } from './session-start-prompt.js';
import { isSubsession, readBootstrapIdentity } from './bootstrap-identity.js';
import { readHookTrigger } from './claude-pid.js';
import { readyProcessFields } from './pane-process.js';
import { trackExitCritical } from './exit-guard.js';

export async function publishBootstrapReady(payload, { env = process.env, enqueue = enqueueStartupPrompt, scopeReader = bootstrapScope, identityReader = readBootstrapIdentity, processReader = () => readyProcessFields(readHookTrigger()), now = Date.now, write = fs.writeFileSync, rename = fs.renameSync } = {}) {
  if (!['startup', 'clear'].includes(payload?.source) || isSubsession(payload)) return { skipped: true };
  if (!env.ZYLOS_RUN_ID || typeof payload.session_id !== 'string' || !payload.session_id) return { skipped: true, reason: 'identity_missing' };
  const scope = await scopeReader(env);
  await identityReader(scope, { env });
  // From the moment a startup control row may exist until the ready file is
  // renamed into place, a process backstop must wait (bounded) instead of
  // exiting: otherwise the supervisor sees the control row but never READY.
  return trackExitCritical((async () => {
    let startupControlIds = [], startupPrompt;
    try {
      const result = await enqueue(payload.source);
      startupControlIds = result.startupControlIds ?? [];
      startupPrompt = result.skipped === true
        ? { state: 'skipped', reason: result.reason }
        : { state: startupControlIds.length ? 'enqueued' : 'failed' };
    } catch (error) {
      startupPrompt = { state: 'failed' };
      console.error(`[bootstrap-ready] enqueue failed: ${error.message}`);
    }
    if (!Array.isArray(startupControlIds) || !startupControlIds.every(id => Number.isSafeInteger(id) && id > 0)) throw new Error('Invalid startup control ids');
    // The publishing process lets the supervisor ignore a READY that is not the pane's own.
    const record = { runId: env.ZYLOS_RUN_ID, sessionId: payload.session_id, startupControlIds, startupPrompt, ts: now(), ...processReader() };
    fs.mkdirSync(scope.dir, { recursive: true });
    const file = path.join(scope.dir, 'current-session.json');
    const temporary = `${file}.${randomUUID()}.tmp`;
    write(temporary, JSON.stringify(record) + '\n', { flag: 'wx', mode: 0o600 });
    rename(temporary, file);
    return record;
  })());
}
