import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { createDocument, visibleNodes } from './helpers/conversation-dom.js';

// Resolve the browser asset to the shared runtime descriptor source.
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
const { createLiveArea } = await import('../public/js/wb/conversation-activity.js');

const tool = (name, status = 'done') => ({
  kind: 'tool', label: { key: 'described', arg: name }, status, start: 1000,
});

function setup() {
  const area = createLiveArea({ document: createDocument(), locale: 'en' });
  const root = area.node;
  const view = {
    under: 'in', head: 'working', since: null, waiting: null,
    steps: [tool('Read config'), tool('Check CI', 'running')], subtasks: [],
  };
  const update = (changes = {}) => area.update({ ...view, ...changes }, { now: 3000 });
  const toggle = () => root.querySelector('button[data-action="toggleActivitySteps"]');
  const labels = () => visibleNodes(root).filter(node => node.classList.contains('conversation-activity-label'))
    .map(node => node.textContent);

  update();
  return { area, root, update, toggle, labels };
}

test('work disclosure shows one line initially and expands and collapses its steps on click', () => {
  const { root, toggle, labels } = setup();
  const head = toggle();
  assert(head);
  assert.equal(head.type, 'button');
  assert.equal(head.getAttribute('aria-expanded'), 'false');
  assert.equal(root.hasAttribute('data-steps-open'), false);
  assert.deepEqual(root.children.filter(node => !node.hidden), [head]);
  assert.deepEqual(labels(), []);

  head.dispatch('click');
  assert.equal(head.getAttribute('aria-expanded'), 'true');
  assert.equal(root.hasAttribute('data-steps-open'), true);
  assert.deepEqual(labels(), ['Read config', 'Check CI']);

  head.dispatch('click');
  assert.equal(head.getAttribute('aria-expanded'), 'false');
  assert.equal(root.hasAttribute('data-steps-open'), false);
  assert.deepEqual(root.children.filter(node => !node.hidden), [head]);
  assert.deepEqual(labels(), []);
});

test('work summary prefers a running tool, falls back to the last named step, and hides between steps', () => {
  const { root, update } = setup();
  const label = () => root.querySelector('.conversation-activity-head-step');
  const commentary = { kind: 'commentary', text: 'Progress note' };

  update({ steps: [tool('Check CI', 'running'), tool('Read config'), commentary] });
  assert.equal(label()?.textContent, '· Check CI');
  assert.equal(label().hidden, false);

  const finished = [tool('Check CI'), tool('Read config'), commentary];
  update({ steps: finished });
  assert.equal(label().textContent, '· Read config');
  assert.equal(label().hidden, false);

  update({ steps: finished, waiting: 'thinking' });
  assert.equal(label().textContent, '');
  assert.equal(label().hidden, true);
});

test('refold and a view without a work header both restore a collapsed disclosure', () => {
  const { area, root, update, toggle, labels } = setup();
  assert(toggle());
  toggle().dispatch('click');
  assert.equal(toggle().getAttribute('aria-expanded'), 'true');

  area.refold();
  // The page refolds on close and renders a fresh view on return.
  update();
  assert.equal(toggle().getAttribute('aria-expanded'), 'false');
  assert.equal(root.hasAttribute('data-steps-open'), false);
  assert.deepEqual(labels(), []);

  toggle().dispatch('click');
  assert.equal(toggle().getAttribute('aria-expanded'), 'true');
  update({ head: null, steps: [], subtasks: [{ id: '1', label: 'Collect logs', start: 1000 }] });
  assert.equal(toggle(), null);
  assert.equal(root.hasAttribute('data-steps-open'), false);

  update();
  assert.equal(toggle().getAttribute('aria-expanded'), 'false');
  assert.deepEqual(labels(), []);
});
