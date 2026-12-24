import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createDocument, tick } from './fixtures/workbench-dom.js';

// The page's runtime descriptors are generated at install time; the source module stands in for them.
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
const { createComponentsPage } = await import('../public/js/wb/components-page.js');

const NOW = Date.parse('2026-12-24T12:02:30.000Z');
const LABELS = {
  'chat.activity.lessThanSecond': '<1s',
  'chat.activity.seconds': '{s}s',
  'chat.activity.minutes': '{m}m {s}s',
  'chat.activity.hours': '{h}h {m}m',
};
const t = key => LABELS[key] ?? key;

// The fixture DOM plus the few document and element methods the whole page calls.
function pageDocument() {
  const document = createDocument();
  const makeElement = document.createElement;
  const matches = (node, selector) => selector.split(',').some(part => node.classList?.contains(part.trim().replace(/^\./, '')));
  const querySelector = function (selector) {
    for (const child of this.children) {
      if (matches(child, selector)) return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  };
  const lastChild = { get() { return this.childNodes.at(-1) ?? null; } };
  document.createElement = tag => Object.defineProperty(Object.assign(makeElement(tag), { querySelector }), 'lastChild', lastChild);
  document.createDocumentFragment = () => document.createElement('#fragment');
  document.addEventListener = () => {};
  document.removeEventListener = () => {};
  return document;
}

const json = body => ({ ok: true, status: 200, json: async () => body });

// Opens the page, clicks the component's row and returns the text shown for 「Running for」.
async function runningFor(service) {
  const document = pageDocument();
  const root = document.createElement('div');
  const item = { name: 'telegram', summary: '', version: '1.0.0', latestVersion: null, updateAvailable: false,
    source: { kind: 'github', repo: 'zylos-ai/zylos-telegram' }, service: { name: service.name, status: service.status }, localChanges: 0 };
  const detail = { name: 'telegram', version: '1.0.0', description: '', source: item.source, installedAt: null, upgradedAt: null,
    dependencies: [], dependents: [], skillDir: '/skills/telegram', dataDir: '/data/telegram', service, changes: null, update: null };
  const answers = {
    '/api/components': { items: [item], nextCursor: null, unowned: { services: [], directories: [] }, updates: null },
    '/api/skills': { items: [], nextCursor: null, counts: {} },
    '/api/components/telegram': detail,
  };
  const page = createComponentsPage({ root, t, document, now: () => NOW, request: async path => json(answers[path]) });
  page.open();
  await tick();
  const [row] = root.querySelectorAll('.cs-row');
  assert.ok(row, 'component row is listed');
  row.dispatch('click');
  await tick();
  const rows = root.querySelectorAll('.cs-kv').flatMap(list => list.children);
  const label = rows.findIndex(node => node.tagName === 'DT' && node.textContent === 'wb.cs.detail.uptime');
  assert.ok(label >= 0, 'Running for row is shown');
  page.destroy();
  return rows[label + 1].textContent;
}

test('an online service shows how long it has run from its ISO uptimeSince', async () => {
  assert.equal(await runningFor({ name: 'zylos-telegram', status: 'online', uptimeSince: '2026-12-24T11:00:00.000Z' }), '1h 2m');
});

test('an online service without a readable start time shows None', async () => {
  for (const uptimeSince of [null, 'not a time', 0]) {
    assert.equal(await runningFor({ name: 'zylos-telegram', status: 'online', uptimeSince }), 'wb.cs.none', String(uptimeSince));
  }
});

test('a stopped service shows the stopped label and a component without a service shows None', async () => {
  assert.equal(await runningFor({ name: 'zylos-telegram', status: 'stopped', uptimeSince: null }), 'wb.cs.service.stopped');
  assert.equal(await runningFor({ name: null, status: 'none', uptimeSince: null }), 'wb.cs.none');
});
