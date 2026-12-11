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

test('Settings distinguishes migrated keys with no permissions from custom keys', () => {
  const document = createDocument();
  const root = document.createElement('div');
  const created_at = '2026-12-12T00:00:00Z';
  for (const [language, expected] of [['en', 'No permissions'], ['zh', '没有权限']]) {
    const messages = JSON.parse(readFileSync(new URL(`../public/i18n/wb.${language}.json`, import.meta.url)));
    renderKeyTable(root, [
      { name: 'migrated', scope: 'none', created_at },
      { name: 'custom', scope: 'groups.counts', created_at },
    ], { t: key => messages[key] ?? key });
    assert.deepEqual(root.querySelectorAll('.wb-scope-b').map(badge => badge.textContent),
      [expected, messages['wb.settings.keys.scopeCustom']]);
  }
});
