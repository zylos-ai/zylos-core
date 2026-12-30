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

test('user alerts give the channel and next step without exposing diagnostic values', () => {
  const status = {
    context: 'repeated_failure', group: 'telegram:private-topic', count: 2, runtime: 'PRIVATE_RUNTIME',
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
    assert.doesNotMatch(zh + en, /private-topic|PRIVATE_RUNTIME|TARGET_GONE|tmux/);
    if (!noticeCode.startsWith('runtime_backlog')) {
      assert.match(zh, /Telegram 上的一个对话/);
      assert.match(en, /A conversation on Telegram/);
    }
  }
  const custom = { templates: { repeated_failure: { could_not_receive: { en: 'Custom {group} ({code})' } } } };
  assert.match(messageForStatus({ ...status, noticeCode: 'could_not_receive' }, custom, 'en'),
    /Custom telegram:private-topic \(TARGET_GONE\)/);
});

test('supervisor user templates explain each recovery path', () => {
  assert.match(SUPERVISOR_USER_NOTICES.startup_configuration_unreadable.zh, /检查设置并重启.*继续等待/);
  assert.match(SUPERVISOR_USER_NOTICES.startup_configuration_unreadable.en, /restart the service.*remain queued/);
  assert.match(SUPERVISOR_USER_NOTICES.run_ending_retained.zh, /继续尝试恢复.*无需重发/);
  assert.match(SUPERVISOR_USER_NOTICES.run_ending_retained.en, /keep trying to recover.*no need to resend/);
  assert.match(SUPERVISOR_USER_NOTICES.run_ending_deleted.zh, /不会自动继续.*发一条新消息/);
  assert.match(SUPERVISOR_USER_NOTICES.run_ending_deleted.en, /will not resume automatically.*Send a new message/);
});
