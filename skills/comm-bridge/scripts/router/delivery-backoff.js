import { loadCoreModule } from './core-modules.js';
const { healthKey } = await loadCoreModule('runtime-credential.js');
import { recoveryBackoff } from '../../../activity-monitor/scripts/runtime-health.js';

// Symmetric retry jitter: groups that failed at the same moment spread their retries
// across [1 - jitter, 1 + jitter] of the base delay instead of retrying in lockstep.
export const RETRY_JITTER = 0.25;

export function createDeliveryBackoff({ deps, now, diagnostic }) {
  const entries = new Map();
  const random = deps.random ?? Math.random;
  const delay = failures => Math.round(recoveryBackoff(failures) * 1000 * (1 + RETRY_JITTER * (2 * random() - 1)));
  function refreshHealth() {
    const healthByTarget = new Map();
    for (const [group, entry] of entries) {
      if (!entry.target) continue;
      const key = healthKey(entry.target);
      if (!healthByTarget.has(key)) {
        try { healthByTarget.set(key, deps.readRuntimeHealth(entry.target.runtime, entry.target.credential)); }
        catch { healthByTarget.set(key, { unreadable: true }); }
      }
      const health = healthByTarget.get(key);
      entry.restricted = !health.missing && !health.unreadable && (health.publicHealth ?? health.health) !== 'ok';
      if (entry.restricted) entry.sawRestricted = true;
      else if (entry.sawRestricted && health.health === 'ok') entries.delete(group);
    }
  }

  function failed(group, target, noticeCode, reason) {
    const failures = (entries.get(group)?.failures ?? 0) + 1;
    entries.set(group, { target, failures, notBefore: now() + delay(failures) });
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
