import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { detectApiErrorText } from '../shared/api-error-patterns.js';
import { HEALTH_NOTICE_RULES } from '../shared/health-notice-rules.js';
import { matchHealthNoticeText } from '../../../../skills/activity-monitor/scripts/health-notice-match.js';

describe('heartbeat API error patterns', () => {

  it('detects existing API error patterns', () => {
    const result = detectApiErrorText('APIError: 400 invalid_request_error');

    assert.equal(result.detected, true);
    assert.equal(result.pattern, 'APIError: 400');
  });

  it('does not match ordinary image discussion text', () => {
    const result = detectApiErrorText('Please resize this image to 2000px before sending it.');

    assert.equal(result.detected, false);
  });

  it('matches safeguards refusal with parenthetical model context suffix without matching ordinary prose', () => {
    const opusLine = "API Error: Opus 5.5 (1M context)'s safeguards flagged this message. Details: [reasoning_extraction]";
    const claudeOpusLine = "API Error: Claude Opus 5.5 (1M context)'s safeguards flagged this session.";
    assert.equal(detectApiErrorText(opusLine).detected, true);
    assert.equal(detectApiErrorText(claudeOpusLine).detected, true);
    assert.deepEqual(matchHealthNoticeText({ error_details: opusLine }, HEALTH_NOTICE_RULES), { sourceId: 33, kind: 'excluded' });
    assert.deepEqual(matchHealthNoticeText({ error_details: claudeOpusLine }, HEALTH_NOTICE_RULES), { sourceId: 33, kind: 'excluded' });
    assert.equal(detectApiErrorText('If safeguards flagged this message, check the logs.').detected, false);
  });
});
