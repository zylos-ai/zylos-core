import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyHealthNotice } from '../health-notice-classification.js';

test('rate-limit attribution retains the exhausted pool and rejects stale or expired evidence', () => {
  const now = 1_800_000_000_000;
  const identity = { runtime: 'agy', session_id: 'session', claude_pid: 2 };
  const quota = { ...identity, schema_version: 1, source: 'statusline', observed_at: now - 1000,
    rate_limits: { pools: [
      { id: 'primary', label: 'Primary', five_hour: { used_percentage: 25, resets_at: now / 1000 + 120 } },
      { id: 'secondary', label: 'Secondary', five_hour: { used_percentage: 100, resets_at: now / 1000 + 60 } },
    ] } };
  const event = { ...identity, error: 'rate_limit', received_at: now, quota, quota_pool: 'secondary' };
  const notice = classifyHealthNotice(event, now);
  assert.deepEqual(notice.quotaPools, ['Secondary']);
  assert.equal(notice.resetAt, now + 60000);
  assert.equal(classifyHealthNotice(event, now + 60000).reason, 'rate_limit_unclassified');
  assert.equal(classifyHealthNotice({ ...event, quota: { ...quota, observed_at: now - 60001 } }, now).quotaPools, undefined);
  assert.equal(classifyHealthNotice({ ...event, quota_pool: 'primary' }, now).quotaPools, undefined);
  assert.equal(classifyHealthNotice({ ...event, quota_pool: undefined }, now).quotaPools, undefined);
});
