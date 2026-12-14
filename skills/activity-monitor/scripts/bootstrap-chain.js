/**
 * Chain-start record: the readiness-publishing (start-prompt) SessionStart hook
 * writes it as soon as it knows its own legitimate window, before it waits for
 * the chain tail.
 *
 * The router starts its READY clock when it launches the session, but the
 * hook's backstop starts when the hook process starts, after tmux and the
 * runtime CLI have come up. That gap depends on the host and its load. With
 * this record the router can measure the hook's window from the moment the
 * hook actually started instead of guessing the gap.
 *
 * Record (one JSON object, atomic write-then-rename, next to current-session.json):
 *   { runId, startedAt, windowMs }
 * startedAt is the hook process's backstop start (epoch ms); windowMs is the
 * backstop deadline plus the exit-critical grace, i.e. the latest moment, from
 * startedAt, at which this hook can still write READY.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { bootstrapScope } from './bootstrap-scope.js';
import { isSubsession } from './bootstrap-identity.js';

export const CHAIN_START_FILE = 'bootstrap-chain.json';

export async function publishChainStart(payload, { startedAt, windowMs, env = process.env, scopeReader = bootstrapScope,
  write = fs.writeFileSync, rename = fs.renameSync } = {}) {
  if (!['startup', 'clear'].includes(payload?.source) || isSubsession(payload)) return { skipped: true };
  if (!env.ZYLOS_RUN_ID) return { skipped: true, reason: 'identity_missing' };
  if (!Number.isSafeInteger(startedAt) || !Number.isSafeInteger(windowMs) || windowMs <= 0) throw new Error('Invalid chain-start window');
  const scope = await scopeReader(env);
  const record = { runId: env.ZYLOS_RUN_ID, startedAt, windowMs };
  fs.mkdirSync(scope.dir, { recursive: true });
  const file = path.join(scope.dir, CHAIN_START_FILE);
  const temporary = `${file}.${randomUUID()}.tmp`;
  write(temporary, JSON.stringify(record) + '\n', { flag: 'wx', mode: 0o600 });
  rename(temporary, file);
  return record;
}

/** Read a chain-start record from a group run directory; null when absent or malformed. */
export function readChainStart(dir, { read = fs.readFileSync } = {}) {
  let value;
  try { value = JSON.parse(read(path.join(dir, CHAIN_START_FILE), 'utf8')); }
  catch { return null; }
  if (!value || typeof value.runId !== 'string' || !value.runId
    || !Number.isSafeInteger(value.startedAt) || !Number.isSafeInteger(value.windowMs) || value.windowMs <= 0) return null;
  return { runId: value.runId, startedAt: value.startedAt, windowMs: value.windowMs };
}
