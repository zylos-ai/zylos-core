import { registerHooks } from 'node:module';
import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

const schemaPath = new URL('../public/chat-schema.js', import.meta.url).pathname;
const sourceSchema = new URL('../../comm-bridge/scripts/c4-content-schema.js', import.meta.url).href;
registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL && new URL(specifier, context.parentURL).pathname === schemaPath) return next(sourceSchema, context);
  return next(specifier, context);
} });
const { composeContent, displayRow, parseExternalInbound, parseSentAnnotations, readableText } = await import('../public/js/wb/chat-compose-text.js');

// The annotation message is a text format shared by the web and App composers and read back by both message views:
// whatever either language pack composes must read back whole, and anything else must stay plain text.
test('annotation messages composed in either language read back as their items', () => {
  const annotations = [
    { messageId: 12, direction: 'out', timestamp: '2026-11-22T00:11:00Z', excerpt: 'Line one\nline two', length: 17, comment: 'ok\nnext' },
    { messageId: 34, direction: 'in', timestamp: '2026-11-22T00:12:00Z', excerpt: 'x'.repeat(4001), length: 5000, comment: '' },
  ];
  for (const lang of ['en', 'zh']) {
    const pack = JSON.parse(fs.readFileSync(new URL(`../public/i18n/wb.${lang}.json`, import.meta.url), 'utf8'));
    const t = (key, params = {}) => Object.entries(params).reduce((value, [name, param]) => value.replaceAll(`{${name}}`, param), pack[key] ?? key);
    const compose = text => composeContent({ text, annotations, timeZone: 'Asia/Singapore', t });
    const read = parseSentAnnotations(compose(''));
    assert.equal(read.text, null, lang);
    assert.deepEqual(read.items.map(item => [item.author, item.messageId, item.excerpt.length, item.comment]),
      [['AI', '12', 17, 'ok\nnext'], [t('chat.annotation.sendMe'), '34', 4000, '']], lang);
    assert.equal(read.items[0].excerpt, 'Line one\nline two', lang);
    assert.equal(parseSentAnnotations(compose('Mine\nwords')).text, 'Mine\nwords', lang);
    assert.equal(parseSentAnnotations(compose('').replace('c4_id=34', 'c4_id=x')), null, lang);
  }
  assert.equal(parseSentAnnotations('plain text'), null);
});

test('external inbound <current-message> wrappers unwrap for display and readableText while leaving Dashboard/outbound intact', () => {
  const raw = '[TG GROUP:dev]\n<smart-mode>\nDecide whether to respond.\n</smart-mode>\n\n'
    + '<replying-to>\n[Luna]: prev &lt;a&gt;\n</replying-to>\n\n'
    + '<current-message>\nHoward said: check &lt;tag&gt; &amp; logs\n</current-message>';
  const extIn = { channel: 'telegram', direction: 'in', content: raw };
  assert.equal(parseExternalInbound(raw), '> [Luna]: prev <a>\n\ncheck <tag> & logs');
  assert.equal(displayRow(extIn).content, '> [Luna]: prev <a>\n\ncheck <tag> & logs');
  assert.equal(readableText(extIn), '> [Luna]: prev <a>\n\ncheck <tag> & logs');

  const dashIn = { channel: 'dashboard', direction: 'in', content: raw };
  assert.equal(displayRow(dashIn).content, raw);

  const extOut = { channel: 'telegram', direction: 'out', content: raw };
  assert.equal(displayRow(extOut).content, raw);

  // Plain Markdown containing a literal fenced <current-message> example (with or without a bracketed first line, backtick or tilde fence) must stay intact.
  const plainMarkdown = 'Example wrapper:\n\n```xml\n<current-message>\nAlice said: hi\n</current-message>\n```\n\nTrailing explanation.';
  const plainExtIn = { channel: 'telegram', direction: 'in', content: plainMarkdown };
  assert.equal(parseExternalInbound(plainMarkdown), null);
  assert.equal(displayRow(plainExtIn).content, plainMarkdown);
  assert.equal(readableText(plainExtIn), plainMarkdown);

  const tildeWithHeader = '[Note]\n~~~xml\n<current-message>\nAlice said: hi\n</current-message>\n~~~\n\nTrailing explanation.';
  assert.equal(parseExternalInbound(tildeWithHeader), null);
  assert.equal(displayRow({ channel: 'telegram', direction: 'in', content: tildeWithHeader }).content, tildeWithHeader);

  // [MEDIA:…] inside <replying-to> or history blocks must not leak paths or duplicate; only top-level notices append.
  const withMedia = '[TG GROUP:dev]\n<group-context>\nBob: old\n[MEDIA:file]/tmp/history.pdf\n</group-context>\n\n'
    + '<replying-to>\nAlice: old shot\n[MEDIA:image]/tmp/quoted.png\n</replying-to>\n\n'
    + '<current-message>\nHoward said: sending a new one\n</current-message>\n'
    + '[MEDIA:image]/tmp/current.png';
  assert.equal(
    parseExternalInbound(withMedia),
    '> Alice: old shot\n\nsending a new one\n\n[MEDIA:image]/tmp/current.png',
  );
  // readableText (used by copy, quote preview, and search excerpt) replaces external [MEDIA:…] lines with the media placeholder rather than leaking local paths.
  const extMediaRow = { channel: 'telegram', direction: 'in', content: withMedia };
  assert.equal(
    readableText(extMediaRow),
    '> Alice: old shot\n\nsending a new one\n\n[Media] Attachment in the original channel',
  );
  assert.equal(
    readableText(extMediaRow, { t: key => key === 'chat.attachment.externalMedia' ? '[媒体] 原渠道附件' : key }),
    '> Alice: old shot\n\nsending a new one\n\n[媒体] 原渠道附件',
  );
  // Dashboard messages containing literal [MEDIA:…] text stay untouched.
  assert.equal(
    readableText({ channel: 'dashboard', direction: 'in', content: '[MEDIA:image]/tmp/current.png' }),
    '[MEDIA:image]/tmp/current.png',
  );

  // Unmatched fence inside <replying-to> metadata must not poison top-level fence detection.
  const unmatchedFenceReply = '[TG GROUP:dev]\n<replying-to>\n[Bob]: ```js\nconst x = 1;\n</replying-to>\n\n'
    + '<current-message>\nHoward said: real reply\n</current-message>';
  assert.equal(parseExternalInbound(unmatchedFenceReply), '> [Bob]: ```js\n> const x = 1;\n\nreal reply');

  // Feishu puts the sender on the routing header and only the user text in <current-message>; prose starting with "Alice said:" must stay intact.
  const feishuProse = '[Feishu GROUP:Dev] Howard said: <current-message>\nAlice said: ship it\n</current-message>';
  assert.equal(parseExternalInbound(feishuProse), 'Alice said: ship it');
  assert.equal(readableText({ channel: 'feishu', direction: 'in', content: feishuProse }), 'Alice said: ship it');
});
