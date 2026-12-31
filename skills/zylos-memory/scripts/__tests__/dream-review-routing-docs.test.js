import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const readReference = file => readFileSync(new URL(`../../references/${file}.md`, import.meta.url), 'utf8');

test('owner approval preserves the selected route and presents review scope', () => {
  const approval = readReference('dream-rule-review');
  const automatic = readReference('dream-review-automatic');
  for (const review of [approval, automatic]) {
    assert.doesNotMatch(review, /zylos config set alert_target|where the owner\s+wants alerts delivered|the exact destination file/);
  }
  assert.match(approval, /SESSION_GROUP_QUERY_FAILED`?, keep the review pending and retry\s+during the next review using the same owner route\. Do not switch to Dashboard\s+Origin/);
  assert.match(approval, /If delivery is unconfirmed,\s+keep the review pending/);
  assert.match(approval, /long-term rules or identity, whether it applies to all\s+conversations or one group/);
  assert.match(automatic, /\[\x60askOwnerVia\x60 workflow\]\(dream-rule-review\.md#ask-the-owner\)/);
});
