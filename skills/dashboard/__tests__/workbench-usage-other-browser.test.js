import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { chatEnabled, createChatSandbox } from './helpers/chat-integration-harness.js';
import { startPage } from './helpers/workbench-browser.js';
import { openDashboardTab } from './helpers/browser-navigation.js';
import { fleetPageFixture } from './helpers/fleet-page-fixture.js';
import { workbenchAnswer } from './fixtures/workbench-browser-api.js';

const AT = new Date(Date.UTC(2026, 11, 24)).toISOString();
const series = totals => ({ tz: 'UTC', bucket: 'day', buckets: [AT], messages: [], rotations: [], tools: [], cache: [],
  projects: { items: [] }, costByRuntime: [{ at: AT, runtime: 'claude', value: 9.2 }], tokensByRuntime: [],
  totals: { tokens: 8000, cost: 9.2, messages: { in: 3, out: 2 }, costByRuntime: { claude: 9.2 }, cacheHitRate: 0.65, ...totals } });
const BREAKDOWN = [
  { key: 'component:lark', category: 'component', name: 'lark', cost: 0.8 },
  { key: 'dreaming', category: 'dreaming', cost: 0.3 },
  { key: 'naming', category: 'naming', cost: 0.1 },
  { key: 'infer', category: 'infer', cost: 0.03 },
  { key: 'caller:future-caller', category: 'caller', name: 'future-caller', cost: 0.015 },
  { key: 'unlabeled', category: 'unlabeled', cost: 0.005 },
];
// Each range answers like a different instance: this version, one without the breakdown,
// one without otherCost, and this version with nothing to split.
const ANSWERS = {
  '7d': series({ otherCost: 1.25, otherBreakdown: BREAKDOWN }),
  '24h': series({ otherCost: 1.25 }),
  '30d': series({}),
  custom: series({ otherCost: 0, otherBreakdown: [] }),
};
const LABELS = {
  zh: ['lark', '记忆整理', '会话命名', '推理（未注明组件）', 'future-caller', '未标注'],
  en: ['lark', 'Memory dreaming', 'Conversation naming', 'Inference (no component)', 'future-caller', 'Unlabeled'],
};

// The Other line folds open to one row per caller category; older answers keep today's line.
test('the usage Other line folds open to its breakdown and keeps the plain line for older answers', {
  skip: !chatEnabled(), timeout: 60_000,
}, async t => {
  const sandbox = createChatSandbox(t);
  const { base } = await startPage(sandbox);
  const { chromium } = await import(pathToFileURL(process.env.ZYLOS_CHAT_BROWSER_MODULE));
  const browser = await chromium.launch({ executablePath: process.env.ZYLOS_CHAT_BROWSER_BIN, env: sandbox.env,
    args: ['--no-sandbox', '--disable-background-networking', '--disable-component-update', '--no-first-run'] });
  sandbox.addCleanup(() => browser.close());
  for (const [width, height] of [[1280, 800], [390, 844]]) for (const language of ['zh', 'en']) {
    const phone = width < 761;
    const context = await browser.newContext({ viewport: { width, height }, locale: 'zh-CN', timezoneId: 'UTC',
      ...(phone ? { isMobile: true, hasTouch: true } : {}) });
    sandbox.addCleanup(() => context.close());
    await context.addInitScript(language => {
      // Sandboxed frames (rendered messages) have no storage; only the page itself is set up.
      if (window !== window.top) return;
      localStorage.setItem('zylos-dashboard-locale', language);
      localStorage.setItem('zylos-dashboard-detail-level', 'plain');
    }, language);
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (!route.request().url().startsWith(base + '/')) return route.abort();
      if (url.pathname !== '/api/usage/series') return route.continue();
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ANSWERS[url.searchParams.get('range')]) });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base + '/');
    await page.locator('#wb-board .wb-row').first().waitFor();
    await openDashboardTab(page, 'trends');
    const line = page.locator('.wb-usage-total .wb-usage-other');
    await line.waitFor();
    const state = () => page.evaluate(() => {
      const fold = document.querySelector('.wb-usage-other-fold');
      const line = document.querySelector('.wb-usage-total .wb-usage-other');
      const box = line?.closest('.wb-usage-total');
      const rect = node => node.getBoundingClientRect();
      return {
        line: line?.querySelector('span')?.textContent ?? line?.textContent ?? null,
        tag: line?.tagName ?? null, open: fold?.open ?? null,
        rows: fold?.open ? [...fold.querySelectorAll('li')].map(row => [row.children[0].textContent, row.children[1].textContent]) : [],
        costsAligned: fold?.open ? new Set([...fold.querySelectorAll('.wb-usage-other-cost')].map(cost => Math.round(rect(cost).right))).size === 1 : null,
        insideBox: line ? rect(fold ?? line).bottom <= rect(box).bottom + 1 : null,
        leftOfValue: line ? rect(line).right <= rect(box.querySelector('strong')).left + 1 : null,
        documentWidth: document.documentElement.scrollWidth,
      };
    });
    const tag = `${width} ${language}`;
    const total = language === 'zh' ? '其中「其他」$1.25' : 'Including Other $1.25';

    let shown = await state();
    assert.deepEqual([shown.line, shown.tag, shown.open, shown.rows], [total, 'SUMMARY', false, []], `${tag}: folded by default`);
    await line.click();
    await page.waitForFunction(() => document.querySelector('.wb-usage-other-fold')?.open);
    shown = await state();
    assert.deepEqual(shown.rows, LABELS[language].map((name, index) => [name, '$' + BREAKDOWN[index].cost.toFixed(2)]), `${tag}: one row per item`);
    assert.ok(shown.costsAligned && shown.insideBox && shown.documentWidth === width, `${tag}: rows fit the cost total (${JSON.stringify(shown)})`);
    if (phone) assert.ok(shown.leftOfValue, `${tag}: the line stays left of the number`);
    // The keyboard folds and unfolds it again.
    await line.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.querySelector('.wb-usage-other-fold')?.open);
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('.wb-usage-other-fold')?.open);

    // An instance without the breakdown: the plain line, no fold.
    // Choosing a range clears the card at once, so the next line is this answer's.
    await page.locator('#wb-usage-range > button[data-range="24h"]').click();
    await line.waitFor();
    shown = await state();
    assert.deepEqual([shown.line, shown.tag, shown.open], [total, 'SMALL', null], `${tag}: older answer keeps the line`);
    // Older still: no otherCost, no line.
    await page.locator('#wb-usage-range > button[data-range="30d"]').click();
    await page.waitForFunction(() => document.querySelector('.wb-usage-total strong') && !document.querySelector('.wb-usage-total .wb-usage-other'));
    // Back to this version: the fold keeps the reader's last choice (opened above with the keyboard).
    await page.locator('#wb-usage-range > button[data-range="7d"]').click();
    await page.locator('.wb-usage-other-fold').waitFor();
    assert.equal((await state()).open, true, `${tag}: still open`);
    // Leaving the page resets it: folded again on return.
    await openDashboardTab(page, 'overview');
    await openDashboardTab(page, 'trends');
    await page.locator('.wb-usage-other-fold').waitFor();
    assert.equal((await state()).open, false, `${tag}: folded after leaving the page`);
    assert.deepEqual(errors, [], `${tag}: no page errors`);
    await context.close();
  }

  // Nothing to split: the $0 line alone (custom range answer, through the same reader).
  // Then a period with only unlabeled cost: still a fold, with one item.
  let answer = ANSWERS.custom;
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN', timezoneId: 'UTC' });
  sandbox.addCleanup(() => context.close());
  await context.addInitScript(() => { if (window === window.top) localStorage.setItem('zylos-dashboard-locale', 'en'); });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (!route.request().url().startsWith(base + '/')) return route.abort();
    if (url.pathname !== '/api/usage/series') return route.continue();
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(answer) });
  });
  const page = await context.newPage();
  await page.goto(base + '/');
  await page.locator('#wb-board .wb-row').first().waitFor();
  await openDashboardTab(page, 'trends');
  await page.locator('.wb-usage-total .wb-usage-other').waitFor();
  assert.deepEqual(await page.evaluate(() => [document.querySelector('.wb-usage-total .wb-usage-other').textContent,
    document.querySelectorAll('.wb-usage-other-fold').length]), ['Including Other $0.00', 0]);
  answer = series({ otherCost: 0.04, otherBreakdown: [{ key: 'unlabeled', category: 'unlabeled', cost: 0.04 }] });
  await page.locator('#wb-usage-range > button[data-range="24h"]').click();
  await page.locator('.wb-usage-other-fold').waitFor();
  await page.locator('.wb-usage-total .wb-usage-other').click();
  await page.waitForFunction(() => document.querySelector('.wb-usage-other-fold')?.open);
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.wb-usage-other-fold li')].map(row => row.textContent)),
    ['Unlabeled$0.04']);
});

// Switching instances through the machines page: this version's fold is opened, the
// two older answer shapes are viewed on their own instances, and back on this
// instance the fold starts closed again.
test('switching instances shows each instance\'s own Other line and folds it again on return', {
  skip: !chatEnabled(), timeout: 60_000,
}, async t => {
  const sandbox = createChatSandbox(t);
  const { base } = await startPage(sandbox);
  const { chromium } = await import(pathToFileURL(process.env.ZYLOS_CHAT_BROWSER_MODULE));
  const browser = await chromium.launch({ executablePath: process.env.ZYLOS_CHAT_BROWSER_BIN, env: sandbox.env,
    args: ['--no-sandbox', '--disable-background-networking', '--disable-component-update', '--no-first-run'] });
  sandbox.addCleanup(() => browser.close());
  // An older instance without the breakdown, and an older one still without otherCost.
  const REMOTES = {
    'old-line': series({ otherCost: 2.5 }),
    'old-none': { ...series({}), totals: { ...series({}).totals, cost: 7.7, costByRuntime: { claude: 7.7 } } },
  };
  for (const [width, height] of [[1280, 800], [390, 844]]) {
    const phone = width < 761;
    const context = await browser.newContext({ viewport: { width, height }, locale: 'zh-CN', timezoneId: 'UTC',
      ...(phone ? { isMobile: true, hasTouch: true } : {}) });
    sandbox.addCleanup(() => context.close());
    await context.addInitScript(() => {
      if (window !== window.top) return;
      localStorage.setItem('zylos-dashboard-locale', 'en');
      localStorage.setItem('zylos-dashboard-detail-level', 'plain');
    });
    const seriesReads = [];
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (!route.request().url().startsWith(base + '/')) return route.abort();
      if (url.pathname === '/api/fleet') {
        const machine = (name, extra = {}) => ({ name, state: 'IDLE', access: 'admin', health_reason: null, pulse_rate: 1, updated_at: new Date().toISOString(), ...extra });
        return route.fulfill({ json: fleetPageFixture({ agents: [machine('browser-case', { self: true }), ...Object.keys(REMOTES).map(name => machine(name))],
          updated_at: new Date().toISOString() }, url.search) });
      }
      if (url.pathname === '/api/usage/series') { seriesReads.push('browser-case'); return route.fulfill({ json: ANSWERS['7d'] }); }
      const remote = url.pathname.match(/^\/fleet\/([^/]+)(\/api\/.*)$/);
      if (!remote) return route.continue();
      const [name, apiPath] = [decodeURIComponent(remote[1]), remote[2]];
      if (apiPath === '/api/usage/series') { seriesReads.push(name); return route.fulfill({ json: REMOTES[name] }); }
      if (apiPath === '/api/stream') return route.fulfill({ status: 200, contentType: 'text/event-stream', body: '' });
      let value = workbenchAnswer(new URL(apiPath + url.search, 'http://fixture'), Date.now());
      if (apiPath === '/api/instance' && value) value = { ...value, agent: { name } };
      return value === undefined ? route.fulfill({ status: 404, json: { error: 'not_found' } }) : route.fulfill({ json: value });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const tag = String(width);
    // The machines page and its instance list, through the page's own controls.
    const choose = async target => {
      if (phone) await openDashboardTab(page, 'fleet');
      else await page.locator('#fleet-manage-btn').click();
      const open = page.locator(target === 'browser-case' ? '#agent-fleet-root .agent-open[data-self="true"]' : `#agent-fleet-root .agent-open[data-agent="${target}"]`);
      await open.click();
      if (!await page.locator('#wb-usage').isVisible()) await openDashboardTab(page, 'trends');
      await page.waitForFunction(() => document.querySelector('#wb-usage .wb-usage-total strong'));
    };
    const shown = () => page.evaluate(() => {
      const line = document.querySelector('.wb-usage-total .wb-usage-other');
      return { cost: document.querySelector('.wb-usage-total strong')?.textContent ?? null,
        line: line?.querySelector('span')?.textContent ?? line?.textContent ?? null, tag: line?.tagName ?? null,
        open: document.querySelector('.wb-usage-other-fold')?.open ?? null };
    });

    await page.goto(base + '/');
    await page.locator('#agent-fleet-root .agent-open[data-self="true"]').waitFor();
    await choose('browser-case');
    await page.locator('.wb-usage-other-fold').waitFor();
    assert.equal((await shown()).open, false, `${tag}: this instance starts folded`);
    await page.locator('.wb-usage-total .wb-usage-other').click();
    await page.waitForFunction(() => document.querySelector('.wb-usage-other-fold')?.open);

    await choose('old-line');
    await page.waitForFunction(() => document.querySelector('.wb-usage-total .wb-usage-other')?.textContent === 'Including Other $2.50');
    assert.deepEqual(await shown(), { cost: '$9.20', line: 'Including Other $2.50', tag: 'SMALL', open: null }, `${tag}: an instance without the breakdown keeps the line`);

    await choose('old-none');
    await page.waitForFunction(() => document.querySelector('.wb-usage-total strong')?.textContent === '$7.70');
    assert.deepEqual(await shown(), { cost: '$7.70', line: null, tag: null, open: null }, `${tag}: an instance without otherCost shows no line`);

    await choose('browser-case');
    await page.locator('.wb-usage-other-fold').waitFor();
    assert.deepEqual(await shown(), { cost: '$9.20', line: 'Including Other $1.25', tag: 'SUMMARY', open: false }, `${tag}: folded again on return`);
    // Each instance's figures came from that instance.
    assert.deepEqual([...new Set(seriesReads)], ['browser-case', 'old-line', 'old-none'], `${tag}: reads ${seriesReads}`);
    assert.deepEqual(errors, [], `${tag}: no page errors`);
    await context.close();
  }
});
