import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { CONTENT_PREFIX } from '../c4-content-schema.js';
import { extractExternalInboundDisplay, projectC4Content } from '../c4-content-projection.js';

const fixtures = JSON.parse(fs.readFileSync(new URL('../../../../test/fixtures/c4-content-protocol.json', import.meta.url), 'utf8'));
const invalid = '[C4 content invalid; c4_id=123]';

for (const fixture of fixtures.ordinary) test(`projection preserves ordinary ${fixture.name}`, () => {
  assert.equal(projectC4Content(fixture.content, { c4Id: 123 }), fixture.content);
});
for (const fixture of fixtures.valid) test(`projection exposes only fallback and references for ${fixture.name}`, () => {
  const { fallbackText, messageId, interruptId } = fixture.envelope;
  const reference = `[C4 messageId=${messageId}${interruptId === undefined ? '' : ` interruptId=${interruptId}`}; c4_id=123]`;
  assert.equal(projectC4Content(fixture.content, { c4Id: 123 }), `${fallbackText}\n${reference}`);
});
for (const fixture of fixtures.invalid) test(`projection preserves only qualified fallback for invalid ${fixture.name}`, () => {
  const fallback = fixture.reason === 'invalid_envelope' && fixture.name !== 'missing_fallback'
    ? JSON.parse(fixture.content.slice(CONTENT_PREFIX.length)).fallbackText + '\n' : '';
  assert.equal(projectC4Content(fixture.content, { c4Id: 123 }), fallback + invalid);
});

test('all channels and both directions use the same protocol without modifying the row', () => {
  for (const channel of ['dashboard', 'telegram', 'other_component']) {
    for (const [direction, name] of [['out', 'single'], ['in', 'answer_single_select']]) {
      const content = fixtures.valid.find(row => row.name === name).content;
      const row = Object.freeze({ id: 123, channel, direction, content });
      const before = JSON.stringify(row);
      assert.equal(projectC4Content(row.content, { c4Id: row.id }), projectC4Content(content, { c4Id: 123 }));
      assert.equal(JSON.stringify(row), before);
    }
  }
});

test('external inbound display decodes text and quotes and keeps only current media notices', () => {
  const content = '[TG GROUP:dev]\r\n<group-context>\r\n[MEDIA:file]/private/history\r\n</group-context>\r\n'
    + '<replying-to>\r\n[Bob]: &lt;previous&gt;\r\n[MEDIA:image]/private/quote\r\nNext line\r\n</replying-to>\r\n'
    + '<current-message>\r\nAlice said: &lt;current&gt; &amp; &amp;lt;\r\n</current-message>\r\n'
    + '[MEDIA:file]/private/current\r\n---- [reply-via sanitized]: /private/route\r\n[MEDIA:file]/private/route-tail';
  assert.equal(extractExternalInboundDisplay(content),
    '> [Bob]: <previous>\n> Next line\n\n<current> & &lt;\n\n[MEDIA:file]/private/current');
});

test('code fences keep literal channel markers out of the display projection', () => {
  const wrapper = '<current-message>\nAlice said: Example\n</current-message>';
  for (const fence of ['\x60\x60\x60', '~~~']) {
    assert.equal(extractExternalInboundDisplay('[TG DM]\n' + fence + 'xml\n' + wrapper + '\n' + fence), null);
  }
  assert.equal(extractExternalInboundDisplay(wrapper), null);
});

test('an inline sender keeps the Feishu body intact and quote fences stay inside their block', () => {
  const content = '[Feishu GROUP:dev] Howard said: <replying-to>\n[Bob]: old code\n\x60\x60\x60js\nconst x = 1;\n</replying-to>\n\n'
    + '<current-message>\nAlice said: ship it\n</current-message> ---- reply via: /private/route';
  assert.equal(extractExternalInboundDisplay(content), '> [Bob]: old code\n> \x60\x60\x60js\n> const x = 1;\n\nAlice said: ship it');
});

test('an overflow pointer has no external inbound display projection', () => {
  assert.equal(extractExternalInboundDisplay('[TG DM]\n<current-message>\nAlice said: preview\n</current-message>\n[C4] Full message /private/full'), null);
  assert.equal(extractExternalInboundDisplay('[TG DM]\n<current-message>\n</current-message>'), null);
});

test('media-only inbound messages omit the channel sender prefix', () => {
  const withoutCaption = '[TG DM]\n<current-message>\nAlice said: \n</current-message>';
  const media = '[MEDIA:image]/private/photo.jpg';
  assert.equal(extractExternalInboundDisplay(withoutCaption + '\n' + media), media);
  assert.equal(extractExternalInboundDisplay(withoutCaption), null);
});
