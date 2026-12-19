import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { Node } from './fixtures/workbench-dom.js';

// The browser loads runtime descriptors from a generated asset; tests resolve it to the CLI source, as other Workbench tests do.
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
const { createPairingCard } = await import('../public/js/wb/device-pairing-card.js');

// The card queries with selector lists and descendant selectors (`button, input`, `.device-pair-perms input:checked`),
// which the shared fixture does not parse; this subclass adds just those forms for this card.
const matches = (node, compound) => {
  const [, tag, classes = '', checked] = /^([a-z]*)((?:\.[\w-]+)*)(:checked)?$/.exec(compound) ?? [];
  if (tag === undefined) throw Error('Unsupported selector: ' + compound);
  return (!tag || node.tagName === tag.toUpperCase())
    && classes.split('.').filter(Boolean).every(name => node.classList.contains(name))
    && (!checked || node.checked === true);
};
const descendants = node => node.children.flatMap(child => [child, ...descendants(child)]);
class CardNode extends Node {
  querySelectorAll(selector) {
    return descendants(this).filter(node => selector.split(',').some(part => {
      const [last, ...ancestors] = part.trim().split(/\s+/).reverse();
      if (!matches(node, last)) return false;
      let parent = node.parentNode;
      for (const compound of ancestors) {
        while (parent && parent !== this && !matches(parent, compound)) parent = parent.parentNode;
        if (!parent || parent === this) return false;
        parent = parent.parentNode;
      }
      return true;
    }));
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
}
const createDocument = () => {
  const document = { createElement: tag => new CardNode(tag, document), createTextNode: value => ({ nodeType: 3, textContent: String(value) }) };
  return document;
};

const PENDING = {
  status: 'pending', userCode: 'BCDFGHJK', deviceName: 'G2', clientName: 'Glasses app',
  permissions: ['conversations.read', 'conversations.send'], expiresAt: '2026-12-20T00:10:00.000Z', remoteChatAllowed: true,
};

// Opens the card on a pending request, then clicks approve or deny with the server's answer to that decision.
async function decideWith(action, answer) {
  const document = createDocument();
  const root = document.createElement('div');
  const posts = [];
  const card = createPairingCard(root, {
    request: async (method, path, body) => {
      if (method === 'GET') return { ok: true, data: PENDING };
      posts.push({ path, body });
      return answer;
    },
  });
  await card.open('BCDFGHJK');
  const button = root.querySelector(action === 'approve' ? '.device-pair-approve' : '.device-pair-deny');
  button.dispatch('click');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(posts.length, 1);
  assert.equal(posts[0].path, `/api/device-pairing/requests/BCDFGHJK/${action}`);
  const status = root.querySelector('.wb-note.wb-status-success') ?? root.querySelector('.wb-note.wb-status-error');
  return status.textContent;
}

test('the card reports a decision as saved only when the server confirms it', async () => {
  for (const [action, saved] of [['approve', 'wb.settings.pair.approved'], ['deny', 'wb.settings.pair.denied']]) {
    assert.equal(await decideWith(action, { ok: true, data: { ok: true } }), saved);
    // A login page or other HTML answered with 200: the page's fetch wrapper turns the unreadable body into null.
    assert.equal(await decideWith(action, { ok: true, data: null }), 'wb.settings.pair.error.unknown');
    // Some other service's JSON answered with 200.
    assert.equal(await decideWith(action, { ok: true, data: { status: 'ok' } }), 'wb.settings.pair.error.unknown');
    assert.equal(await decideWith(action, { ok: false, data: { error: { code: 'pairing_not_pending' } } }),
      'wb.settings.pair.error.notPending');
  }
});
