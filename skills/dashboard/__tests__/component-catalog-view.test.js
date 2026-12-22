import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { createDocument, allNodes } from './helpers/conversation-dom.js';
import { CONTENT_PREFIX, COMPONENT_DEFINITIONS, REGISTERED_COMPONENT_KEYS, makeQuestionSummary,
  parseC4Content } from '../../comm-bridge/scripts/c4-content-schema.js';

const browserSchema = new URL('../public/chat-schema.js', import.meta.url).pathname;
const sourceSchema = new URL('../../comm-bridge/scripts/c4-content-schema.js', import.meta.url).href;
const browserDescriptors = new URL('../public/runtime-descriptors.js', import.meta.url).pathname;
const sourceDescriptors = new URL('../../../cli/lib/runtime/descriptors.js', import.meta.url).href;
registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL && new URL(specifier, context.parentURL).pathname === browserDescriptors) return next(sourceDescriptors, context);
  if (context.parentURL && new URL(specifier, context.parentURL).pathname === browserSchema) return next(sourceSchema, context);
  return next(specifier, context);
} });
const { renderChatContent } = await import('../public/js/wb/chat-blocks.js');

// Actual DOM renderer boundary, in-memory document only. Run when catalog
// implementation claims or renderer registration changes, skip unrelated IO.
test('every advertised component has a shipped renderer beyond fallback text', () => {
  const advertised = COMPONENT_DEFINITIONS.filter(item => REGISTERED_COMPONENT_KEYS.includes(item.key));
  assert.deepEqual(advertised.map(item => item.key), REGISTERED_COMPONENT_KEYS);
  for (const item of advertised) {
    const envelope = structuredClone(item.example);
    const block = envelope.blocks.find(block => block.type === item.type);
    assert.ok(block, item.key);
    block.fallbackText = 'catalog-render-fallback-sentinel';
    delete block.status;
    if (envelope.interrupt) envelope.questionSummary = makeQuestionSummary(envelope);
    assert.equal(parseC4Content(CONTENT_PREFIX + JSON.stringify(envelope)).kind, 'envelope', item.key);
    const document = createDocument();
    const root = renderChatContent({ document, row: { id: 1, direction: 'out', content: CONTENT_PREFIX + JSON.stringify(envelope) } });
    assert.equal(root.textContent.includes('catalog-render-fallback-sentinel'), false, item.key);
    assert.equal(allNodes(root).some(node => node.className?.includes('chat-block-error')), false, item.key);
    if (item.type === 'diagram') {
      const flow = root.querySelector('ol.chat-diagram-flow');
      assert.ok(flow, item.key);
      const steps = flow.querySelectorAll('li.chat-diagram-step');
      assert.equal(steps.length, block.data.steps.length, item.key);
      for (const [index, step] of block.data.steps.entries()) {
        const boxes = steps[index].querySelectorAll('.chat-diagram-node');
        assert.equal(boxes.length, step.nodes.length, item.key);
        assert.deepEqual(boxes.map(box => box.querySelector('.chat-diagram-label').textContent),
          step.nodes.map(node => node.label), item.key);
      }
      continue;
    }
    if (item.type === 'metric') {
      // The current and the earlier value both carry the unit.
      assert.equal(root.querySelector('.chat-metric-value').textContent, String(block.data.value), item.key);
      assert.equal(root.querySelector('.chat-metric-unit').textContent, block.data.unit, item.key);
      assert.equal(root.querySelector('.chat-metric-previous-value').textContent, `${block.data.previous.value} ${block.data.unit}`, item.key);
      continue;
    }
    if (item.type === 'diff') {
      // Rows are literal text: markup in a row never becomes an element.
      const rows = block.data.hunks.flatMap(hunk => hunk.rows);
      assert.equal(root.querySelectorAll('.chat-diff-split .chat-diff-row').length, rows.length, item.key);
      const inline = root.querySelectorAll('.chat-diff-inline .chat-diff-row');
      assert.equal(inline.length, rows.length + rows.filter(row => row.op === 'replace').length, item.key);
      const markup = rows.find(row => /<script>/.test(row.new ?? row.old ?? row.text ?? '')).new;
      assert.ok(inline.some(row => row.textContent.includes(markup)), item.key);
      assert.equal(allNodes(root).some(node => ['B', 'SCRIPT'].includes(node.tagName)), false, item.key);
      continue;
    }
    const expectedTag = ['time_series', 'breakdown', 'category_series'].includes(item.type) ? 'TABLE'
      : item.type === 'choice' ? 'UL' : item.type === 'form_intent' ? 'DL' : 'P';
    assert.ok(allNodes(root).some(node => node.tagName === expectedTag), item.key);
  }
});
