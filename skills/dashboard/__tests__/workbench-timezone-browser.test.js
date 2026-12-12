import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { chatEnabled, createChatSandbox } from './helpers/chat-integration-harness.js';
import { startPage } from './helpers/workbench-browser.js';

// Exercise the settings entry point with fixture HTTP responses, without starting a Dashboard runtime.
test('time zone search ranks exact country codes ahead of partial names', {
  skip: !chatEnabled(), timeout: 20_000,
}, async t => {
  const sandbox = createChatSandbox(t);
  const { base } = await startPage(sandbox, { timezoneSettings: {
    tz: 'UTC', writable: true, timezone_options: [
      { tz: 'Africa/Johannesburg', countries: ['ZA', 'LS'], search_terms: ['Maseru'] },
      { tz: 'America/Boise', countries: ['US'], search_terms: [] },
      { tz: 'Europe/Berlin', countries: ['DE', 'SE'], search_terms: ['Stockholm'] },
      { tz: 'UTC', countries: [], search_terms: [] },
    ],
  } });
  const { chromium } = await import(pathToFileURL(process.env.ZYLOS_CHAT_BROWSER_MODULE));
  const browser = await chromium.launch({
    executablePath: process.env.ZYLOS_CHAT_BROWSER_BIN,
    env: sandbox.env,
    args: ['--no-sandbox', '--disable-background-networking', '--disable-component-update', '--no-first-run'],
  });
  sandbox.addCleanup(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.route('**/*', route => route.request().url().startsWith(base + '/') ? route.continue() : route.abort());
  await page.goto(base + '/settings');
  await page.locator('[data-settings-section="machine"]').click();
  const field = page.locator('#settings-timezone-value');
  await field.click();
  await field.fill('SE');
  const options = page.locator('#settings-timezone-options').getByRole('option');
  assert.deepEqual(await options.evaluateAll(items => items.map(item => item.value)), [
    'Europe/Berlin', 'Africa/Johannesburg', 'America/Boise',
  ]);
  await field.press('ArrowDown');
  await field.press('Enter');
  assert.equal(await field.inputValue(), 'Europe/Berlin');
});
