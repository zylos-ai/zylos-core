import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createDocument } from './fixtures/workbench-dom.js';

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
const { renderKeyTable } = await import('../public/js/wb/settings-access.js');
const { createScopePicker } = await import('../public/js/wb/api-key-scope-picker.js');

test('Settings displays the effective permissions of legacy keys', () => {
  const document = createDocument();
  const root = document.createElement('div');
  const created_at = '2026-12-12T00:00:00Z';
  for (const [language, expected] of [['en', 'No permissions'], ['zh', '没有权限']]) {
    const messages = JSON.parse(readFileSync(new URL(`../public/i18n/wb.${language}.json`, import.meta.url)));
    renderKeyTable(root, [
      { name: 'writer', scope: 'conversations.write', created_at },
      { name: 'mixed', scope: 'conversations.write,groups.read', created_at },
    ], { t: key => messages[key] ?? key });
    assert.deepEqual(root.querySelectorAll('.wb-scope-b').map(badge => badge.textContent),
      [expected, messages['wb.settings.keys.scopeCustom']]);
    assert.deepEqual(root.querySelectorAll('.api-key-perm-summary').map(summary => summary.textContent),
      [messages['wb.settings.keys.perm.groups.read']]);
  }
});

test('the editor checks only recognized permissions from a legacy scope', () => {
  const document = createDocument();
  const mixed = createScopePicker(document, { scope: 'conversations.write,groups.read' });
  const checkboxes = mixed.panel.querySelectorAll('.api-key-perm').map(label => label.children[0]);
  assert.equal(checkboxes.some(box => box.value === 'conversations.write'), false);
  assert.deepEqual(checkboxes.filter(box => box.checked).map(box => box.value), ['groups.read']);
  assert.equal(mixed.value(), 'groups.read');
  assert.equal(createScopePicker(document, { scope: 'conversations.write' }).value(), null);
});
