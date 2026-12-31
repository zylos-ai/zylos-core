import { readCredentialMeta } from './credentials/store.js';
import { openReadStore } from './c4-read-store.js';
import { BUILTIN_CREDENTIAL, credentialOf, healthTarget } from './runtime-credential.js';
import { readRuntimeHealth } from './session-state-reader.js';
import { ZYLOS_DIR } from './config.js';
import { readConfigStrict } from './config-store.js';
import path from 'node:path';

/** Read wake demand and gates without modifying the C4 database. */
export async function readOriginFacts({ zylosDir = ZYLOS_DIR, nowSec = Math.floor(Date.now() / 1000), open = openReadStore, sessionMode } = {}) {
  try {
    const { store, close } = await open(zylosDir);
    try {
      if (sessionMode === undefined) {
        const configuration = readConfigStrict(path.join(zylosDir, '.zylos', 'config.json'));
        sessionMode = configuration.state === 'ok' && configuration.config.session_mode === 'single' ? 'single' : 'multi';
      }
      const need = await store.getOriginNeed(nowSec, { sessionMode });
      const transition = await store.getModeTransition();
      const fence = await store.getDrainFence('origin') ?? await store.getDrainFence('*');
      const times = [need.inbound.oldestAt, need.controls.oldestAt, need.continuation.oldestAt].filter(time => time !== null);
      return { originNeed: { inbound: need.inbound.count, controls: need.controls.count, continuation: need.continuation.pending,
        oldestAt: times.length ? Math.min(...times) : null }, transitionOpen: transition !== null, fenced: fence !== null };
    } finally { await close(); }
  } catch (error) {
    return { originNeed: { error: { code: 'READ_FAILED', message: error.message ?? String(error) } },
      transitionOpen: null, fenced: null };
  }
}

export async function readOriginHealth({ origin, sessionMode, launchConfig, zylosDir = ZYLOS_DIR, open = openReadStore }) {
  try {
    let config = launchConfig;
    if (origin.presence === 'not_running') {
      const { store, close } = await open(zylosDir);
      try { config = store.resolveSessionLaunchConfig({ sessionGroup: 'origin', sessionMode }); }
      finally { await close(); }
    }
    const { runtime, credential } = healthTarget(config.runtime, credentialOf(config));
    const selected = credential === BUILTIN_CREDENTIAL ? undefined : readCredentialDescription(zylosDir, credential);
    return { runtime, credential: selected, record: readRuntimeHealth(runtime, credential, { root: zylosDir }) };
  } catch { return { runtime: null, record: null }; }
}

/** Human-facing interpretation; the status JSON retains the observed presence. */
export function describeOrigin({ view, sessionMode, origin, originNeed, runtimeHealth, targetRuntime, originHealth, originCredential, nowSec }) {
  if (view !== 'multi' && sessionMode !== 'single') return { state: origin.presence, failure: false };
  const readable = originNeed && !originNeed.error;
  const needed = readable && (originNeed.inbound + originNeed.controls > 0 || originNeed.continuation);
  const health = originHealth === undefined ? runtimeHealth?.[targetRuntime] : originHealth;
  if (needed && health?.health === 'auth_failed') return { state: 'auth_wait', failure: true, ...(originCredential && { credential: originCredential }) };
  if (origin.presence !== 'not_running') return { state: origin.presence, failure: false };
  if (!readable) return { state: 'need_unreadable', failure: true };
  if (!needed) return { state: 'sleeping', failure: false };
  if (health?.health === 'rate_limited') return { state: 'rate_wait', failure: false };
  if (nowSec - originNeed.oldestAt < 300) return { state: 'waking', failure: false };
  return { state: 'wake_overdue', failure: true };
}

export function readCredentialDescription(root, id) {
  let meta;
  try { meta = readCredentialMeta(root, id); }
  catch { /* The ID identifies a missing or unreadable credential. */ }
  const name = typeof meta?.name === 'string' && meta.name.trim() ? meta.name.replace(/[\r\n]/g, ' ') : id;
  return { id, name, ...(meta && { kind: meta.kind }) };
}

export function originCredentialRemedy(runtime, credential) {
  if (credential.kind === 'login') {
    return `Sign in again with zylos credential add ${runtime} --replace ${credential.id} --login.`;
  }
  return `Replace the key with zylos credential add ${runtime} --replace ${credential.id}.`;
}

export function formatOriginDescription(description, targetRuntime, originNeed) {
  if (description.state === 'auth_wait' && description.credential) {
    return `Origin is waiting for ${targetRuntime} / ${description.credential.name} authentication. ${originCredentialRemedy(targetRuntime, description.credential)}`;
  }
  const messages = {
    sleeping: 'Origin is asleep; it wakes automatically when there is work.',
    waking: 'Origin is waking up.',
    wake_overdue: 'Origin has pending work but has not started for over 5 minutes. Check router startup diagnostics: ~/zylos/comm-bridge/router-events.jsonl',
    auth_wait: `Origin is waiting for ${targetRuntime} authentication: messages to Origin cannot be delivered. Log in again; it recovers automatically.`,
    rate_wait: `Origin is waiting for the ${targetRuntime} rate limit to clear; it retries waking on the rate-limit schedule and resumes after recovery.`,
    need_unreadable: `Origin wake status unavailable: ${originNeed?.error?.message ?? 'unknown read error'}`,
  };
  return messages[description.state] ?? null;
}
