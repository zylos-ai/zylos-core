import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { openDashboardTab } from './helpers/browser-navigation.js';
import { chatEnabled, createChatSandbox } from './helpers/chat-integration-harness.js';
import { startPage } from './helpers/workbench-browser.js';

const options = { skip: !chatEnabled(), timeout: 25_000 };

async function openPage(t, width, failGroupRead = () => false, holdGroupRead = () => null) {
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
    const held = url.pathname === '/api/groups' && holdGroupRead(url.searchParams);
    if (held) return held.then(() => route.fulfill({ status: 503, json: { error: 'read_failed' } }));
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
      const actions = await measure(page, ['.conversation-list-head .conversation-reload', '.conversation-list-head .conversation-create']);
      assertRow(actions, 32);
      assert.equal(actions[0].width, 32, actions[0].selector);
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

test('Overview stays Live when refreshing shown search results fails', options, async t => {
  const failing = { search: false };
  const page = await openPage(t, 1292, params => params.has('q') && failing.search);
  await page.locator('#wb-board .wb-row').first().waitFor();
  const searched = page.waitForResponse(response => new URL(response.url()).searchParams.has('q') && response.status() === 200);
  await page.locator('#wb-search').fill('origin');
  await searched;
  // The next Overview poll reads the groups and then refreshes the shown search; only the search refresh fails.
  failing.search = true;
  await page.waitForResponse(response => new URL(response.url()).searchParams.has('q') && response.status() === 503, { timeout: 12_000 });
  await page.locator('#wb-attention').getByText('Unable to read data', { exact: true }).waitFor();
  assert.match(await page.locator('#wb-instance [role="status"]').textContent(), /^Live · updated \d{2}:\d{2}:\d{2}$/);
});

test('Overview ignores a failed refresh of a search that is no longer shown', options, async t => {
  let hold = null, release;
  const page = await openPage(t, 1292, () => false, params => params.get('q') === 'origin' && hold);
  await page.locator('#wb-board .wb-row').first().waitFor();
  const searched = page.waitForResponse(response => new URL(response.url()).searchParams.get('q') === 'origin' && response.status() === 200);
  await page.locator('#wb-search').fill('origin');
  await searched;
  // Hold the next refresh of the shown search, clear the search, then let the held refresh fail.
  hold = new Promise(resolve => { release = resolve; });
  await page.waitForRequest(request => new URL(request.url()).searchParams.get('q') === 'origin', { timeout: 12_000 });
  await page.locator('#wb-search').fill('');
  await page.evaluate(() => {
    window.__staleNotice = false;
    const seen = () => [...document.querySelectorAll('#wb-attention .wb-attention-text b')]
      .some(node => node.textContent === 'Unable to read data');
    window.__staleNotice = seen();
    new MutationObserver(() => { window.__staleNotice ||= seen(); }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  const failed = page.waitForResponse(response => new URL(response.url()).searchParams.get('q') === 'origin' && response.status() === 503);
  release();
  await failed;
  // The next Overview poll starts only after the held one has finished, so its response follows the stale result.
  await page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === '/api/groups' && !url.searchParams.has('q') && response.status() === 200;
  }, { timeout: 12_000 });
  assert.equal(await page.evaluate(() => window.__staleNotice), false);
  assert.match(await page.locator('#wb-instance [role="status"]').textContent(), /^Live · updated \d{2}:\d{2}:\d{2}$/);
});
