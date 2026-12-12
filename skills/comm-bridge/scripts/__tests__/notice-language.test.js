import assert from 'node:assert/strict';
import test from 'node:test';
import { NOTICE_LANGUAGES, renderNotice } from '../notice-language.js';
import { HOST_NOTICE_TEMPLATES } from '../c4-host-notice.js';
import { FAILURE_NOTICE_TRANSLATIONS } from '../failure-receipt-template.js';
import { messageForStatus, STATUS_NOTICE_TRANSLATIONS } from '../status-notice-templates.js';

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

test('receive-failure notice renders both languages and accepts only error codes', () => {
  const status = { context: 'repeated_failure', noticeCode: 'could_not_receive', group: 'telegram:topic', count: 2 };
  const [zh, en] = messageForStatus({ ...status, reason: { code: 'TARGET_GONE' } }, {}, null).split('\n');
  assert.match(zh, /对话「telegram:topic」连续 2 次没能接收消息.*TARGET_GONE.*消息仍在队列中/);
  assert.match(en, /"telegram:topic" could not receive messages on 2 consecutive attempts.*TARGET_GONE.*Messages remain queued/);
  const fallback = messageForStatus({ ...status, reason: { code: 'private exception text' } }, {}, null);
  assert.match(fallback, /unknown/);
  assert.doesNotMatch(fallback, /private exception text/);
});
