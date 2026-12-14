import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { chatEnabled, createChatSandbox } from './helpers/chat-integration-harness.js';
import { startPage } from './helpers/workbench-browser.js';

test('Dashboard startup at phone width', { skip: !chatEnabled(), timeout: 30_000 }, async t => {
  const sandbox = createChatSandbox(t);
  const { base } = await startPage(sandbox);
  const { chromium } = await import(pathToFileURL(process.env.ZYLOS_CHAT_BROWSER_MODULE));
  const browser = await chromium.launch({
    executablePath: process.env.ZYLOS_CHAT_BROWSER_BIN,
    env: sandbox.env,
    args: ['--no-sandbox', '--disable-background-networking', '--disable-component-update', '--no-first-run'],
  });
  sandbox.addCleanup(() => browser.close());

  async function phone(t, locale = 'en-US') {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale });
    t.after(() => page.close());
    await page.route('**/*', route => route.request().url().startsWith(base + '/') ? route.continue() : route.abort());
    return page;
  }

  await t.test('shows the shell and the failed step when tab setup throws', async t => {
    const page = await phone(t);
    await page.addInitScript(() => {
      const queryAll = Document.prototype.querySelectorAll;
      Document.prototype.querySelectorAll = function (selector) {
        if (selector === '.tab-panel') throw new Error('Injected failure during tab setup');
        return queryAll.call(this, selector);
      };
    });
    await page.goto(base + '/');
    await page.locator('html.wb-mobile-ready #view-stack').waitFor({ state: 'visible', timeout: 5000 });
    const alert = page.getByRole('alert').filter({ hasText: 'Dashboard couldn’t finish opening' });
    await alert.waitFor({ state: 'visible' });
    assert.match(await alert.innerText(), /setting up the page tabs/i);
    const alertBox = await alert.boundingBox();
    const viewBox = await page.locator('#view-stack > .app-view:visible').boundingBox();
    assert.ok(alertBox && viewBox && alertBox.y + alertBox.height <= viewBox.y,
      'the full startup alert is above the visible view');
    assert.equal(await page.locator('.app-header').isVisible(), false);
  });

  await t.test('shows a localized error when an app dependency cannot load', async t => {
    const page = await phone(t, 'zh-CN');
    await page.route('**/_assets/js/wb/mobile-navigation.js', route => route.abort());
    await page.goto(base + '/');
    await page.locator('html.wb-mobile-ready #view-stack').waitFor({ state: 'visible', timeout: 5000 });
    const alert = page.getByRole('alert').filter({ hasText: '控制台未能打开' });
    await alert.waitFor({ state: 'visible' });
    assert.match(await alert.innerText(), /加载控制台/);
  });

  await t.test('keeps the desktop header hidden while a successful startup waits', async t => {
    const page = await phone(t);
    const request = Promise.withResolvers();
    const release = Promise.withResolvers();
    await page.route('**/api/observer/status', async route => {
      request.resolve();
      await release.promise;
      await route.continue();
    });
    await page.addInitScript(() => {
      window.desktopHeaderShown = false;
      function sample() {
        const header = document.querySelector('.app-header');
        if (header && header.getClientRects().length && getComputedStyle(header).visibility === 'visible') {
          window.desktopHeaderShown = true;
        }
        requestAnimationFrame(sample);
      }
      requestAnimationFrame(sample);
    });
    try {
      await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
      await request.promise;
      assert.equal(await page.locator('.app-header').isVisible(), false);
      assert.equal(await page.locator('#view-stack').isVisible(), false);
    } finally {
      release.resolve();
    }
    await page.locator('.wb-mobile-topbar').waitFor({ state: 'visible' });
    await page.locator('#view-stack').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#dashboard-startup-error').isVisible(), false);
    assert.equal(await page.evaluate(() => window.desktopHeaderShown), false);
    assert.equal(await page.locator('.app-header').isVisible(), false);
  });
});
