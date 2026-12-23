import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { Node, createDocument } from './fixtures/workbench-dom.js';

const browserDescriptors = new URL('../public/runtime-descriptors.js', import.meta.url).pathname;
const sourceDescriptors = new URL('../../../cli/lib/runtime/descriptors.js', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL && new URL(specifier, context.parentURL).pathname === browserDescriptors) {
      return next(sourceDescriptors, context);
    }
    return next(specifier, context);
  },
});
const { isDefaultPrice, priceOverrides } = await import('../public/js/pricing-form.js');
const { appendPriceRow, collectPriceRows, runtimePricesToSave } = await import('../public/js/wb/settings-pricing.js');

// The shared fixture only finds nodes by class; price rows are also read by tag and replaced in place.
class PriceNode extends Node {
  querySelectorAll(selector) {
    if (!/^[a-z]+$/.test(selector)) return super.querySelectorAll(selector);
    return this.children.flatMap(child => [...(child.tagName === selector.toUpperCase() ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  replaceWith(node) { this.parentNode.insertBefore(node, this); this.remove(); }
}
function priceDocument() {
  const document = createDocument();
  document.createElement = tag => new PriceNode(tag, document);
  return document;
}
const typeInto = (input, value) => { input.value = value; input.dispatch('input'); };

const builtIn = { input: 5, output: 25, cacheRead: 0.5, cacheCreation: 10, longContext: { threshold: 200000, input: 10, output: 37.5 } };
const custom = { input: 1, output: 2, cacheRead: 0.1, cacheCreation: 1.5 };

test('only price rows that differ from the built-in row are overrides', () => {
  const defaults = { 'claude-a': builtIn, 'claude-b': { ...custom } };
  assert.equal(isDefaultPrice(structuredClone(builtIn), defaults, 'claude-a'), true);
  assert.equal(isDefaultPrice({ ...builtIn, input: 6 }, defaults, 'claude-a'), false);
  assert.equal(isDefaultPrice({ ...builtIn, longContext: { ...builtIn.longContext, output: 40 } }, defaults, 'claude-a'), false, 'model-specific tariffs count');
  assert.equal(isDefaultPrice({ ...builtIn, fastModeMultiplier: 2 }, defaults, 'claude-a'), false);
  assert.equal(isDefaultPrice(custom, defaults, 'fixture-model'), false, 'a custom model is never a built-in row');
  assert.equal(isDefaultPrice(custom, undefined, 'claude-b'), false);
  assert.deepEqual(priceOverrides({ 'claude-a': structuredClone(builtIn), 'claude-b': { ...custom, output: 3 }, 'fixture-model': custom }, defaults),
    { 'claude-b': { ...custom, output: 3 }, 'fixture-model': custom });
});

test('a save sends only the rows that differ from the built-in prices the page was given', () => {
  const edited = { ...builtIn, input: 6 };
  const claude = { defaultModelPrices: { 'claude-a': builtIn, 'claude-b': custom }, modelPrices: { 'claude-a': edited, 'claude-b': structuredClone(custom), 'fixture-model': custom },
    _editedFastMultiplier: 2 };
  assert.deepEqual(runtimePricesToSave(claude, 'multiplier'), { modelPrices: { 'claude-a': edited, 'fixture-model': custom }, fastModeMultiplier: 2 });
  const codex = { defaultModelPrices: { 'gpt-a': custom }, modelPrices: { 'gpt-a': custom },
    defaultPriorityModelPrices: { 'gpt-a': builtIn, 'gpt-b': custom }, priorityModelPrices: { 'gpt-a': builtIn, 'gpt-b': { ...custom, input: 9 } } };
  assert.deepEqual(runtimePricesToSave(codex, 'service_tier'), { modelPrices: {}, priorityModelPrices: { 'gpt-b': { ...custom, input: 9 } } });
  assert.deepEqual(runtimePricesToSave({ modelPrices: { 'claude-a': builtIn } }, null), { modelPrices: { 'claude-a': builtIn } }, 'without built-in prices every row is sent');
});

test('a changed built-in row can be restored to its built-in price', () => {
  const document = priceDocument(), tbody = document.createElement('tbody');
  let changes = 0;
  const options = { document, t: key => key, defaultPrice: builtIn, saved: { ...builtIn, input: 7 }, onChange: () => changes++ };
  const first = appendPriceRow(tbody, 'claude-a', { ...builtIn, input: 7 }, true, options);
  const restore = row => row.querySelectorAll('.settings-restore-btn')[0];
  assert.equal(restore(first).hidden, false);
  assert.equal(restore(first).title, 'wb.settings.restoreDefaultPrice');
  restore(first).dispatch('click');
  const [row] = tbody.children;
  assert.notEqual(row, first);
  assert.equal(tbody.children.length, 1);
  assert.deepEqual(row.querySelectorAll('input').slice(1).map(input => input.value), ['5', '25', '0.5', '10']);
  assert.deepEqual(collectPriceRows([row]), { 'claude-a': builtIn }, 'the restored row keeps the built-in long-context tariff');
  assert.equal(restore(row).hidden, true);
  assert.equal(row.querySelectorAll('input')[1].focused, true);
  assert.equal(changes, 1);
  assert.equal(row.querySelectorAll('input')[1].classList.contains('wb-dirty-in'), true, 'the restored price is an unsaved change');
  typeInto(row.querySelectorAll('input')[2], '26');
  assert.equal(restore(row).hidden, false);
  typeInto(row.querySelectorAll('input')[2], '25');
  assert.equal(restore(row).hidden, true);
  typeInto(row.querySelectorAll('input')[2], '');
  assert.equal(restore(row).hidden, false, 'a blank price is not the built-in price');
});

test('only built-in rows with a built-in price offer restore', () => {
  const document = priceDocument(), tbody = document.createElement('tbody');
  const untouched = appendPriceRow(tbody, 'claude-a', structuredClone(builtIn), true, { document, defaultPrice: builtIn });
  assert.equal(untouched.querySelectorAll('.settings-restore-btn')[0].hidden, true);
  const customRow = appendPriceRow(tbody, 'fixture-model', custom, false, { document, defaultPrice: builtIn });
  assert.equal(customRow.querySelectorAll('.settings-restore-btn').length, 0);
  assert.equal(customRow.querySelectorAll('.settings-remove-btn').length, 1);
  const unknown = appendPriceRow(tbody, 'claude-b', custom, true, { document });
  assert.equal(unknown.querySelectorAll('.settings-restore-btn').length, 0);
});
