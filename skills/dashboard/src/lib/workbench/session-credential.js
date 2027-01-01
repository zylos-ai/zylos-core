import { loadCoreModule } from '../core-modules.js';

const { BUILTIN_CREDENTIAL, credentialOf, healthKey } = await loadCoreModule('runtime-credential.js');
const { resolveCredentialId } = await loadCoreModule('credentials/resolve.js');

export { BUILTIN_CREDENTIAL, healthKey };

/**
 * Reads the names of saved credentials by (engine, id), each at most once per snapshot. A credential whose metadata is
 * missing, unreadable or of another engine counts as gone; Core refuses to start with it as well. `readMeta` is Core's
 * metadata reader for one id, or null when it could not be loaded (then every saved credential counts as unknown).
 */
export function credentialNames(readMeta) {
  const names = new Map();
  const lookup = (runtime, id) => {
    const key = runtime + '\0' + id;
    if (!names.has(key)) {
      let name = null;
      try {
        const meta = readMeta(id);
        name = meta?.runtime === runtime ? (typeof meta.name === 'string' ? meta.name : '') : null;
      } catch { name = null; }
      names.set(key, name);
    }
    return names.get(key);
  };
  return {
    exists: (runtime, id) => id === BUILTIN_CREDENTIAL || typeof lookup(runtime, id) === 'string',
    name: (runtime, id) => id === BUILTIN_CREDENTIAL ? null : lookup(runtime, id) || null,
  };
}

/**
 * The credential Core's rule picks for a group on an engine (group setting, then the engine's default, then the
 * built-in login) as `{ id, source }`, without checking that it still exists. Null when the overrides could not be read.
 */
export function resolvedCredential({ overrides, defaults, runtime, group }) {
  if (!Array.isArray(overrides) || !defaults || typeof defaults !== 'object' || typeof runtime !== 'string') return null;
  const { id, source } = resolveCredentialId({ overrides, defaults, runtime, group });
  return { id, source };
}

function launchCredential(launchConfig) {
  try { return credentialOf(launchConfig); } catch { return null; }
}

/**
 * One rule for which engine credential a session's health is read from; the waiting reason and the list flags both
 * use it. A running session uses its launch configuration (no credential field is the built-in login); a starting
 * one uses the captured target, since the public row leaves its launch configuration out; any other uses the
 * credential it is expected to start with (`expected`, null when that is unknown).
 */
export function sessionHealthTarget(row, observation, expected) {
  if (row.presence === 'running') {
    const credential = row.launchConfig ? launchCredential(row.launchConfig) : null;
    if (typeof row.target?.runtime !== 'string' || credential === null) {
      return { unknown: row.target?.reason ?? 'launch_config_unreadable' };
    }
    return { runtime: row.target.runtime, credential };
  }
  if (row.presence === 'starting') {
    const target = observation?.target;
    const launchConfig = target?.present ? target.launchConfig : null;
    const credential = launchConfig ? launchCredential(launchConfig) : null;
    // A target that changed during observation reports runtime 'unknown'; that is not ready either.
    const runtime = target?.runtime ?? launchConfig?.runtime;
    return credential === null || typeof runtime !== 'string' || runtime === 'unknown'
      ? { unknown: 'target_not_ready' } : { runtime, credential };
  }
  if (typeof row.target?.runtime !== 'string') return { unknown: row.target?.reason ?? 'override_list_failed' };
  return expected == null ? { unknown: 'credential_target_unknown' } : { runtime: row.target.runtime, credential: expected };
}

/** The health record for a session's target, or undefined when the target or its record is unknown. */
export function credentialHealthOf(target, credentialHealth) {
  if (!target || typeof target.runtime !== 'string') return undefined;
  return credentialHealth?.[healthKey(target)];
}

/** A session's health target and its record: the one reading behind its waiting flag, its `health` and the activity header. */
export function sessionHealthReading(row, snapshot) {
  const evidence = snapshot.groupEvidence;
  const target = evidence?.healthTargets?.get(row.sessionGroup);
  return { target, record: credentialHealthOf(target, evidence?.credentialHealth) };
}

export function sessionHealth(row, snapshot) {
  return sessionHealthReading(row, snapshot).record?.health ?? null;
}

/** A record from Core's health reader in the shape the status view gives each engine. */
export function healthRecord(record) {
  const source = record?.missing ? 'missing' : record?.unreadable || !record ? 'unreadable' : 'record';
  return { source, health: source === 'record' ? record.health ?? null : source === 'missing' ? 'ok' : null,
    cooldownUntil: source === 'record' ? record.cooldownUntil ?? null : null };
}
