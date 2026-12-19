import { recoveryBackoff } from '../../../activity-monitor/scripts/runtime-health.js';

// Symmetric retry jitter: groups that failed at the same moment spread their retries
// across [1 - jitter, 1 + jitter] of the base delay instead of retrying in lockstep.
export const RETRY_JITTER = 0.25;

export function createDeliveryBackoff({ deps, now, diagnostic, options = {} }) {
  const entries = new Map();
  const random = deps.random ?? Math.random;
  const jitter = options.retryJitter ?? RETRY_JITTER;
  const delay = failures => Math.round(recoveryBackoff(failures) * 1000 * (1 + jitter * (2 * random() - 1)));
  function refreshHealth() {
    const healthByRuntime = new Map();
    for (const [group, entry] of entries) {
      if (!healthByRuntime.has(entry.runtime)) {
        try { healthByRuntime.set(entry.runtime, deps.readRuntimeHealth(entry.runtime)); }
        catch { healthByRuntime.set(entry.runtime, { unreadable: true }); }
      }
      const health = healthByRuntime.get(entry.runtime);
      entry.restricted = !health.missing && !health.unreadable && (health.publicHealth ?? health.health) !== 'ok';
      if (entry.restricted) entry.sawRestricted = true;
      else if (entry.sawRestricted && health.health === 'ok') entries.delete(group);
    }
  }

  function failed(group, runtime, noticeCode, reason) {
    const failures = (entries.get(group)?.failures ?? 0) + 1;
    entries.set(group, { runtime, failures, notBefore: now() + delay(failures) });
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
