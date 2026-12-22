import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { createDocument, allNodes } from './fixtures/workbench-dom.js';

// detail.js imports the descriptors the Dashboard serves at runtime; tests read them from source.
const browserDescriptors = new URL('../public/runtime-descriptors.js', import.meta.url).pathname;
const sourceDescriptors = new URL('../../../cli/lib/runtime/descriptors.js', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL && new URL(specifier, context.parentURL).pathname === browserDescriptors) return next(sourceDescriptors, context);
    return next(specifier, context);
  },
});
const { confirmDialog } = await import('../public/js/wb/detail.js');
const { wireSettingsConfirmations } = await import('../public/js/wb/settings-wiring.js');

function page() {
  const document = createDocument();
  document.body = document.createElement('body');
  document.addEventListener = () => {}; document.removeEventListener = () => {};
  return document;
}
const open = (document, options) => {
  const answer = confirmDialog(document, { title: 'Delete', body: 'Sure?', ok: 'Delete', cancel: 'Cancel', ...options });
  const nodes = allNodes(document.body);
  const buttons = nodes.filter(node => node.tagName === 'BUTTON');
  return { answer, box: nodes.find(node => node.tagName === 'INPUT'),
    cancel: buttons.find(node => node.textContent === 'Cancel'), ok: buttons.find(node => node.textContent === 'Delete') };
};

test('without a checkbox the dialog has no option and resolves true on the action', async () => {
  const view = open(page());
  assert.equal(view.box, undefined);
  view.ok.dispatch('click');
  assert.equal(await view.answer, true);
});

test('a checkbox starts unticked and resolves its state on the action, false on cancel', async () => {
  const unticked = open(page(), { checkbox: { label: 'Interrupt first' } });
  assert.equal(unticked.box.checked, false);
  unticked.ok.dispatch('click');
  assert.deepEqual(await unticked.answer, { checked: false });
  const ticked = open(page(), { checkbox: { label: 'Interrupt first' } });
  ticked.box.checked = true; ticked.ok.dispatch('click');
  assert.deepEqual(await ticked.answer, { checked: true });
  const cancelled = open(page(), { checkbox: { label: 'Interrupt first' } });
  cancelled.box.checked = true; cancelled.cancel.dispatch('click');
  assert.equal(await cancelled.answer, false);
});

test('without a page body the browser prompt decides, and a checkbox answers unticked only when confirmed', async t => {
  let answer = false;
  const had = Object.hasOwn(globalThis, 'confirm'), saved = globalThis.confirm;
  globalThis.confirm = () => answer;
  t.after(() => { if (had) globalThis.confirm = saved; else delete globalThis.confirm; });
  const bare = createDocument();
  assert.equal(await confirmDialog(bare, { body: 'Sure?', checkbox: { label: 'Interrupt first' } }), false);
  assert.equal(await confirmDialog(bare, { body: 'Sure?' }), false);
  answer = true;
  assert.deepEqual(await confirmDialog(bare, { body: 'Sure?', checkbox: { label: 'Interrupt first' } }), { checked: false });
  assert.equal(await confirmDialog(bare, { body: 'Sure?' }), true);
});

test('the Dashboard confirmation passes the checkbox through to the dialog', async () => {
  const document = page();
  const answer = wireSettingsConfirmations({ document, t: key => key }).confirm('Sure?', { ok: 'Delete', checkbox: { label: 'Interrupt first' } });
  const nodes = allNodes(document.body);
  const box = nodes.find(node => node.tagName === 'INPUT');
  assert.equal(box?.checked, false);
  box.checked = true;
  nodes.find(node => node.tagName === 'BUTTON' && node.textContent === 'Delete').dispatch('click');
  assert.deepEqual(await answer, { checked: true });
});
