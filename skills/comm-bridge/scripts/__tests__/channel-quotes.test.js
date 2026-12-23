import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { extractExternalInboundDisplay, previewMessageText, projectC4Content } from '../c4-content-projection.js';

// Captured from zylos-openmax e142592f9a949dc90d2c04b8cd09b79c0b9301d0 formatInboundForC4.
const captured = JSON.parse(readFileSync(new URL('./fixtures/openmax-quotes.json', import.meta.url), 'utf8'));
const toChannelMessage = content => content
  .replace(/^\[OPENMAX GROUP:[^\n]+\]/, '[TG GROUP:Example]')
  .replace(/\n<openmax-instruction>[\s\S]*?<\/openmax-instruction>\n/, '');
const fixtures = Object.fromEntries(Object.entries(captured).map(
  ([name, content]) => [name, toChannelMessage(content)],
));
const firstQuote = '**Quote 1**\n> Plan the login flow\n\nNote: Add SMS?';
const preview = (name, locale = 'en') => previewMessageText(fixtures[name], { locale });
const timeline = (name, locale = 'en') => extractExternalInboundDisplay(fixtures[name], { locale });

test('Channel quote blocks render as localized timeline entries and compact previews', () => {
  assert.equal(preview('mentionOnly'), '@Agent · 4 quotes');
  assert.equal(preview('mentionOnly', 'zh'), '@Agent · 4 条引用');
  assert.equal(preview('empty'), '1 quote');
  const bodyWithOnlyQuotes = fixtures.text.replace('Mia said: Please review\n', '');
  assert.equal(previewMessageText(bodyWithOnlyQuotes, { locale: 'en' }), '1 quote');
  assert.equal(extractExternalInboundDisplay(bodyWithOnlyQuotes, { locale: 'en' }), firstQuote);
  assert.equal(timeline('mentionOnly'), [
    '@Agent', firstQuote, '**Quote 2**\n> Review the budget\n\nNote: Enough?',
    '**Quote 3**\n> Meet on Wednesday\n\nNote: Earlier?',
    '**Quote 4**\n> Expect 10,000 users\n\nNote: Source?',
  ].join('\n\n'));
  assert.match(timeline('mentionOnly', 'zh'), /\*\*引用 1\*\*\n> Plan the login flow\n\n批注：Add SMS\?/);
  assert.equal(preview('text'), 'Please review');
  assert.equal(timeline('text'), 'Please review\n\n' + firstQuote);
  const mentionWithText = fixtures.text.replace('Please review', '@Agent Please review');
  assert.equal(previewMessageText(mentionWithText, { locale: 'en' }), '@Agent Please review');
  assert.equal(preview('variants'), 'Check these');
  assert.equal(timeline('variants'), [
    'Check these', '**Quote 1**\nRecalled\n\nNote: What was it?',
    '**Quote 2**\n\nNote: Note without an excerpt',
    '**Quote 3**\n> First <line> & details\n>   second line\n> \n> last line…',
  ].join('\n\n'));
  const mixedNumbering = fixtures.mentionOnly.replace('<quote n="1"', '<quote').replace('<quote n="2"', '<quote n="1"');
  assert.deepEqual(extractExternalInboundDisplay(mixedNumbering, { locale: 'en' })
    .match(/^\*\*Quote.*\*\*$/gm), ['**Quote**', '**Quote 1**', '**Quote 3**', '**Quote 4**']);
  assert.deepEqual(extractExternalInboundDisplay(mixedNumbering, { locale: 'zh' })
    .match(/^\*\*引用.*\*\*$/gm), ['**引用**', '**引用 1**', '**引用 3**', '**引用 4**']);
  assert.equal(preview('omitted'), '@Agent · 2 quotes');
  assert.equal(timeline('omitted'), '@Agent\n\n' + firstQuote + '\n\n1 more quote not shown');
  assert.match(timeline('omitted', 'zh'), /\n\n另有 1 条引用未显示$/);
});

test('a merged forward remains in the body before the attached quotes', () => {
  assert.equal(preview('merged'), '[Forwarded conversation] Lee: First message');
  assert.equal(timeline('merged'), '[Forwarded conversation]\nLee: First message\n\n' + firstQuote);
});

test('a quote block without an agent-facing introduction retains its first entry', () => {
  const content = fixtures.mentionOnly.replace(/\nThis message carries [^\n]*\n/, '\n');
  assert.notEqual(content, fixtures.mentionOnly);
  assert.equal(extractExternalInboundDisplay(content, { locale: 'en' }), timeline('mentionOnly'));
  assert.equal(previewMessageText(content, { locale: 'en' }), preview('mentionOnly'));
});

test('sender-entered quote tags stay visible even alongside bridge quotes', () => {
  assert.equal(preview('literal'), '<quotes count="1"> </quotes>');
  assert.equal(timeline('literal'), '<quotes count="1">\n  </quotes>\n\n' + firstQuote);
  assert.equal(preview('literalOnly'), '<quotes count="1">');
  assert.equal(timeline('literalOnly'), '<quotes count="1">');
});

test('Channel previews decode the whole body regardless of whether quotes are attached', () => {
  const escapedText = 'a &lt;b&gt; &amp; c';
  const withQuote = fixtures.text.replace('Please review', escapedText);
  const withoutQuote = fixtures.literalOnly.replace('&lt;quotes count="1"&gt;', escapedText);
  assert.equal(previewMessageText(withQuote), 'a <b> & c');
  assert.equal(previewMessageText(withoutQuote), 'a <b> & c');
});

test('routing headers and channel options do not change quote projection', () => {
  const openMaxHeader = fixtures.mentionOnly.replace('[TG GROUP:Example]', '[OPENMAX GROUP:Example]');
  for (const content of [openMaxHeader, fixtures.mentionOnly]) {
    for (const options of [{ locale: 'en' }, { locale: 'en', channel: 'openmax' }, { locale: 'en', channel: 'telegram' }]) {
      assert.equal(previewMessageText(content, options), '@Agent · 4 quotes');
      assert.equal(extractExternalInboundDisplay(content, options), timeline('mentionOnly'));
    }
  }
});

test('quote numbering works with reordered attributes and without source-kind', () => {
  const content = fixtures.variants.replace(
    '<quote n="2" source-kind="chat-message" message-id="example-2">', '<quote message-id="9" n="2">',
  );
  assert.match(extractExternalInboundDisplay(content, { locale: 'en' }), /\*\*Quote 2\*\*\n\nNote: Note without an excerpt/);
  const singleQuoted = content.replace('n="2">', "n='2'>");
  assert.doesNotMatch(extractExternalInboundDisplay(singleQuoted, { locale: 'en' }), /Note without an excerpt/);
});

test('recalled labels follow the reader locale and ignore the producer text', () => {
  const content = fixtures.variants.replace('<recalled>已撤回</recalled>', '<recalled>Producer text</recalled>');
  for (const [locale, label] of [['en', 'Recalled'], ['zh', '已撤回']]) {
    const display = extractExternalInboundDisplay(content, { locale });
    assert.ok(display.split('\n').includes(label));
    assert.equal(display, timeline('variants', locale));
  }
});

test('OpenMax fixtures are projected byte for byte for the agent', () => {
  for (const content of Object.values(captured)) {
    assert.deepEqual(Buffer.from(projectC4Content(content, { c4Id: 42 })), Buffer.from(content));
  }
});
