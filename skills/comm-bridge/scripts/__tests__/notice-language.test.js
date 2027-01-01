import assert from 'node:assert/strict';
import test from 'node:test';
import { NOTICE_LANGUAGES, renderNotice } from '../notice-language.js';
import { HOST_NOTICE_TEMPLATES } from '../c4-host-notice.js';
import { FAILURE_NOTICE_TRANSLATIONS } from '../failure-receipt-template.js';
import { messageForStatus, STATUS_NOTICE_TRANSLATIONS, SUPERVISOR_USER_NOTICES } from '../status-notice-templates.js';

test('configured notices select one language, keep legacy formatting when unset and fall back to English', () => {
  const translations = { zh: '中文', en: 'English' };
  assert.equal(renderNotice(translations, { language: 'zh' }), '中文');
  assert.equal(renderNotice(translations, { language: 'en' }), 'English');
  assert.equal(renderNotice(translations), '中文\nEnglish');
  assert.equal(renderNotice(translations, { language: 'invalid' }), '中文\nEnglish');
  assert.equal(renderNotice(translations, { legacy: ['en'] }), 'English');
  assert.equal(renderNotice({ en: 'English' }, { language: 'zh' }), 'English');
});

test('all originally bilingual notice templates cover every supported language', () => {
  for (const table of [...STATUS_NOTICE_TRANSLATIONS, ...FAILURE_NOTICE_TRANSLATIONS, HOST_NOTICE_TEMPLATES]) {
    for (const [id, translations] of Object.entries(table)) {
      for (const code of Object.keys(NOTICE_LANGUAGES)) {
        const template = translations[code];
        assert.ok(typeof template === 'function' || template?.trim(), `${id} is missing ${code}`);
      }
    }
  }
});

test('user alerts describe the next step without exposing channel or diagnostic values', () => {
  const status = {
    context: 'repeated_failure', group: 'openmax:private-topic', count: 2, runtime: 'PRIVATE_RUNTIME',
    reason: { code: 'TARGET_GONE' }, oldestAt: Date.UTC(2026, 0, 1, 10, 5),
  };
  for (const [noticeCode, zhMeaning, enMeaning] of [
    ['ended_unexpectedly', /回复可能会延迟.*继续尝试恢复/, /Replies may be delayed.*keeps trying to recover/],
    ['could_not_restart', /继续重试.*等待恢复/, /keep trying.*wait for it to recover/],
    ['could_not_receive', /消息还在排队.*自动重试.*无需重发/, /still queued.*retry automatically.*no need to resend/],
    ['runtime_backlog', /起排队.*恢复后会自动继续.*无需重发/, /has been queued.*resume automatically.*no need to resend/],
    ['runtime_backlog_auth_failed', /起排队.*重新登录.*联系平台/, /has been queued.*Sign in again.*contact the platform/],
  ]) {
    const [zh, en] = messageForStatus({ ...status, noticeCode }, {}, null).split('\n');
    assert.match(zh, zhMeaning);
    assert.match(en, enMeaning);
    assert.doesNotMatch(zh + en, /OpenMax|private-topic|PRIVATE_RUNTIME|TARGET_GONE|tmux/i);
    if (!noticeCode.startsWith('runtime_backlog')) {
      assert.match(zh, /^\[Zylos\] 有一个对话连续 2 次/);
      assert.match(en, /^\[Zylos\] A conversation .* 2 /);
    }
  }
  const custom = { templates: { repeated_failure: { could_not_receive: { en: 'Custom {group} ({code})' } } } };
  assert.match(messageForStatus({ ...status, noticeCode: 'could_not_receive' }, custom, 'en'),
    /Custom openmax:private-topic \(TARGET_GONE\)/);
});

test('supervisor user templates explain each recovery path', () => {
  assert.match(SUPERVISOR_USER_NOTICES.startup_configuration_unreadable.zh, /检查设置并重启.*继续等待/);
  assert.match(SUPERVISOR_USER_NOTICES.startup_configuration_unreadable.en, /restart the service.*remain queued/);
  assert.match(SUPERVISOR_USER_NOTICES.run_ending_retained.zh, /继续尝试恢复.*无需重发/);
  assert.match(SUPERVISOR_USER_NOTICES.run_ending_retained.en, /keep trying to recover.*no need to resend/);
  assert.match(SUPERVISOR_USER_NOTICES.run_ending_deleted.zh, /不会自动继续.*发一条新消息/);
  assert.match(SUPERVISOR_USER_NOTICES.run_ending_deleted.en, /will not resume automatically.*Send a new message/);
});

test('pending backlog notice supports a localized template override and configured time zone', () => {
  const input = { context: 'repeated_failure', noticeCode: 'pending_backlog',
    count: 1, minutes: 25, oldestAt: Date.parse('2026-01-01T02:05:00Z') };
  const config = { timeZone: 'America/Los_Angeles', templates: { repeated_failure: {
    pending_backlog: { zh: '{count} 条消息等了 {minutes} 分钟。最早一条收到于 {oldestAt}。' },
  } } };
  assert.equal(messageForStatus(input, config, 'zh'),
    '[Zylos] 1 条消息等了 25 分钟。最早一条收到于 2025-12-31 18:05 America/Los_Angeles。');
  assert.equal(messageForStatus(input, config, 'en'),
    '[Zylos] 1 message has been queued for more than 25 minutes. The oldest arrived at 2025-12-31 18:05 America/Los_Angeles. Please do not resend.');
});

test('only credential launch errors change restart guidance and keep the other conversations suffix', () => {
  const input = { context: 'repeated_failure', noticeCode: 'could_not_restart', count: 5, others: 2 };
  const render = reason => messageForStatus({ ...input, reason }, {}, null);
  const code = 'CREDENTIAL_UNAVAILABLE';
  const message = render({ kind: 'launch_error', code });
  const [zh, en] = message.split('\n');
  assert.match(zh, /5 .*Dashboard.*2 /);
  assert.match(en, /5 attempts.*Dashboard.*2 other conversations/);
  assert.doesNotMatch(message, /CREDENTIAL_UNAVAILABLE/);
  assert.match(render({ kind: 'timeout', code, seconds: 30 }), /keep trying/);
  assert.match(render({ kind: 'launch_error', code: 'START_FAILED' }), /keep trying/);
});
