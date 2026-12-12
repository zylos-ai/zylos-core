import { recoveryBackoff } from '../../../activity-monitor/scripts/runtime-health.js';

export function createDeliveryBackoff({ deps, now, diagnostic }) {
  const entries = new Map();
  function refreshHealth() {
    const healthByRuntime = new Map();
    for (const entry of entries.values()) {
      if (!entry.failures) continue;
      if (!healthByRuntime.has(entry.runtime)) {
        try { healthByRuntime.set(entry.runtime, deps.readRuntimeHealth(entry.runtime)); }
        catch { healthByRuntime.set(entry.runtime, { unreadable: true }); }
      }
      const health = healthByRuntime.get(entry.runtime);
      entry.restricted = !health.missing && !health.unreadable && (health.publicHealth ?? health.health) !== 'ok';
      if (entry.restricted) entry.sawRestricted = true;
      else if (entry.sawRestricted && health.health === 'ok') {
        // Keep the entry until delivery so Origin still uses this message's
        // retry schedule instead of the independent resident restart delay.
        entry.failures = 0;
        entry.notBefore = 0;
      }
    }
  }

  function failed(group, runtime, noticeCode, reason) {
    const failures = (entries.get(group)?.failures ?? 0) + 1;
    entries.set(group, { runtime, failures, notBefore: now() + recoveryBackoff(failures) * 1000 });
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
    hasRetry: group => entries.has(group),
    mayAttempt(group) {
      const entry = entries.get(group);
      return !entry || (!entry.restricted && now() >= entry.notBefore);
    },
    delivered: group => entries.delete(group),
  };
}
