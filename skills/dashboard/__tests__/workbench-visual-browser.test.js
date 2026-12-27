// Boundary: real Chromium rendering the Dashboard's public/ files from the fixture server: measured control
// geometry against visual-design.md section 8.2 (Overview, Conversations list, the shared controls on Usage and
// Scheduled tasks) and the Overview live line on failed reads.
// Run when: the top bar, Overview, Conversations or shared control CSS change, or section 8.2 changes.
// Skip when: nothing under skills/dashboard/public or section 8.2 changed.
// Running it: the default Node runner collects this file, but every case is skipped unless ZYLOS_CHAT_INTEGRATION=1;
// it then needs ZYLOS_CHAT_BROWSER_MODULE (the Playwright module) and ZYLOS_CHAT_BROWSER_BIN (the Chromium binary).
// Isolation: run only on the dedicated test runner under a test OS user with TZ=Asia/Singapore for the test process
// (the browser page itself runs with timezoneId UTC), never against a live instance. createChatSandbox gives each
// case its own HOME, ZYLOS_DIR, PM2_HOME, short TMPDIR, tmux socket and test databases; the browser reaches only the
// fixture server.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { openDashboardTab } from './helpers/browser-navigation.js';
import { chatEnabled, createChatSandbox } from './helpers/chat-integration-harness.js';
import { startPage } from './helpers/workbench-browser.js';

const options = { skip: !chatEnabled(), timeout: 25_000 };

async function openPage(t, width, failGroupRead = () => false) {
  const sandbox = createChatSandbox(t);
  const { base } = await startPage(sandbox);
  const { chromium } = await import(pathToFileURL(process.env.ZYLOS_CHAT_BROWSER_MODULE));
  const browser = await chromium.launch({
    executablePath: process.env.ZYLOS_CHAT_BROWSER_BIN,
    env: sandbox.env,
    args: ['--no-sandbox', '--disable-background-networking', '--disable-component-update', '--no-first-run'],
  });
  sandbox.addCleanup(() => browser.close());
  const phone = width === 390;
  const page = await browser.newPage({
    viewport: { width, height: 844 }, locale: 'en-US', timezoneId: 'UTC', isMobile: phone, hasTouch: phone,
  });
  page.setDefaultTimeout(5_000);
  await page.addInitScript(() => {
    if (window !== window.top) return;
    localStorage.setItem('zylos-dashboard-locale', 'en');
    localStorage.setItem('zylos-dashboard-detail-level', 'plain');
  });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    if (url.pathname === '/api/groups' && failGroupRead(url.searchParams)) {
      return route.fulfill({ status: 503, json: { error: 'read_failed' } });
    }
    return route.continue();
  });
  await page.goto(base + '/');
  return page;
}

async function measure(page, selectors) {
  for (const selector of selectors) await page.locator(selector).waitFor({ state: 'visible' });
  // Sample all frames in one layout pass, including controls that wrap at phone widths.
  return page.evaluate(selectors => selectors.map(selector => {
    const node = document.querySelector(selector);
    const { x, y, width, height } = node.getBoundingClientRect();
    const radius = parseFloat(getComputedStyle(node).borderTopLeftRadius);
    return { selector, x, y, width, height, radius };
  }), selectors);
}

const center = frame => frame.y + frame.height / 2;
const overlapsY = (a, b) => a.y < b.y + b.height && b.y < a.y + a.height;

function assertRow(frames, height, { wraps = false } = {}) {
  for (const [index, frame] of frames.entries()) {
    assert.equal(frame.height, height, frame.selector + ' outer height');
    for (const peer of frames.slice(index + 1)) {
      if (wraps && !overlapsY(frame, peer)) continue;
      assert.ok(Math.abs(center(frame) - center(peer)) <= 1,
        frame.selector + ' and ' + peer.selector + ' centerlines: ' + center(frame) + ', ' + center(peer));
      assert.ok(frame.x + frame.width <= peer.x || peer.x + peer.width <= frame.x,
        frame.selector + ' and ' + peer.selector + ' share horizontal space');
    }
  }
}

function assertInside(inner, outer) {
  assert.ok(inner.x >= outer.x && inner.y >= outer.y
    && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height,
    inner.selector + ' must fit inside ' + outer.selector + ': ' + JSON.stringify({ inner, outer }));
}

function assertHitArea(frame) {
  assert.ok(frame.height >= 44 && frame.width >= 44, frame.selector + ' target must be at least 44 × 44');
}

function assertPill(frame) {
  assert.ok(frame.radius >= frame.height / 2, frame.selector + ' outer track must be pill-shaped');
}

for (const width of [1292, 390]) {
  test('Overview control geometry at ' + width + 'px', options, async t => {
    const page = await openPage(t, width);
    await page.locator('#wb-board .wb-row').first().waitFor();

    const phone = width === 390;
    const searchFrame = '#wb-filters .wb-search';
    const filters = await measure(page, [searchFrame, '#wb-sides', '#wb-auto-name']);
    const [search] = await measure(page, ['#wb-search']);
    assertRow(filters, phone ? 44 : 36, { wraps: phone });
    assertInside(search, filters[0]);

    if (phone) {
      const [range, host, hostFace] = await measure(page, ['#wb-range', '.wb-mobile-topbar #wb-mobile-host-open', '#wb-mobile-host-open > span']);
      for (const frame of [...filters, range, host]) assertHitArea(frame);
      assert.equal(range.height, 44, range.selector);
      assert.equal(hostFace.height, 36, hostFace.selector);
      assert.ok(!overlapsY(host, range), 'Mobile Host status belongs to the page header above the range');
    } else {
      assertRow(await measure(page, ['.wb-ov-actions #wb-range', '.wb-ov-actions #wb-host-open']), 36);
      const icons = await measure(page, ['#wb-settings-btn', '#fleet-manage-btn', '#wb-theme-toggle']);
      assertRow(icons, 36);
      for (const icon of icons) assert.equal(icon.width, 36, icon.selector);
    }
  });
}

test('Usage date controls and range track align on desktop', options, async t => {
  const page = await openPage(t, 1292);
  // The top tabs are static markup; wait until the app has mounted so the click is handled.
  await page.locator('#wb-board .wb-row').first().waitFor();
  await openDashboardTab(page, 'trends');
  const frames = await measure(page, [
    '#wb-usage-range', '.wb-date:has(#wb-usage-since)', '.wb-date:has(#wb-usage-until)', '#wb-usage-apply',
  ]);
  // Usage and Scheduled tasks are not migrated yet (visual-design.md, staged migration): they keep their row height,
  // so the row is compared with itself; the shared controls this change restyled must still be equal pills.
  assertRow(frames, frames[0].height);
  for (const frame of frames) assertPill(frame);
});

test('Scheduled tasks filter controls and status track align on desktop', options, async t => {
  const page = await openPage(t, 1292);
  // The top tabs are static markup; wait until the app has mounted so the click is handled.
  await page.locator('#wb-board .wb-row').first().waitFor();
  await openDashboardTab(page, 'schedule');
  const frames = await measure(page, [
    '.wb-sched-filters .wb-seg', '.wb-sched-picker input', '.wb-sched-filters .wb-search', '.wb-sched-new-desktop',
  ]);
  const [search] = await measure(page, ['.wb-sched-filters .wb-search input']);
  // Usage and Scheduled tasks are not migrated yet (visual-design.md, staged migration): they keep their row height,
  // so the row is compared with itself; the shared controls this change restyled must still be equal pills.
  assertRow(frames, frames[0].height);
  for (const frame of frames) assertPill(frame);
  assertInside(search, frames[2]);
});

for (const width of [1292, 390]) {
  test('Conversations list switch and actions at ' + width + 'px', options, async t => {
    const page = await openPage(t, width);
    // The top tabs are static markup; wait until the app has mounted so the click is handled.
    await page.locator('#wb-board .wb-row').first().waitFor();
    await openDashboardTab(page, 'chat');
    const [track] = await measure(page, ['.conversation-list-toolbar .conversation-tabs']);
    assertPill(track);
    if (width === 390) {
      assert.equal(track.height, 36, track.selector);
      const actions = await measure(page, ['#wb-mobile-list-search', '#wb-mobile-list-create']);
      assertRow(actions, 44);
      for (const action of actions) assertHitArea(action);
      assert.ok(!overlapsY(track, actions[0]), 'Phone list actions are in the page header');
    } else {
      assert.equal(track.height, 36, track.selector);
      // Refresh is a small 32 px square icon button like the conversation header's; New is a 36 px button. (Hide list
      // shows only while a conversation is open, which this page does not do.)
      const actions = await measure(page, ['.conversation-list-head .conversation-reload', '.conversation-list-head .conversation-create']);
      assert.equal(actions[0].height, 32, actions[0].selector + ' outer height');
      assert.equal(actions[0].width, 32, actions[0].selector);
      assert.equal(actions[1].height, 36, actions[1].selector + ' outer height');
      assert.ok(Math.abs(center(actions[0]) - center(actions[1])) <= 1, 'Refresh and New centerlines');
      assert.ok(actions[0].x + actions[0].width <= actions[1].x, 'Refresh and New share horizontal space');
      assert.ok(!overlapsY(track, actions[0]), 'Desktop list actions have their own heading row');
    }
  });
}

test('Overview announces Not updating on its first failed read', options, async t => {
  const page = await openPage(t, 1292, params => !params.has('q'));
  await page.locator('#wb-board').getByText('Unable to read data', { exact: true }).waitFor();
  const status = page.locator('#wb-instance [role="status"]');
  await status.waitFor();
  assert.equal(await status.textContent(), 'Not updating');
});

test('Overview stays Live when the group search alone fails', options, async t => {
  const page = await openPage(t, 1292, params => params.has('q'));
  await page.locator('#wb-board .wb-row').first().waitFor();
  const status = page.locator('#wb-instance [role="status"]');
  await status.waitFor();
  assert.match(await status.textContent(), /^Live · updated \d{2}:\d{2}:\d{2}$/);

  await page.locator('#wb-search').fill('failed search');
  const notice = page.locator('#wb-attention').getByText('Unable to read data', { exact: true });
  await notice.waitFor();
  // Read the notice and the status together so the next successful poll cannot hide a stale label.
  const state = await page.evaluate(() => ({
    status: document.querySelector('#wb-instance [role="status"]')?.textContent,
    searchFailed: [...document.querySelectorAll('#wb-attention .wb-attention-text b')]
      .some(node => node.textContent === 'Unable to read data'),
  }));
  assert.equal(state.searchFailed, true);
  assert.match(state.status, /^Live · updated \d{2}:\d{2}:\d{2}$/);
});
