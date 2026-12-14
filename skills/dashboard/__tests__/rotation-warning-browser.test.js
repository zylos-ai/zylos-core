import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { GROUP } from './fixtures/workbench-browser-api.js';
import { chatEnabled, createChatSandbox } from './helpers/chat-integration-harness.js';
import { startPage } from './helpers/workbench-browser.js';

const options = { skip: !chatEnabled(), timeout: 20_000 };
const warning = { thresholdTokens: 500_000, compactionTriggerTokens: 367_000 };
const warningText = /500000 tokens.*367000 tokens/;

async function browserPage(t) {
  const sandbox = createChatSandbox(t);
  const { base } = await startPage(sandbox);
  const { chromium } = await import(pathToFileURL(process.env.ZYLOS_CHAT_BROWSER_MODULE));
  const browser = await chromium.launch({
    executablePath: process.env.ZYLOS_CHAT_BROWSER_BIN,
    env: sandbox.env,
    args: ['--no-sandbox', '--disable-background-networking', '--disable-component-update', '--no-first-run',
      '--disable-features=FontDataServiceLinux'],
  });
  sandbox.addCleanup(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.addInitScript(() => {
    localStorage.setItem('zylos-dashboard-locale', 'en');
    localStorage.setItem('zylos-dashboard-detail-level', 'plain');
  });
  await page.route('**/*', route => route.request().url().startsWith(base + '/') ? route.continue() : route.abort());
  return { page, base };
}

test('Dashboard settings displays the compaction warning from a threshold save', options, async t => {
  const { page, base } = await browserPage(t);
  const writes = [];
  await page.route('**/api/instance/defaults', route => {
    const body = route.request().postDataJSON();
    writes.push(body);
    const assessment = body.value === 50 ? { status: 'above_trigger', ...warning } : { status: 'within_trigger' };
    return route.fulfill({ json: { ok: true, ...body, assessment } });
  });
  await page.goto(base + '/settings');
  await page.locator('[data-settings-section="defaults"]').click();
  const threshold = page.locator('#settings-threshold-claude');
  const result = page.locator('#settings-model-result');
  async function save(value) {
    await threshold.fill(String(value));
    await page.locator('#settings-save-models').click();
    await page.locator('.wb-confirm-dialog .wb-modal-acts button').last().click();
    await result.waitFor();
  }
  await save(50);
  assert.match(await result.textContent(), warningText);
  assert.deepEqual(writes[0], { kind: 'threshold', runtime: 'claude', model: 'opus', value: 50 });
  await save(20);
  assert.doesNotMatch(await result.textContent(), warningText);
  assert.equal(writes[1].value, 20);
});

test('Dashboard group detail shows a warning only when the observed run has one', options, async t => {
  const { page, base } = await browserPage(t);
  await page.route(url => decodeURIComponent(url.pathname) === '/api/groups/' + GROUP, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), rotationWarning: warning } });
  });
  await page.goto(base + '/');
  await page.locator('#wb-board .wb-row', { hasText: 'Telegram direct chat' }).click();
  const config = page.locator('#agent-detail .wb-detail-config');
  await config.getByText(warningText).waitFor();
  assert.equal(await config.getByText(warningText).count(), 1);
  await page.goto(base + '/');
  await page.locator('#wb-board .wb-row', { hasText: 'Origin' }).click();
  await config.waitFor();
  assert.equal(await config.getByText(warningText).count(), 0);
});
