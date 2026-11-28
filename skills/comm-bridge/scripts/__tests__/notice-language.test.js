import assert from 'node:assert/strict';
import test from 'node:test';
import { NOTICE_LANGUAGES, renderNotice } from '../notice-language.js';
import { HOST_NOTICE_TEMPLATES } from '../c4-host-notice.js';
import { FAILURE_NOTICE_TRANSLATIONS } from '../failure-receipt-template.js';
import { STATUS_NOTICE_TRANSLATIONS } from '../status-notice-templates.js';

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
