import assert from 'node:assert/strict';
import test from 'node:test';
import '../public/js/markdown-it.min.js';
import { codeBlockText, createMarkdownRenderer } from '../public/js/markdown-config.js';

// Native import follows the browser bundle's global export, without reevaluating source.
const buildRenderer = () => createMarkdownRenderer(globalThis.markdownit, key => `[${key}]`);

test('raw HTML in memory content stays escaped, never executed', () => {
  const md = buildRenderer();
  const html = md.render('<img src=x onerror=alert(1)>\n\n<script>alert(2)</script>');
  assert.doesNotMatch(html, /<img/);
  assert.doesNotMatch(html, /<script/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /&lt;script&gt;/);
});

test('javascript: link destinations are not rendered as links', () => {
  const md = buildRenderer();
  const html = md.render('[x](javascript:alert(1))');
  assert.doesNotMatch(html, /href="javascript:/);
});

test('every code block carries a copy button that copies its escaped code exactly', () => {
  const html = buildRenderer().render('```sh\necho "<b>" && ls\n```\n\n    indented line\n');
  const blocks = html.match(/<div class="md-code">[\s\S]*?<\/div>/g);
  assert.equal(blocks.length, 2);
  for (const block of blocks) {
    assert.match(block, /<\/pre>\n?<button type="button" class="md-code-copy" data-code-copy data-i18n-title="chat\.copy\.code" title="\[chat\.copy\.code\]">/);
  }
  assert.match(blocks[0], /echo &quot;&lt;b&gt;&quot; &amp;&amp; ls/);
  // The text a button copies: the pre's text without the final line break.
  const pre = { textContent: 'echo "<b>" && ls\n' };
  const button = { closest: () => ({ querySelector: () => pre }) };
  assert.equal(codeBlockText(button), 'echo "<b>" && ls');
});

const buildMemoryRenderer = () => createMarkdownRenderer(globalThis.markdownit, key => `[${key}]`, { referenceLinks: false });

test('lines shaped like [name]: text stay visible in memory content', () => {
  const md = buildMemoryRenderer();
  assert.equal(md.render('> [Jessie]: 先做登录\n\n@Agent'), '<blockquote>\n<p>[Jessie]: 先做登录</p>\n</blockquote>\n<p>@Agent</p>\n');
  assert.equal(md.render('[Bob]: ok'), '<p>[Bob]: ok</p>\n');
  assert.equal(md.render('[注意]: 先做登录\n正文'), '<p>[注意]: 先做登录\n正文</p>\n');
});

test('memory links and code blocks render as before; reference-style links show as text', () => {
  const md = buildMemoryRenderer();
  const html = md.render('see [docs](https://example.com/a) and https://example.com/b\n\n```\ncode\n```');
  assert.match(html, /<a href="https:\/\/example\.com\/a" target="_blank" rel="noopener noreferrer">docs<\/a>/);
  assert.match(html, /<a href="https:\/\/example\.com\/b" target="_blank" rel="noopener noreferrer">https:\/\/example\.com\/b<\/a>/);
  assert.match(html, /<pre><code>code\n<\/code><\/pre>/);
  const reference = md.render('[docs][1]\n\n[1]: https://example.com/a');
  assert.match(reference, /<p>\[docs\]\[1\]<\/p>/);
  assert.match(reference, /<p>\[1\]: <a href="https:\/\/example\.com\/a" target="_blank" rel="noopener noreferrer">https:\/\/example\.com\/a<\/a><\/p>/);
});

test('the default renderer (component changelogs) still resolves reference-style links', () => {
  const html = buildRenderer().render('## [1.2.0] - 2026-12-01\n\n[1.2.0]: https://example.com/compare/v1.1.0...v1.2.0');
  assert.match(html, /<h2><a href="https:\/\/example\.com\/compare\/v1\.1\.0\.\.\.v1\.2\.0" target="_blank" rel="noopener noreferrer">1\.2\.0<\/a> - 2026-12-01<\/h2>/);
  assert.doesNotMatch(html, /\[1\.2\.0\]:/);
});
