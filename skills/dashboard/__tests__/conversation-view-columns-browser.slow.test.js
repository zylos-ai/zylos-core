// covers: skills/dashboard/public/css/conversation.css skills/dashboard/public/js/wb/chat-view.js skills/dashboard/public/js/wb/chat-blocks.js skills/dashboard/public/js/wb/conversation-content.js skills/dashboard/__tests__/helpers/chat-integration-harness.js skills/dashboard/__tests__/helpers/chat-integration-api.js
// Boundary: the narrow-message layout rule for `columns` rows in conversation.css against the
// DOM the message renderer builds (row class, sidebar layout, data-block-type on each child).
// Run when: those columns rules, the columns/section rendering in chat-view.js, the
// data-block-type marking in chat-blocks.js, or the composed-content wrapper in
// conversation-content.js change. Skipped unless ZYLOS_CHAT_INTEGRATION=1.
// Isolation: run only on the dedicated test runner under a test OS user with TZ=Asia/Singapore,
// never against a live instance. createChatSandbox gives the case its own HOME, ZYLOS_DIR,
// PM2_HOME, short TMPDIR, tmux socket and test databases; the browser reaches only the fixture server.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createChatApiFixture } from './helpers/chat-integration-api.js';
import { chatEnabled, createChatSandbox } from './helpers/chat-integration-harness.js';

const metric = (id, label, value) => ({
  id, type: 'metric', schemaVersion: 1, fallbackText: `${label} ${value}`,
  data: { label, value, previous: { value: Math.round(value / 2) }, delta: { value: 100, unit: '%', direction: 'up', period: 'Last week' } },
});
const block = id => ({ id: 'n-' + id, type: 'block', blockId: id });
const ids = ['a1', 'a2', 'a3', 'a4', 'b1', 'b2', 'b3', 'c1', 'c2', 'd1', 'e1', 'e2'];

// One message, one `columns` row per case, in this order.
const ROWS = ['four metrics', 'three metrics', 'sidebar metrics', 'metric and text', 'section-wrapped metric'];
const envelope = {
  version: 1, kind: 'message', messageId: 'columns-layout', fallbackText: 'Metric rows',
  blocks: [...ids.map((id, index) => metric(id, `Figure ${id}`, 1000 + index)),
    { id: 'd2', type: 'markdown', schemaVersion: 1, data: { text: 'A paragraph that needs the full width.' } }],
  metadata: { view: { schemaVersion: 1, root: 'page', nodes: [
    { id: 'page', type: 'stack', children: ['r4', 'r3', 'rs', 'rmix', 'rsec'] },
    { id: 'r4', type: 'columns', layout: 'balanced', children: ['n-a1', 'n-a2', 'n-a3', 'n-a4'] },
    { id: 'r3', type: 'columns', layout: 'balanced', children: ['n-b1', 'n-b2', 'n-b3'] },
    { id: 'rs', type: 'columns', layout: 'sidebar', children: ['n-c1', 'n-c2'] },
    { id: 'rmix', type: 'columns', layout: 'balanced', children: ['n-d1', 'n-d2'] },
    { id: 'rsec', type: 'columns', layout: 'balanced', children: ['s-e1', 'n-e2'] },
    { id: 's-e1', type: 'section', body: ['n-e1'] },
    ...ids.map(block), block('d2'),
  ] } },
};

// Column count is the number of distinct left edges among a row's direct children.
function measure(article) {
  const rows = [...article.querySelectorAll('.conversation-view-columns')].map(row => {
    const boxes = [...row.children].map(child => child.getBoundingClientRect());
    return {
      columns: new Set(boxes.map(box => Math.round(box.left))).size,
      widths: boxes.map(box => Math.round(box.width)), lefts: boxes.map(box => Math.round(box.left)), tops: boxes.map(box => Math.round(box.top)),
      types: [...row.children].map(child => child.dataset.blockType ?? child.tagName.toLowerCase()),
    };
  });
  const container = article.querySelector('.conversation-composed-content');
  return { rows, container: container ? Math.round(container.getBoundingClientRect().width) : null,
    scrolls: document.documentElement.scrollWidth > innerWidth };
}

test('a row of only metric tiles keeps two per row on a narrow message; other rows collapse', {
  skip: !chatEnabled(), timeout: 90_000,
}, async t => {
  const modulePath = process.env.ZYLOS_CHAT_BROWSER_MODULE;
  const executablePath = process.env.ZYLOS_CHAT_BROWSER_BIN;
  assert.ok(modulePath && existsSync(modulePath), 'ZYLOS_CHAT_BROWSER_MODULE names the Playwright module');
  assert.ok(executablePath && existsSync(executablePath), 'ZYLOS_CHAT_BROWSER_BIN names the browser');
  const sandbox = createChatSandbox(t);
  const fixture = await createChatApiFixture(t, sandbox, { name: 'Columns test', attachmentService: false });
  const { receipt } = await fixture.createConversation('Show the figures');
  const row = fixture.addOutbound(receipt.localId, '[C4-JSON]\n' + JSON.stringify(envelope));

  const { chromium } = await import(pathToFileURL(modulePath));
  const browser = await chromium.launch({
    executablePath, env: sandbox.env,
    args: ['--no-sandbox', '--disable-background-networking', '--disable-component-update', '--no-first-run'],
  });
  sandbox.addCleanup(() => browser.close());
  const layout = async (viewport, mobile) => {
    const context = await browser.newContext({
      viewport, isMobile: mobile, hasTouch: mobile,
      extraHTTPHeaders: { cookie: `__Secure-zylos_dashboard_session=${fixture.cookie}` },
    });
    sandbox.addCleanup(() => context.close());
    // Init scripts also run in the sandboxed observer frame, where localStorage throws.
    await context.addInitScript(() => { if (window === window.top) localStorage.setItem('zylos-dashboard-locale', 'en'); });
    await context.route('**/*', route => new URL(route.request().url()).origin === fixture.base
      ? route.continue() : route.abort());
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(fixture.base + '/chat');
    const item = page.locator(`button.conversation-list-item[data-conversation-id="${receipt.conversationId}"]`);
    await item.waitFor({ state: 'visible', timeout: 15_000 });
    await item.click();
    const article = page.locator(`article[data-message-id="${row.id}"]`);
    await article.locator('.conversation-view-columns').first().waitFor({ state: 'visible', timeout: 15_000 });
    // The stream may still be laying the message out after the first row appears; wait for real geometry.
    const laidOut = `article[data-message-id="${row.id}"] .conversation-composed-content`;
    await page.waitForFunction(selector => document.querySelector(selector)?.getBoundingClientRect().width > 0, laidOut, { timeout: 15_000 })
      .catch(async error => {
        const hidden = await page.evaluate(selector => {
          const chain = [];
          for (let node = document.querySelector(selector); node; node = node.parentElement) {
            const style = getComputedStyle(node);
            if (style.display === 'none' || style.visibility === 'hidden' || node.hidden) chain.push(`${node.tagName.toLowerCase()}#${node.id}.${node.className}`);
          }
          return chain;
        }, laidOut);
        throw new Error(`message never laid out at ${viewport.width} px; hidden ancestors: ${JSON.stringify(hidden)}`, { cause: error });
      });
    const result = await article.evaluate(measure);
    t.diagnostic(`${viewport.width} px: ${JSON.stringify(result)}`);
    assert.deepEqual(errors, [], 'no page errors');
    assert.equal(result.rows.length, ROWS.length, 'every columns row rendered');
    assert.deepEqual(result.rows.map(entry => entry.types), [
      ['metric', 'metric', 'metric', 'metric'], ['metric', 'metric', 'metric'], ['metric', 'metric'],
      ['metric', 'markdown'], ['section', 'metric'],
    ], 'each row holds the intended children');
    return result;
  };

  const narrow = await layout({ width: 390, height: 844 }, true);
  assert.ok(narrow.container <= 560, `the message is in the narrow range (${narrow.container} px)`);
  assert.equal(narrow.scrolls, false, 'no horizontal scrolling at 390 px');
  assert.deepEqual(narrow.rows.map(entry => entry.columns), [2, 2, 2, 1, 1],
    ROWS.map((name, index) => `${name}: ${narrow.rows[index].columns}`).join(', '));
  const [three, sidebar] = [narrow.rows[1], narrow.rows[2]];
  assert.ok(three.tops[2] > three.tops[0] && three.tops[1] === three.tops[0], 'two tiles, then the third on a second row');
  assert.equal(three.lefts[2], three.lefts[0], 'the third of three tiles lines up with the first');
  assert.ok(Math.abs(three.widths[2] - three.widths[0]) <= 1, 'the third of three tiles keeps half width');
  assert.ok(Math.abs(sidebar.widths[0] - sidebar.widths[1]) <= 1, 'an all-metric sidebar row has equal tiles');

  const wide = await layout({ width: 1280, height: 900 }, false);
  assert.ok(wide.container > 560, `the message is in the wide range (${wide.container} px)`);
  assert.deepEqual(wide.rows.map(entry => entry.columns), [4, 3, 2, 2, 2],
    ROWS.map((name, index) => `${name}: ${wide.rows[index].columns}`).join(', '));
  assert.ok(wide.rows[2].widths[0] > wide.rows[2].widths[1] * 1.5, 'the wide sidebar row keeps its 2:1 split');
});
