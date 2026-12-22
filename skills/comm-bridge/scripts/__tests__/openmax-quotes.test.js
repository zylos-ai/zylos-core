import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { extractExternalInboundDisplay, previewMessageText, projectC4Content } from '../c4-content-projection.js';

// Captured from zylos-openmax e142592f9a949dc90d2c04b8cd09b79c0b9301d0 formatInboundForC4.
const fixtures = JSON.parse(readFileSync(new URL('./fixtures/openmax-quotes.json', import.meta.url), 'utf8'));
const firstQuote = '**Quote 1**\n> Plan the login flow\n\nNote: Add SMS?';
const preview = (name, locale = 'en', channel = 'openmax') => previewMessageText(fixtures[name], { channel, locale });
const timeline = (name, locale = 'en') => extractExternalInboundDisplay(fixtures[name], { locale, channel: 'openmax' });

test('OpenMax quote blocks render as localized timeline entries and compact previews', () => {
  assert.equal(preview('mentionOnly'), '@Agent · 4 quotes');
  assert.equal(preview('mentionOnly', 'zh'), '@Agent · 4 条引用');
  assert.equal(preview('empty'), '1 quote');
  assert.equal(timeline('mentionOnly'), [
    '@Agent', firstQuote, '**Quote 2**\n> Review the budget\n\nNote: Enough?',
    '**Quote 3**\n> Meet on Wednesday\n\nNote: Earlier?',
    '**Quote 4**\n> Expect 10,000 users\n\nNote: Source?',
  ].join('\n\n'));
  assert.match(timeline('mentionOnly', 'zh'), /\*\*引用 1\*\*\n> Plan the login flow\n\n批注：Add SMS\?/);
  assert.equal(preview('text'), 'Please review');
  assert.equal(timeline('text'), 'Please review\n\n' + firstQuote);
  const mentionWithText = fixtures.text.replace('Please review', '@Agent Please review');
  assert.equal(previewMessageText(mentionWithText, { channel: 'openmax', locale: 'en' }), '@Agent Please review');
  assert.equal(preview('variants'), 'Check these');
  assert.equal(timeline('variants'), [
    'Check these', '**Quote 1**\n已撤回\n\nNote: What was it?',
    '**Quote 2**\n\nNote: Note without an excerpt',
    '**Quote 3**\n> First <line> & details\n>   second line\n> \n> last line…',
  ].join('\n\n'));
  const mixedNumbering = fixtures.mentionOnly.replace('<quote n="1"', '<quote').replace('<quote n="2"', '<quote n="1"');
  assert.deepEqual(extractExternalInboundDisplay(mixedNumbering, { channel: 'openmax', locale: 'en' })
    .match(/^\*\*Quote.*\*\*$/gm), ['**Quote**', '**Quote 1**', '**Quote 3**', '**Quote 4**']);
  assert.deepEqual(extractExternalInboundDisplay(mixedNumbering, { channel: 'openmax', locale: 'zh' })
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
  assert.equal(extractExternalInboundDisplay(content, { channel: 'openmax', locale: 'en' }), timeline('mentionOnly'));
  assert.equal(previewMessageText(content, { channel: 'openmax', locale: 'en' }), preview('mentionOnly'));
});

test('sender-entered quote tags stay visible even alongside bridge quotes', () => {
  assert.equal(preview('literal'), '<quotes count="1"> </quotes>');
  assert.equal(timeline('literal'), '<quotes count="1">\n  </quotes>\n\n' + firstQuote);
  assert.equal(preview('literalOnly'), '<quotes count="1">');
  assert.equal(timeline('literalOnly'), '<quotes count="1">');
});

test('OpenMax previews decode the whole body regardless of whether quotes are attached', () => {
  const escapedText = 'a &lt;b&gt; &amp; c';
  const withQuote = fixtures.text.replace('Please review', escapedText);
  const withoutQuote = fixtures.literalOnly.replace('&lt;quotes count="1"&gt;', escapedText);
  assert.equal(previewMessageText(withQuote, { channel: 'openmax' }), 'a <b> & c');
  assert.equal(previewMessageText(withoutQuote, { channel: 'openmax' }), 'a <b> & c');
});

test('other channels retain their own projection', () => {
  const otherChannel = fixtures.text.replace('[OPENMAX GROUP:Example]', '[OTHER GROUP:Example]');
  assert.match(previewMessageText(otherChannel, { channel: 'other' }), /<quotes count="1">/);
  assert.match(extractExternalInboundDisplay(otherChannel, { channel: 'other' }), /<quotes count="1">/);
});

test('OpenMax fixtures are projected byte for byte for the agent', () => {
  for (const content of Object.values(fixtures)) {
    assert.deepEqual(Buffer.from(projectC4Content(content, { c4Id: 42 })), Buffer.from(content));
  }
});
