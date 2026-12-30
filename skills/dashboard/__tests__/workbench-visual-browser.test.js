// Boundary: real Chromium rendering the Dashboard's public/ files from the fixture server: measured control
// geometry against visual-design.md sections 5.4 and 8.2 (conversation layout and shared controls),
// plus the Overview live line on failed reads.
// Run when: the top bar, Overview, Conversations, the Scheduled tasks timeline, the Components page view switcher
// or shared control CSS change, or section 8.2 changes.
// Skip when: none of the above changed.
// Running it: the default Node runner collects this file, but every case is skipped unless ZYLOS_CHAT_INTEGRATION=1;
// it then needs ZYLOS_CHAT_BROWSER_MODULE (the Playwright module) and ZYLOS_CHAT_BROWSER_BIN (the Chromium binary).
// Isolation: run only on the dedicated test runner under a test OS user with TZ=Asia/Singapore for the test process
// (the browser page itself runs with timezoneId UTC), never against a live instance. createChatSandbox gives each
// case its own HOME, ZYLOS_DIR, PM2_HOME, short TMPDIR, tmux socket and test databases; the browser reaches only the
// fixture server.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { groupId } from '../src/lib/chat/conversations.js';
import { ORIGIN } from '../src/lib/chat/origin.js';
import { workbenchAnswer } from './fixtures/workbench-browser-api.js';
import { conversationAction, openDashboardTab } from './helpers/browser-navigation.js';
import { chatEnabled, createChatSandbox } from './helpers/chat-integration-harness.js';
import { startPage } from './helpers/workbench-browser.js';

const options = { skip: !chatEnabled(), timeout: 25_000 };
// The run label follows the shipped English text rather than a copy of it.
const en = JSON.parse(fs.readFileSync(new URL('../public/i18n/wb.en.json', import.meta.url), 'utf8'));
const zh = JSON.parse(fs.readFileSync(new URL('../public/i18n/wb.zh.json', import.meta.url), 'utf8'));

async function openPage(t, width, { failGroupRead = () => false, seed, fixtureRoute, locale = 'en', theme = 'light' } = {}) {
  const sandbox = createChatSandbox(t);
  const fixture = seed ? await startConversationFixture(t, sandbox) : await startPage(sandbox);
  const { base, cookie } = fixture;
  const data = seed ? await seed(fixture) : null;
  const { chromium } = await import(pathToFileURL(process.env.ZYLOS_CHAT_BROWSER_MODULE));
  const browser = await chromium.launch({
    executablePath: process.env.ZYLOS_CHAT_BROWSER_BIN,
    env: sandbox.env,
    args: ['--no-sandbox', '--disable-background-networking', '--disable-component-update', '--no-first-run'],
  });
  sandbox.addCleanup(() => browser.close());
  const phone = width <= 760;
  const page = await browser.newPage({
    viewport: { width, height: 844 }, locale: 'en-US', timezoneId: 'UTC', isMobile: phone, hasTouch: phone,
    serviceWorkers: 'block',
    extraHTTPHeaders: cookie ? { cookie: `__Secure-zylos_dashboard_session=${cookie}` } : undefined,
  });
  page.setDefaultTimeout(5_000);
  await page.addInitScript(({ locale, theme }) => {
    if (window !== window.top) return;
    localStorage.setItem('zylos-dashboard-locale', locale);
    localStorage.setItem('zylos-dashboard-theme', theme);
    localStorage.setItem('zylos-dashboard-detail-level', 'plain');
  }, { locale, theme });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    if (url.pathname === '/api/groups' && failGroupRead(url.searchParams)) {
      return route.fulfill({ status: 503, json: { error: 'read_failed' } });
    }
    if (fixtureRoute) return fixtureRoute(route, url, data);
    return route.continue();
  });
  await page.goto(base + (seed ? '/chat' : '/'));
  if (seed) return { page, data };
  return page;
}

async function startConversationFixture(t, sandbox) {
  const { createChatApiFixture } = await import('./helpers/chat-integration-api.js');
  const fixture = await createChatApiFixture(t, sandbox, {
    attachmentService: false, instanceTz: async () => ({ tz: 'Asia/Singapore' }),
  });
  fixture.history.readSessionMode = fixture.readMode;
  return fixture;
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

test('Scheduled tasks phone timeline keeps a run at the end of the day whole', options, async t => {
  const page = await openPage(t, 390);
  // The top tabs are static markup; wait until the app has mounted so the click is handled.
  await page.locator('#wb-board .wb-row').first().waitFor();
  await openDashboardTab(page, 'schedule');
  // The fixture's evening task has a run seconds before the timeline's end, so its dot sits at the right edge.
  await page.locator('.wb-sched-timeline .wb-sched-dot').first().waitFor();
  const result = await page.evaluate(() => {
    const dots = [...document.querySelectorAll('.wb-sched-timeline .wb-sched-dot')];
    const last = dots.reduce((a, b) => (b.getBoundingClientRect().x > a.getBoundingClientRect().x ? b : a));
    const box = last.getBoundingClientRect();
    const mark = getComputedStyle(last, '::before');
    const radius = (parseFloat(mark.width) + 2 * parseFloat(mark.borderLeftWidth)) / 2;
    const center = box.x + box.width / 2;
    // The nearest ancestor that clips horizontally is where the visible mark would be cut.
    let clip = last.parentElement;
    while (clip && !/clip|hidden/.test(getComputedStyle(clip).overflowX)) clip = clip.parentElement;
    const frame = clip.getBoundingClientRect();
    return {
      atEnd: last.parentElement.getBoundingClientRect().right - center <= 4,
      markInside: center - radius >= frame.x + clip.clientLeft && center + radius <= frame.x + clip.clientLeft + clip.clientWidth,
      pageOverflow: document.documentElement.scrollWidth - innerWidth,
    };
  });
  assert.deepEqual(result, { atEnd: true, markInside: true, pageOverflow: 0 });
});

test('Conversation side panels use the page control height on desktop', options, async t => {
  const { page, data } = await openPage(t, 1292, { seed: fixture => seedThread(fixture, () => ({})) });
  await selectThread(page, data.thread);
  // Images and files, then the group details: each close button is a generic icon button with no rule of its own.
  await page.locator('#wb-chat [data-action="media.title"]').click();
  const mediaClose = '.conversation-media-head .wb-d-top > .wb-icon-btn';
  const [media] = await measure(page, [mediaClose]);
  await page.locator(mediaClose).click();
  await conversationAction(page, 'group');
  const [group] = await measure(page, ['.wb-group-side-detail .wb-d-top > .wb-icon-btn']);
  assert.deepEqual([media, group].map(({ width, height }) => ({ width, height })),
    [{ width: 36, height: 36 }, { width: 36, height: 36 }]);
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
  const page = await openPage(t, 1292, { failGroupRead: params => !params.has('q') });
  await page.locator('#wb-board').getByText('Unable to read data', { exact: true }).waitFor();
  const status = page.locator('#wb-instance [role="status"]');
  await status.waitFor();
  assert.equal(await status.textContent(), 'Not updating');
});

test('Overview stays Live when the group search alone fails', options, async t => {
  const page = await openPage(t, 1292, { failGroupRead: params => params.has('q') });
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

// The cases below seed the isolated stores and use the actual conversation page and API.
const lines = (prefix, count) => Array.from({ length: count }, (_, i) => prefix + ' ' + (i + 1)).join('\n');
const messageSelector = id => `article[data-message-id="${id}"]`;
const streamSelector = '.conversation-page .conversation-stream';

async function seedThread(fixture, seedMessages) {
  const { receipt } = await fixture.createConversation('Owner message');
  const group = `${receipt.namespace}:${receipt.localId}`;
  const owner = fixture.db.prepare('SELECT MAX(id) FROM conversations WHERE session_group=?').pluck().get(group);
  assert.ok(owner, 'the first owner message reached the fixture store');
  const messageIds = await seedMessages(receipt.localId, group);
  fixture.db.prepare("UPDATE conversations SET status='delivered' WHERE direction='in'").run();
  fixture.history.markRead(receipt.conversationId, Math.max(owner, ...Object.values(messageIds)));
  return { thread: receipt.conversationId, group, owner, ...messageIds };
}

async function selectThread(page, id) {
  await page.locator(`.conversation-list-item[data-conversation-id="${id}"]`).click();
}

for (const width of [1292, 390]) {
  test('Read replies fold only above 24 rendered lines at ' + width + 'px', options, async t => {
    const { page, data } = await openPage(t, width, {
      seed: fixture => seedThread(fixture, localId => ({
        fits: fixture.addOutbound(localId, lines('Reply A', 24)).id,
        long: fixture.addOutbound(localId, lines('Reply B', 25)).id,
      })),
    });
    await selectThread(page, data.thread);
    const fits = page.locator(messageSelector(data.fits));
    const long = page.locator(messageSelector(data.long));
    await long.getByRole('button', { name: 'Show all', exact: true }).waitFor();
    assert.equal(await fits.getByRole('button', { name: 'Show all', exact: true }).isVisible(), false);

    for (const [article, count] of [[fits, 24], [long, 25]]) {
      const metrics = await article.locator('.conversation-message-fold').evaluate(box => {
        const body = box.firstElementChild.firstElementChild ?? box.firstElementChild;
        return {
          height: box.getBoundingClientRect().height,
          fullHeight: body.getBoundingClientRect().height,
          lineHeight: parseFloat(getComputedStyle(body).lineHeight),
        };
      });
      assert.ok(Math.abs(metrics.fullHeight - count * metrics.lineHeight) <= 1, JSON.stringify(metrics));
      assert.ok(Math.abs(metrics.height - 24 * metrics.lineHeight) <= 1, JSON.stringify(metrics));
    }
  });

  test('In-place rename geometry at ' + width + 'px', options, async t => {
    const { page, data } = await openPage(t, width, { seed: fixture => seedThread(fixture, () => ({})) });
    await selectThread(page, data.thread);
    const input = '.conversation-rename input';
    const subtitle = '.conversation-header .conversation-subtitle';
    if (width === 390) {
      await page.locator('.conversation-menu-toggle').tap();
      await page.locator('.conversation-menu-rename').tap();
      const [frame] = await measure(page, [input]);
      assert.equal(await page.locator(input).evaluate(element => !!element.closest('.conversation-title-line')),
        true, 'the input takes the title’s place');
      assert.equal(frame.height, 44);
      // The phone header hides the subtitle, so its spacing is only measurable on desktop.
      assert.equal(await page.locator(subtitle).isVisible(), false);
    } else {
      await page.locator('.conversation-title-line').getByRole('button', { name: 'Rename', exact: true }).click();
      const [frame, below] = await measure(page, [input, subtitle]);
      assert.equal(await page.locator(input).evaluate(element => !!element.closest('.conversation-title-line')),
        true, 'the input takes the title’s place');
      assert.equal(frame.height, 32);
      const gap = below.y - (frame.y + frame.height);
      assert.ok(gap >= 4, 'subtitle must start at least 4 px below the rename input, got ' + gap);
      // Leaving the field with Tab closes it and keeps focus where Tab moved it.
      await page.locator(input).press('Tab');
      await page.locator(input).waitFor({ state: 'hidden' });
      assert.equal(await page.evaluate(() => {
        const active = document.activeElement;
        return !!active?.closest('.conversation-title-line') || active === document.body;
      }), false, 'focus must move on from the rename field, not back to the rename entry');
    }
  });
}

const longSource = 'WWWWWWWW Incident follow-up coordination';
const relayTail = 'Relay end marker';

async function seedInternalRun(fixture) {
  const { receipt: peer } = await fixture.createConversation('Peer conversation');
  const peerGroup = `${peer.namespace}:${peer.localId}`;
  fixture.store.writeGroupDisplayName(peerGroup, longSource, 'human');
  return seedThread(fixture, (localId, group) => {
    const relay = (from, body) => fixture.c4.insertInternalMessage(from, group, body).inRow.id;
    const single = relay(ORIGIN, 'Single relay body');
    fixture.addOutbound(localId, 'Reply separating the two internal runs');
    const first = relay(peerGroup, lines('Long relay', 74) + '\n' + relayTail);
    const scheduled = fixture.c4.insertConversation('in', 'dashboard', localId,
      '[Scheduled Task: daily-summary #1]\nScheduled relay body\n\n---- After completing this task, run: fixture-only',
      { groupName: localId }).id;
    const last = relay(ORIGIN, 'Final relay body');
    return { single, first, scheduled, last };
  });
}

async function inspectRun(page, firstId, count, phone) {
  const run = page.locator(`.conversation-run[data-run-of="${firstId}"]`);
  const button = run.getByRole('button');
  assert.equal(await run.count(), 1, 'the internal messages have one summary');
  assert.equal(await button.getAttribute('aria-expanded'), 'false');

  // Measure the text and chevron separately: the source can be clipped, but must leave room for both.
  await button.scrollIntoViewIfNeeded();
  const summary = await button.evaluate(node => {
    const title = node.querySelector('.conversation-run-title');
    const detail = node.querySelector('.conversation-run-detail');
    const chevron = node.querySelector(':scope > .wb-ico');
    const words = title.parentElement.getBoundingClientRect();
    const titleBox = title.getBoundingClientRect();
    const detailBox = detail.getBoundingClientRect();
    const iconBox = chevron.getBoundingClientRect();
    const box = node.getBoundingClientRect();
    const x = (box.left + box.right) / 2;
    return {
      text: title.textContent,
      background: getComputedStyle(node).backgroundColor,
      fontSize: parseFloat(getComputedStyle(title).fontSize),
      oneLine: titleBox.height === detailBox.height && detailBox.top === titleBox.top,
      visibleHeight: box.height,
      titleFits: titleBox.width > 0 && titleBox.right <= words.right + 0.5,
      iconFits: iconBox.width > 0 && iconBox.left >= words.right && iconBox.right <= box.right + 0.5,
      source: detail.textContent,
      clipped: detail.scrollWidth > detail.clientWidth,
      touchArea: box.height >= 44
        || [box.top + box.height / 2 - 21.9, box.top + box.height / 2 + 21.9]
          .every(y => node.contains(document.elementFromPoint(x, y))),
    };
  });
  assert.equal(summary.text, count === 1 ? en['chat.run.internalOne'] : en['chat.run.internal'].replace('{count}', count));
  assert.equal(summary.background, 'rgba(0, 0, 0, 0)');
  assert.ok(summary.oneLine && summary.fontSize === 12 && summary.visibleHeight <= 24,
    'the source and count share one small line');
  assert.ok(summary.titleFits && summary.iconFits, JSON.stringify(summary));
  if (phone) assert.equal(summary.touchArea, true, 'summary target is at least 44 px tall');
  if (phone && count === 3) {
    assert.ok(summary.source.includes(longSource));
    assert.equal(summary.clipped, true, 'fixture source exercises ellipsis');
  }
  return button;
}

for (const [width, theme] of [[1292, 'light'], [390, 'dark']]) {
  test('Internal runs open whole with ' + theme + ' bubbles at ' + width + 'px', options, async t => {
    const { page, data } = await openPage(t, width, { seed: seedInternalRun, theme });
    await selectThread(page, data.thread);
    const phone = width === 390;
    const single = page.locator(messageSelector(data.single));
    const group = [data.first, data.scheduled, data.last].map(id => page.locator(messageSelector(id)));

    await page.locator(messageSelector(data.last)).waitFor({ state: 'attached' });
    const singleRun = await inspectRun(page, data.single, 1, phone);
    assert.equal(await single.isVisible(), false);
    await singleRun.click();
    await single.getByText('Single relay body', { exact: true }).waitFor();
    assert.equal(await singleRun.getAttribute('aria-expanded'), 'true');
    assert.equal(await single.getByRole('button', { name: 'Show all', exact: true }).isVisible(), false);
    assert.equal(await page.locator('html').getAttribute('data-theme'), theme);

    const [owner, internal] = await Promise.all([data.owner, data.single].map(id =>
      page.locator(messageSelector(id)).locator('.chat-message-content').evaluate(bubble => {
        const style = getComputedStyle(bubble);
        const secondary = document.createElement('span');
        secondary.style.backgroundColor = 'var(--bg-secondary)';
        bubble.append(secondary);
        const expectedBackground = getComputedStyle(secondary).backgroundColor;
        secondary.remove();
        return {
          background: style.backgroundColor,
          expectedBackground,
          borders: ['Top', 'Right', 'Bottom', 'Left'].map(side => [
            style['border' + side + 'Width'], style['border' + side + 'Style'],
          ]),
        };
      })));
    assert.notEqual(internal.background, owner.background);
    assert.equal(internal.background, internal.expectedBackground, 'relay uses the neutral secondary fill');
    assert.deepEqual(internal.borders, Array.from({ length: 4 }, () => ['1px', 'solid']));

    const run = await inspectRun(page, data.first, 3, phone);
    for (const article of group) assert.equal(await article.isVisible(), false);
    await run.click();
    assert.equal(await run.getAttribute('aria-expanded'), 'true');
    for (const [index, article] of group.entries()) {
      const expected = [lines('Long relay', 74) + '\n' + relayTail, 'Scheduled relay body', 'Final relay body'][index];
      const body = article.locator('.conversation-internal-content .wb-fold > div');
      await body.waitFor();
      assert.equal(await body.innerText(), expected);
      assert.equal(await article.getByRole('button', { name: 'Show all', exact: true }).isVisible(), false);
      const label = article.locator('.conversation-internal-route');
      await label.waitFor();
      assert.match(await label.innerText(), [ /From.*Incident/s, /Scheduled task/, /From.*Origin/s ][index]);
    }
    const reach = await group[0].locator('.conversation-internal-content .wb-fold > div').evaluate((body, tail) => {
      const stream = body.closest('.conversation-stream');
      // Scroll the actual stream to the last text line and check that the fold does not clip it.
      const text = body.firstChild;
      const range = document.createRange();
      range.setStart(text, text.length - tail.length);
      range.setEnd(text, text.length);
      const viewport = stream.getBoundingClientRect();
      stream.scrollTop += range.getBoundingClientRect().bottom - viewport.bottom + 16;
      const end = range.getBoundingClientRect();
      return { end: end.bottom, start: end.top, top: viewport.top, bottom: viewport.bottom,
        bodyFits: body.getBoundingClientRect().bottom <= body.parentElement.getBoundingClientRect().bottom + 1 };
    }, relayTail);
    assert.ok(reach.bodyFits && reach.start >= reach.top && reach.end <= reach.bottom, JSON.stringify(reach));

    if (phone) {
      const overflow = await page.locator(streamSelector).evaluate(stream => ({
        page: document.documentElement.scrollWidth - innerWidth,
        stream: stream.scrollWidth - stream.clientWidth,
        labelsFit: [...stream.querySelectorAll('.conversation-internal-route')].every(label => {
          const box = label.getBoundingClientRect();
          const bounds = stream.getBoundingClientRect();
          return box.width > 0 && box.left >= bounds.left && box.right <= bounds.right;
        }),
      }));
      assert.ok(overflow.page <= 1 && overflow.stream <= 1 && overflow.labelsFit, JSON.stringify(overflow));
    }
  });
}

test('External long messages and internal forwards offer Show all above the following content', options, async t => {
  const { page, data } = await openPage(t, 390, {
    locale: 'zh',
    seed(fixture) {
      const endpoint = '88099999';
      const plain = fixture.c4.insertConversation('in', 'telegram', endpoint,
        '[TG DM] Fixture sender said: ' + lines('External', 32), { groupName: endpoint });
      const group = plain.session_group;
      const entry = fixture.c4.insertInternalMessage(ORIGIN, group, lines('Forward', 32)).inRow;
      fixture.db.prepare("UPDATE conversations SET status='delivered' WHERE direction='in'").run();
      const thread = groupId(group);
      return { thread, plain: plain.id, relay: entry.id };
    },
  });
  await page.locator('.conversation-tabs [data-action="external"]').click();
  await selectThread(page, data.thread);
  for (const id of [data.plain, data.relay]) {
    const message = page.locator(messageSelector(id));
    const expand = message.getByRole('button', { name: '展开全文', exact: true });
    await expand.scrollIntoViewIfNeeded();
    assert.equal(await expand.getAttribute('aria-expanded'), 'false');
    const geometry = await expand.evaluate(button => {
      const article = button.closest('article');
      const stream = article.closest('.conversation-stream');
      const box = button.getBoundingClientRect();
      const following = [...article.querySelectorAll('details:not([hidden]), .conversation-message-meta')]
        .map(element => element.getBoundingClientRect()).filter(rect => rect.top >= box.top && rect.height);
      const next = article.nextElementSibling?.getBoundingClientRect();
      if (next?.height) following.push(next);
      const fold = button.previousElementSibling;
      return { bottom: box.bottom, nextTop: Math.min(...following.map(rect => rect.top)),
        tailGap: stream.getBoundingClientRect().bottom - box.bottom,
        foldedHeight: fold.getBoundingClientRect().height,
        lineHeight: parseFloat(getComputedStyle(fold).lineHeight) };
    });
    assert.ok(Math.abs(geometry.foldedHeight - 24 * geometry.lineHeight) <= 1, JSON.stringify(geometry));
    assert.ok(geometry.bottom <= geometry.nextTop + 0.5 && geometry.tailGap >= 0, JSON.stringify(geometry));
  }
  await page.locator(streamSelector).evaluate(stream => { stream.scrollTop = stream.scrollHeight; });
  // An opened phone conversation hides the bottom tabs, so the stream's own bottom edge is the limit.
  const [toggle, stream] = await measure(page, [messageSelector(data.relay) + ' .wb-fold-toggle', streamSelector]);
  assert.ok(toggle.y + toggle.height <= stream.y + stream.height,
    'the last expand button stays above the bottom of the conversation stream');
});

test('Wide Markdown table and code scroll sideways after unfolding', options, async t => {
  const cells = Array.from({ length: 12 }, (_, i) => 'Review column ' + (i + 1));
  const wide = [lines('Paragraph line', 30), '', '| ' + cells.join(' | ') + ' |',
    '| ' + cells.map(() => '---').join(' | ') + ' |', '| ' + cells.join(' | ') + ' |',
    '', '```text', 'const wide = ' + 'value '.repeat(120), '```'].join('\n');
  const { page, data } = await openPage(t, 390, {
    seed: fixture => seedThread(fixture, localId => ({ reply: fixture.addOutbound(localId, wide).id })),
  });
  await selectThread(page, data.thread);
  const article = page.locator(messageSelector(data.reply));
  const fold = article.locator('.conversation-message-fold');
  const expand = article.getByRole('button', { name: 'Show all', exact: true });
  await expand.waitFor();
  const clipped = await fold.evaluate(box => box.getBoundingClientRect().bottom
    <= box.querySelector('table').getBoundingClientRect().top);
  assert.equal(clipped, true, 'the table starts below the fold');
  await expand.click();
  await article.getByRole('button', { name: 'Collapse', exact: true }).waitFor();
  for (const selector of ['.conversation-table-scroll', 'pre']) {
    const metrics = await article.locator(selector).evaluate(element => {
      element.scrollLeft = element.scrollWidth;
      return {
        range: element.scrollWidth - element.clientWidth,
        position: element.scrollLeft,
        fits: element.getBoundingClientRect().right <= element.closest('.conversation-stream').getBoundingClientRect().right,
        overflow: getComputedStyle(element).overflowX,
      };
    });
    assert.match(metrics.overflow, /^(auto|scroll)$/);
    assert.ok(metrics.fits && metrics.range > 0 && Math.abs(metrics.position - metrics.range) <= 1, JSON.stringify(metrics));
  }
});

async function serveConversationConfig(route, url, { group }) {
  // The HTTP fixture owns conversation storage but has no runtime to read model settings from.
  if (url.pathname === '/api/instance/runtime-options') {
    const meta = workbenchAnswer(url, Date.now());
    return route.fulfill({ json: { ...meta, model_thresholds: { opus: 70, sonnet: 70 } } });
  }
  if (url.pathname === '/api/groups/' + encodeURIComponent(group) && url.searchParams.get('include') === 'config') {
    const response = await route.fetch({ maxRedirects: 0 });
    assert.equal(response.status(), 200);
    const detail = await response.json();
    const config = workbenchAnswer(new URL(url.pathname + '/config', url), Date.now());
    return route.fulfill({ response, json: { ...detail, config, configError: undefined } });
  }
  return route.continue();
}

for (const width of [1292, 390]) {
  test('Conversation AI configuration geometry and action order at ' + width + 'px', options, async t => {
    const phone = width === 390;
    const { page, data } = await openPage(t, width, {
      seed: fixture => seedThread(fixture, () => ({})),
      fixtureRoute: serveConversationConfig,
    });
    await selectThread(page, data.thread);
    if (phone) await page.locator('.conversation-input').tap();
    await page.locator('.conversation-config-button').click();
    const panel = page.getByRole('dialog', { name: 'AI engine and model', exact: true });
    const effort = panel.getByRole('combobox', { name: 'Reasoning effort', exact: true });
    // Save starts disabled. Make a real edit through the select so Save can receive keyboard focus.
    await effort.selectOption('medium');

    const [frame, engine, model, effortFrame] = await measure(page, [
      '#conversation-config-panel',
      '#conversation-config-panel select[aria-label="AI engine"]',
      '#conversation-config-panel select[aria-label="Model"]',
      '#conversation-config-panel select[aria-label="Reasoning effort"]',
    ]);
    for (const field of [engine, model, effortFrame]) assert.equal(field.height, phone ? 44 : 36, field.selector);
    assert.ok(engine.y + engine.height <= model.y && model.y + model.height <= effortFrame.y,
      'the fields stack in engine, model, effort order');
    if (phone) {
      assert.equal(await panel.getAttribute('aria-modal'), 'true');
      assert.equal(frame.x, 0);
      assert.equal(frame.width, width);
      const viewportBottom = await page.evaluate(() => innerHeight);
      assert.ok(Math.abs(frame.y + frame.height - viewportBottom) <= 1, 'sheet meets the viewport bottom');
    } else {
      assert.equal(frame.width, 380);
    }

    const cancel = panel.getByRole('button', { name: 'Cancel', exact: true });
    const save = panel.getByRole('button', { name: 'Save', exact: true });
    await save.and(panel.locator('button:enabled')).waitFor();
    const order = await panel.locator('.wb-cfg-actions > button').allTextContents();
    const [cancelBox, saveBox] = [await cancel.boundingBox(), await save.boundingBox()];
    const cancelFirstOnScreen = cancelBox.x + cancelBox.width <= saveBox.x;
    await cancel.press('Tab');
    const saveFocused = await save.evaluate(node => node === document.activeElement);
    // Cancel comes before Save on screen; page order must match, so Tab from Cancel lands on Save.
    assert.deepEqual({ order, cancelFirstOnScreen, saveFocused },
      { order: ['Cancel', 'Save'], cancelFirstOnScreen: true, saveFocused: true });
  });
}

// Components page view switcher. A local Dashboard answers the sandbox reads, which shows Denied requests; the
// fixture server does not, so they are answered here as on a local instance.
const SANDBOX_READS = {
  '/api/sandbox/support': { status: 'supported', executable: 'bwrap' },
  '/api/sandbox/components': { items: [] },
  '/api/sandbox/denied': { items: [] },
  '/api/sandbox/network-errors': { items: [], nextCursor: null },
};
const serveSandboxReads = (route, url) => (route.request().method() === 'GET' && Object.hasOwn(SANDBOX_READS, url.pathname)
  ? route.fulfill({ json: SANDBOX_READS[url.pathname] }) : route.continue());
const SWITCHER_LABELS = {
  components: ['wb.cs.view.components', 'wb.cs.view.componentsShort'],
  denied: ['wb.cs.sbx.view.denied', 'wb.cs.sbx.view.deniedShort'],
  skills: ['wb.cs.view.skills', 'wb.cs.view.skills'],
};

async function openViewSwitcher(t, width, { locale = 'en', fixtureRoute = serveSandboxReads, views } = {}) {
  const page = await openPage(t, width, { locale, fixtureRoute });
  await page.locator('#wb-board .wb-row').first().waitFor();
  await openDashboardTab(page, 'components');
  // Measure once every count has loaded and the fonts are ready, not the loading state.
  for (const view of views) await page.locator(`.cs-view-seg button[data-cs-view="${view}"] .wb-n:not(:empty)`).waitFor();
  await page.evaluate(() => document.fonts.ready);
  return page;
}

const readSwitcher = page => page.evaluate(() => {
  const seg = document.querySelector('.cs-view-seg');
  const edges = node => { const { left, right } = node.getBoundingClientRect(); return { left, right }; };
  return {
    innerWidth, scrollWidth: document.documentElement.scrollWidth, seg: edges(seg),
    buttons: [...seg.querySelectorAll('button[data-cs-view]')].map(button => ({
      view: button.dataset.csView, shown: !button.hidden && button.getBoundingClientRect().width > 0, ...edges(button),
      // Only labels that render with a width; the count is not a label.
      labels: [...button.querySelectorAll(':scope > span:not(.wb-n)')].filter(span => span.getBoundingClientRect().width > 0)
        .map(span => ({ text: span.textContent, scrollWidth: span.scrollWidth, clientWidth: span.clientWidth })),
    })),
  };
});

for (const [locale, labels] of [['en', en], ['zh', zh]]) {
  for (const width of [360, 390, 430]) {
    test(`Components view switcher fits a ${width}px phone in ${locale}`, options, async t => {
      const page = await openViewSwitcher(t, width, { locale, views: ['components', 'denied', 'skills'] });
      const got = await readSwitcher(page);
      const where = `${locale} at ${width}px`;
      // The set width, not innerWidth alone: an emulated phone widens innerWidth along with the page.
      assert.deepEqual({ innerWidth: got.innerWidth, scrollWidth: got.scrollWidth }, { innerWidth: width, scrollWidth: width },
        `${where}: the page must not grow wider than the screen`);
      assert.ok(got.seg.left >= 0 && got.seg.right <= width, `${where}: switcher inside the screen ${JSON.stringify(got.seg)}`);
      for (const button of got.buttons) {
        assert.ok(button.shown, `${where}: ${button.view} is shown`);
        assert.ok(button.left >= got.seg.left && button.right <= got.seg.right, `${where}: ${button.view} inside the switcher`);
        // Phones show the short label, and only one label per button.
        assert.deepEqual(button.labels.map(label => label.text), [labels[SWITCHER_LABELS[button.view][1]]], `${where}: ${button.view} label`);
        for (const label of button.labels) {
          assert.ok(label.scrollWidth <= label.clientWidth, `${where}: "${label.text}" is cut off (${label.scrollWidth} > ${label.clientWidth})`);
        }
      }
      if (locale === 'en') {
        // The hidden full label is not part of the name a screen reader announces.
        const tree = await page.locator('.cs-view-seg').ariaSnapshot();
        for (const view of ['components', 'denied']) assert.ok(!tree.includes(labels[SWITCHER_LABELS[view][0]]), `${where}: ${tree}`);
      }
    });
  }
}

test('Components view switcher keeps the full labels on desktop', options, async t => {
  const page = await openViewSwitcher(t, 1292, { views: ['components', 'denied', 'skills'] });
  const got = await readSwitcher(page);
  assert.deepEqual(got.buttons.map(button => button.labels.map(label => label.text)),
    Object.values(SWITCHER_LABELS).map(([full]) => [en[full]]));
  for (const label of got.buttons.flatMap(button => button.labels)) assert.ok(label.scrollWidth <= label.clientWidth, label.text);
});
