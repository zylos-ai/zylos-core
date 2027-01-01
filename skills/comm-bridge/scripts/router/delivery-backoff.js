import { loadCoreModule } from './core-modules.js';
const { BUILTIN_CREDENTIAL, credentialOf, healthKey, healthTarget, sameTarget } = await loadCoreModule('runtime-credential.js');
const { readCredentialMeta } = await loadCoreModule('credentials/store.js');
import { recoveryBackoff } from '../../../activity-monitor/scripts/runtime-health.js';

// Symmetric retry jitter: groups that failed at the same moment spread their retries
// across [1 - jitter, 1 + jitter] of the base delay instead of retrying in lockstep.
export const RETRY_JITTER = 0.25;

export function createDeliveryBackoff({ deps, now, diagnostic, state, credentialRoot }) {
  const entries = new Map();
  const random = deps.random ?? Math.random;
  const delay = failures => Math.round(recoveryBackoff(failures) * 1000 * (1 + RETRY_JITTER * (2 * random() - 1)));
  const readMeta = deps.readCredentialMeta ?? readCredentialMeta;
  function readBase(sessionGroup, revByTarget) {
    let target;
    try {
      const { launchConfig } = deps.db.readSessionLaunchConfig({ sessionGroup, sessionMode: state.mode });
      target = healthTarget(launchConfig.runtime, credentialOf(launchConfig));
    } catch {
      return undefined;
    }
    const key = healthKey(target);
    if (!revByTarget.has(key)) {
      let rev;
      try {
        rev = target.credential === BUILTIN_CREDENTIAL ? null : readMeta(credentialRoot, target.credential).rev;
      } catch {
        // A failed metadata read leaves the revision unknown.
      }
      revByTarget.set(key, rev);
    }
    return { target, rev: revByTarget.get(key) };
  }

  function refreshHealth() {
    const revByTarget = new Map();
    const healthByTarget = new Map();
    for (const [group, entry] of entries) {
      const current = readBase(group, revByTarget);
      if (current) {
        const { target, rev } = entry.base;
        if (!target) {
          entry.base = current;
        } else if (!sameTarget(target, current.target) ||
          (rev != null && current.rev != null && rev !== current.rev)) {
          entry.base = current;
          entry.notBefore = now();
          entry.restricted = false;
          entry.sawRestricted = false;
        } else if (rev === undefined) {
          entry.base.rev = current.rev;
        }
      }
      const { target } = entry.base;
      if (!target) continue;
      const key = healthKey(target);
      if (!healthByTarget.has(key)) {
        try { healthByTarget.set(key, deps.readRuntimeHealth(target.runtime, target.credential)); }
        catch { healthByTarget.set(key, { unreadable: true }); }
      }
      const health = healthByTarget.get(key);
      entry.restricted = !health.missing && !health.unreadable && (health.publicHealth ?? health.health) !== 'ok';
      if (entry.restricted) entry.sawRestricted = true;
      else if (entry.sawRestricted && health.health === 'ok') entries.delete(group);
    }
  }

  function failed(group, noticeCode, reason) {
    const previous = entries.get(group);
    const base = readBase(group, new Map()) ?? previous?.base ?? {};
    const failures = (previous?.failures ?? 0) + 1;
    entries.set(group, { base, failures, notBefore: now() + delay(failures) });
    if (failures !== 2) return;
    const logFailure = error => diagnostic('delivery_backoff_alert_failed', {
      session_group: group, reason: error?.code ?? 'unknown',
    });
    try {
      Promise.resolve(deps.alert?.('delivery_backoff', { sessionGroup: group, failures, noticeCode, reason })).catch(logFailure);
    } catch (error) { logFailure(error); }
  }

  return {
    refreshHealth,
    failed,
    mayAttempt(group) {
      const entry = entries.get(group);
      return !entry || (!entry.restricted && now() >= entry.notBefore);
    },
    delivered: group => entries.delete(group),
  };
}
