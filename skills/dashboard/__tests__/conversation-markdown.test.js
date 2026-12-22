import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import '../public/js/markdown-it.min.js';
import { createDocument } from './helpers/conversation-dom.js';

// Resolve the browser aliases to the same shared sources; never evaluate source text.
const browserSchema = new URL('../public/chat-schema.js', import.meta.url).pathname;
const sourceSchema = new URL('../../comm-bridge/scripts/c4-content-schema.js', import.meta.url).href;
const browserDescriptors = new URL('../public/runtime-descriptors.js', import.meta.url).pathname;
const sourceDescriptors = new URL('../../../cli/lib/runtime/descriptors.js', import.meta.url).href;
registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL) {
    const resolved = new URL(specifier, context.parentURL).pathname;
    if (resolved === browserSchema) return next(sourceSchema, context);
    if (resolved === browserDescriptors) return next(sourceDescriptors, context);
  }
  return next(specifier, context);
} });
const { renderConversationContent } = await import('../public/js/wb/conversation-content.js');

// The timeline's markdown HTML for one plain chat message, through the page's own renderer setup.
function timelineHtml(text) {
  const document = createDocument();
  document.defaultView = { markdownit: globalThis.markdownit };
  const content = renderConversationContent({ document, row: { id: 1, content: text, displayContent: text }, t: key => key });
  const [formatted] = content.querySelectorAll('.conversation-markdown');
  assert.ok(formatted, 'the message text is rendered as markdown');
  return formatted.innerHTML;
}

test('chat lines shaped like [name]: text stay visible in the timeline', () => {
  assert.equal(timelineHtml('> [Jessie]: 先做登录\n\n@Agent'), '<blockquote>\n<p>[Jessie]: 先做登录</p>\n</blockquote>\n<p>@Agent</p>\n');
  assert.equal(timelineHtml('[Bob]: ok'), '<p>[Bob]: ok</p>\n');
  assert.equal(timelineHtml('[注意]: 先做登录\n正文'), '<p>[注意]: 先做登录<br>\n正文</p>\n');
});

test('timeline links and code blocks render as before', () => {
  const html = timelineHtml('see [docs](https://example.com/a) and https://example.com/b\n\n```\ncode\n```');
  assert.match(html, /<a href="https:\/\/example\.com\/a">docs<\/a>/);
  assert.match(html, /<a href="https:\/\/example\.com\/b">https:\/\/example\.com\/b<\/a>/);
  assert.match(html, /<pre><code>code\n<\/code><\/pre>/);
});

test('a reference-style link shows as text in the timeline, with its URL still linked', () => {
  const html = timelineHtml('[docs][1]\n\n[1]: https://example.com/a');
  assert.match(html, /<p>\[docs\]\[1\]<\/p>/);
  assert.match(html, /<p>\[1\]: <a href="https:\/\/example\.com\/a">https:\/\/example\.com\/a<\/a><\/p>/);
});
