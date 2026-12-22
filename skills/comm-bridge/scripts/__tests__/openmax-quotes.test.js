import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { extractExternalInboundDisplay, previewMessageText, projectC4Content } from '../c4-content-projection.js';

// Captured from zylos-openmax e142592f9a949dc90d2c04b8cd09b79c0b9301d0 formatInboundForC4.
const fixtures = JSON.parse(readFileSync(new URL('./fixtures/openmax-quotes.json', import.meta.url), 'utf8'));
const firstQuote = '**Quote 1**\n> Plan the login flow\n\nNote: Add SMS?';
const preview = (name, locale = 'en', channel = 'openmax') => previewMessageText(fixtures[name], { channel, locale });
const timeline = (name, locale = 'en') => extractExternalInboundDisplay(fixtures[name], { locale, channel: 'openmax' });

test('OpenMax mention-only quote previews and timeline labels follow the Dashboard locale', () => {
  assert.equal(preview('mentionOnly'), '@Agent · 4 quotes');
  assert.equal(preview('mentionOnly', 'zh'), '@Agent · 4 条引用');
  assert.equal(preview('empty'), '1 quote');
  assert.equal(timeline('mentionOnly'), [
    '@Agent', firstQuote, '**Quote 2**\n> Review the budget\n\nNote: Enough?',
    '**Quote 3**\n> Meet on Wednesday\n\nNote: Earlier?',
    '**Quote 4**\n> Expect 10,000 users\n\nNote: Source?',
  ].join('\n\n'));
  assert.match(timeline('mentionOnly', 'zh'), /\*\*引用 1\*\*\n> Plan the login flow\n\n批注：Add SMS\?/);
});

test('OpenMax quote display retains sender text and the merged forward', () => {
  assert.equal(preview('text'), 'Please review');
  assert.equal(timeline('text'), 'Please review\n\n' + firstQuote);
  assert.equal(preview('merged'), '[Forwarded conversation] Lee: First message');
  assert.equal(timeline('merged'), '[Forwarded conversation]\nLee: First message\n\n' + firstQuote);
});

test('OpenMax quote display covers recalled, note-only, truncated and multiline excerpts', () => {
  assert.equal(preview('variants'), 'Check these');
  assert.equal(timeline('variants'), [
    'Check these', '**Quote 1**\n已撤回\n\nNote: What was it?',
    '**Quote 2**\n\nNote: Note without an excerpt',
    '**Quote 3**\n> First <line> & details\n>   second line\n> \n> last line…',
  ].join('\n\n'));
});

test('OpenMax omitted entries use the total in previews and an omission line in the timeline', () => {
  assert.equal(preview('omitted'), '@Agent · 2 quotes');
  assert.equal(timeline('omitted'), '@Agent\n\n' + firstQuote + '\n\n1 more quote not shown');
  assert.match(timeline('omitted', 'zh'), /\n\n另有 1 条引用未显示$/);
});

test('sender-entered quote tags stay visible and other channels keep their existing projection', () => {
  assert.equal(preview('literal'), '<quotes count="1"> </quotes>');
  assert.equal(timeline('literal'), '<quotes count="1">\n  </quotes>\n\n' + firstQuote);
  assert.equal(preview('literalOnly'), '<quotes count="1">');
  assert.equal(timeline('literalOnly'), '<quotes count="1">');
  const otherChannel = fixtures.text.replace('[OPENMAX GROUP:Example]', '[OTHER GROUP:Example]');
  assert.match(previewMessageText(otherChannel, { channel: 'other' }), /<quotes count="1">/);
  assert.match(extractExternalInboundDisplay(otherChannel, { channel: 'other' }), /<quotes count="1">/);
});

test('OpenMax fixtures are projected byte for byte for the agent', () => {
  for (const content of Object.values(fixtures)) {
    assert.deepEqual(Buffer.from(projectC4Content(content, { c4Id: 42 })), Buffer.from(content));
  }
});
