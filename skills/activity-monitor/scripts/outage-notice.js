import { healthQuotaRuntime, sanitizeHealthQuota } from './health-quota.js';
import { classifyHealthNotice } from './health-notice-classification.js';
import { quotaNoticeAt } from '../../comm-bridge/scripts/status-notice-catalog.js';

// This is current-outage evidence, not a retroactive change to the Hook payload.
export function currentOutageNotice(state, identity, quota, now = Date.now()) {
  const fallback = { notice: quotaNoticeAt(state.notice, now), annotation: null };
  if (state.health !== 'rate_limited' || state.source !== 'hook' || state.recovered ||
      !healthQuotaRuntime(identity?.runtime) ||
      state.session_id !== identity.session_id || state.hook_pid !== identity.claude_pid ||
      state.hook_failure?.event_id !== state.evidence_id || state.hook_failure.error !== 'rate_limit') return fallback;
  const observed = state.hook_failure.observed_at;
  if (!Number.isSafeInteger(observed) || observed > now) return fallback;
  let annotation = state.outage_quota?.evidence_id === state.evidence_id ? state.outage_quota : null;
  const poolId = state.hook_failure.quota_pool;
  const fresh = sanitizeHealthQuota(quota, { identity, nowMs: now });
  const matchingPool = !poolId || fresh?.rate_limits.pools?.some(pool => pool.id === poolId);
  if (fresh && matchingPool && fresh.observed_at >= observed && (!annotation || fresh.observed_at > annotation.snapshot.observed_at)) {
    annotation = { evidence_id: state.evidence_id, snapshot: fresh };
  }
  if (!annotation) return fallback;
  const snapshot = sanitizeHealthQuota(annotation.snapshot, { identity, nowMs: annotation.snapshot.observed_at });
  if (!snapshot || snapshot.observed_at < observed || snapshot.observed_at > now) return fallback;
  const notice = classifyHealthNotice({ ...identity, received_at: snapshot.observed_at,
    error: 'rate_limit', quota_pool: poolId, quota: snapshot }, now);
  return { annotation, notice: notice.reason === 'rate_limit_unclassified' && !poolId ? fallback.notice : notice };
}
