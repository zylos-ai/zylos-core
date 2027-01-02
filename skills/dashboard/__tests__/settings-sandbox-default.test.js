import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { allNodes, createDocument, deferred, tick } from './fixtures/workbench-dom.js';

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
const { mountSandboxDefaultSettings } = await import('../public/js/wb/settings-sandbox-default.js');

function setup({ write = async enabled => ({ sandbox_new_components_default: enabled }), writable = () => true,
  identity = () => '/api/instance/defaults', t = key => key } = {}) {
  const document = createDocument();
  const host = document.createElement('div');
  const control = mountSandboxDefaultSettings(host, { t, write, writable, identity });
  const nodes = () => allNodes(host);
  const toggle = () => nodes().find(n => n.tagName === 'INPUT');
  const status = () => nodes().find(n => n.getAttribute('role') === 'status');
  return { control, toggle, status, host };
}

test('sandbox default toggle stays disabled on missing/failed load and drops late responses after invalidate or target switch', async () => {
  let target = 'machine-a';
  let locale = 'en';
  const pending = deferred();
  const { control, toggle, status } = setup({
    identity: () => target,
    t: key => `${locale}:${key}`,
    write: () => pending.promise,
  });

  // Unloaded or failed/legacy instance load keeps the toggle disabled so it cannot overwrite true with false.
  assert.equal(toggle().disabled, true);
  assert.equal(toggle().getAttribute('role'), 'switch');
  control.load(null);
  assert.equal(toggle().disabled, true);
  control.load({});
  assert.equal(toggle().disabled, true);

  // Valid boolean load enables the toggle.
  control.load({ sandbox_new_components_default: false });
  assert.equal(toggle().disabled, false);
  assert.equal(toggle().checked, false);

  // Start a save, then switch machine / invalidate before it resolves.
  toggle().checked = true;
  toggle().dispatch('change');
  assert.equal(toggle().disabled, true);
  target = 'machine-b';
  control.load({ sandbox_new_components_default: false });
  pending.resolve({ sandbox_new_components_default: true });
  await tick();
  assert.equal(toggle().checked, false, 'late response from machine-a must not overwrite machine-b');
  assert.equal(status().textContent, '');
});

test('sandbox default toggle persists, re-translates status on language switch, and clears status on reload', async () => {
  let locale = 'en';
  const { control, toggle, status } = setup({
    t: key => `${locale}:${key}`,
    write: async enabled => ({ sandbox_new_components_default: enabled }),
  });
  control.load({ sandbox_new_components_default: false });
  toggle().checked = true;
  toggle().dispatch('change');
  await tick();
  assert.equal(toggle().checked, true);
  assert.equal(status().textContent, 'en:wb.settings.sandboxDefault.saved');

  locale = 'zh';
  control.refreshLocks();
  assert.equal(status().textContent, 'zh:wb.settings.sandboxDefault.saved');

  control.load({ sandbox_new_components_default: true });
  assert.equal(status().textContent, '', 'reloading clears prior save status');
});
