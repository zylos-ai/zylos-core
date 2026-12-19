// covers: skills/dashboard/public/js/wb/conversation-page.js skills/dashboard/public/js/wb/conversation-state.js skills/dashboard/src/lib/chat/history.js skills/dashboard/__tests__/helpers/chat-integration-harness.js skills/dashboard/__tests__/helpers/chat-integration-api.js
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createChatApiFixture } from './helpers/chat-integration-api.js';
import { chatEnabled, createChatSandbox } from './helpers/chat-integration-harness.js';
import { ORIGIN, ORIGIN_CONVERSATION_ID } from '../src/lib/chat/origin.js';

for (const scenario of ['mine', 'origin-multi', 'origin-single']) {
  test(`Mine preview attributes the sender and agrees with reload in ${scenario}`, {
    skip: !chatEnabled(), timeout: 65_000,
  }, async t => {
    const modulePath = process.env.ZYLOS_CHAT_BROWSER_MODULE;
    const executablePath = process.env.ZYLOS_CHAT_BROWSER_BIN;
    assert.ok(modulePath && existsSync(modulePath), 'ZYLOS_CHAT_BROWSER_MODULE names the Playwright module');
    assert.ok(executablePath && existsSync(executablePath), 'ZYLOS_CHAT_BROWSER_BIN names the browser');
    const sandbox = createChatSandbox(t);
    const fixture = await createChatApiFixture(t, sandbox, { name: 'Preview test', attachmentService: false });
    fixture.history.readSessionMode = fixture.readMode;
    if (scenario === 'origin-single') await fixture.switchToSingle();

    let localId = ORIGIN;
    let group = ORIGIN;
    let id = ORIGIN_CONVERSATION_ID;
    if (scenario === 'mine') {
      const { receipt } = await fixture.createConversation();
      id = receipt.conversationId;
      localId = receipt.localId;
      group = `${receipt.namespace}:${localId}`;
    }
    const insert = fixture.db.prepare(`INSERT INTO conversations
      (timestamp,direction,channel,endpoint_id,session_group,content,status)
      VALUES (datetime('now'),?,?,?,?,?,'delivered')`);
    const add = (direction, channel, address, content) =>
      Number(insert.run(direction, channel, address, group, content).lastInsertRowid);
    const previous = 'Previous Dashboard reply';
    const previousId = add('out', 'dashboard', localId, previous);
    fixture.history.markRead(id, previousId);

    const { chromium } = await import(pathToFileURL(modulePath));
    const browser = await chromium.launch({
      executablePath, env: sandbox.env,
      args: ['--no-sandbox', '--disable-background-networking', '--disable-component-update', '--no-first-run'],
    });
    sandbox.addCleanup(() => browser.close());
    const newPage = async (viewport, mobile = false) => {
      const context = await browser.newContext({
        viewport, isMobile: mobile, hasTouch: mobile,
        extraHTTPHeaders: { cookie: `__Secure-zylos_dashboard_session=${fixture.cookie}` },
      });
      await context.addInitScript(() => {
        localStorage.setItem('zylos-dashboard-locale', 'en');
        document.hasFocus = () => false;
      });
      await context.route('**/*', route => new URL(route.request().url()).origin === fixture.base
        ? route.continue() : route.abort());
      return context.newPage();
    };
    const page = await newPage({ width: 1280, height: 800 });
    let freezeList = false;
    let freshList;
    const listRequests = new Set();
    await page.route(url => url.origin === fixture.base && url.pathname === '/api/conversations', async route => {
      // A background list refresh keeps the selected row when its page omits it.
      // Let the message poll update the row without an older list response resetting it.
      if (!freezeList) {
        const request = route.fetch().then(response => { freshList = response; });
        listRequests.add(request);
        try { await request; }
        finally { listRequests.delete(request); }
      }
      assert.equal(freshList.status(), 200);
      if (freezeList) {
        const list = await freshList.json();
        return route.fulfill({ json: { ...list, items: list.items.filter(item => item.id !== id) } });
      }
      return route.fulfill({ response: freshList });
    });
    const freezeListBeforeInsert = async () => {
      freezeList = true;
      await Promise.all(listRequests);
    };
    const rowSelector = `button.conversation-list-item[data-conversation-id="${id}"]`;
    const button = page.locator(rowSelector);
    const preview = button.locator('.conversation-list-preview');
    const waitForMessage = messageId => page.locator(`article[data-message-id="${messageId}"]`)
      .waitFor({ state: 'attached', timeout: 15_000 });
    const open = async messageId => {
      await page.goto(fixture.base + '/chat');
      // Desktop already selects the most recent conversation. Clicking it again
      // starts a second anchored read that can consume a later test message.
      await page.locator(rowSelector + '[aria-current="true"]').waitFor({ state: 'visible', timeout: 15_000 });
      await waitForMessage(messageId);
    };
    const addLiveMessage = async (direction, channel, address, content) => {
      await freezeListBeforeInsert();
      let messageId;
      const read = page.waitForResponse(async response => {
        const url = new URL(response.url());
        if (!response.ok() || decodeURIComponent(url.pathname) !== `/api/conversations/${id}/messages`) return false;
        const data = await response.json();
        if (!data.items.some(row => row.id === messageId)) return false;
        const direction = url.searchParams.get('direction');
        t.diagnostic(`${scenario} message ${messageId}: direction=${direction}, anchor=${url.searchParams.get('anchor') ?? 'none'}, limit=${url.searchParams.get('limit')}`);
        return direction === 'after';
      }, { timeout: 15_000 });
      messageId = add(direction, channel, address, content);
      await read;
      await waitForMessage(messageId);
      t.diagnostic(`${scenario} message ${messageId}: rendered preview=${JSON.stringify(await preview.textContent())}`);
      return messageId;
    };
    const screenshot = async (target, state) => {
      const directory = process.env.ZYLOS_CHAT_EVIDENCE_DIR;
      if (!directory) return;
      await mkdir(directory, { recursive: true });
      await target.screenshot({ path: path.join(directory, `${scenario}-${state}.png`), animations: 'disabled' });
    };

    await open(previousId);
    assert.equal(await preview.textContent(), previous);
    const hosted = 'Hosted external message';
    const hostedId = await addLiveMessage('in', 'openmax', 'external-group', hosted);
    const hostedPreview = scenario === 'origin-multi' ? previous : 'Received: ' + hosted;
    assert.equal(await preview.textContent(), hostedPreview, 'After the live hosted message');
    await screenshot(page, 'hosted');
    freezeList = false;
    await open(hostedId);
    assert.equal(await preview.textContent(), hostedPreview, 'After reloading with the hosted message');
    const mobilePage = await newPage({ width: 390, height: 844 }, true);
    const mobilePreview = mobilePage.locator(rowSelector).locator('.conversation-list-preview');
    const checkMobilePreview = async expected => {
      await mobilePage.goto(fixture.base + '/chat');
      await mobilePreview.waitFor({ state: 'visible', timeout: 15_000 });
      assert.equal(await mobilePreview.textContent(), expected, 'On the 390 px conversation list');
    };
    await checkMobilePreview(hostedPreview);
    await screenshot(mobilePage, 'mobile');

    if (scenario === 'mine') {
      const taskId = await addLiveMessage('in', 'openmax', 'external-group', '[Scheduled Task: reminder] Check in');
      assert.equal(await preview.textContent(), hostedPreview, 'After the live hosted task');
      freezeList = false;
      await open(taskId);
      assert.equal(await preview.textContent(), hostedPreview, 'After reloading with the hosted task');
    }

    const own = 'Owner dashboard message';
    const ownId = await addLiveMessage('in', 'dashboard', localId, own);
    assert.equal(await preview.textContent(), 'You: ' + own, 'After the live Dashboard message');
    await screenshot(page, 'owner');
    freezeList = false;
    await open(ownId);
    assert.equal(await preview.textContent(), 'You: ' + own, 'After reloading with the Dashboard message');
    await checkMobilePreview('You: ' + own);
    if (scenario === 'mine') {
      await mobilePage.route(url => url.origin === fixture.base && url.pathname === '/api/conversations', async route => {
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        const list = await response.json();
        const items = list.items.map(({ previewChannel, ...item }) => item);
        return route.fulfill({ json: { ...list, items } });
      });
      await checkMobilePreview('You: ' + own);
    }
  });
}
