import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from '../../comm-bridge/scripts/sqlite-driver.js';
import { Store } from '../src/lib/store.js';
import { C4Reader } from '../src/lib/c4-reader.js';
import { AuthGate } from '../src/lib/auth.js';

import { ChatHistory, conversationPreview, messageSearchText, quotePreview } from '../src/lib/chat/history.js';
import { messageState } from '../public/js/wb/chat-delivery-state.js';
import { ChatConversations } from '../src/lib/chat/conversations.js';
import { handleChatHistory } from '../src/lib/chat/history-routes.js';
import { sendJson } from '../src/lib/http.js';
import { migrateSchema } from '../../comm-bridge/scripts/c4-migrations.js';
import { migrateToV2 } from '../../comm-bridge/scripts/c4-migrations-v2.js';
import { migrateToV5 } from '../../comm-bridge/scripts/c4-migrations-v5.js';

const groupId = value => `g:${Buffer.from(value).toString('hex').toUpperCase()}`;

const bad = error => Number(error.statusCode ?? error.status) >= 400;

function fixture(t, withAuth = false, readSessionMode) {
  assert.ok(process.env.ZYLOS_DIR && process.env.ZYLOS_DIR !== '/home/agent/zylos');
  const temporary = fs.realpathSync(os.tmpdir());
  for (const key of ['HOME', 'ZYLOS_DIR', 'PM2_HOME']) {
    const directory = process.env[key];
    assert.ok(directory && path.isAbsolute(directory), `${key} must be explicit`);
    const canonical = fs.existsSync(directory) ? fs.realpathSync(directory)
      : path.join(fs.realpathSync(path.dirname(directory)), path.basename(directory));
    assert.ok(canonical.startsWith(path.dirname(temporary) + path.sep),
      `${key} must belong to the official runner's private root`);
  }
  const root = fs.mkdtempSync(path.join(temporary, 'chat-history-'));
  fs.mkdirSync(path.join(root, 'comm-bridge'));
  const filename = path.join(root, 'comm-bridge/c4.db');
  assert.equal(fs.realpathSync(path.dirname(filename)), path.dirname(filename));
  assert.ok(filename.startsWith(temporary + path.sep), 'C4 fixture DB must stay inside private TMPDIR');
  console.log('History case isolation:', JSON.stringify({ HOME: process.env.HOME, ZYLOS_DIR: process.env.ZYLOS_DIR,
    PM2_HOME: process.env.PM2_HOME, TMPDIR: temporary, database: filename, tmux: 'not launched' }));
  const db = new Database(filename);
  migrateSchema(db, { isNew: true });
  migrateToV2(db);
  db.prepare('INSERT INTO channel_namespaces VALUES (?,?)').run('dash-owned', 'dashboard');
  const store = withAuth ? new Store(path.join(root, 'dashboard.db')) : null;
  const reader = new C4Reader(root);
  const history = new ChatHistory({ c4Reader: reader, readSessionMode });
  const insert = db.prepare(`INSERT INTO conversations
    (id,timestamp,direction,channel,endpoint_id,session_group,content,status,delivery_action)
    VALUES (@id,@timestamp,@direction,@channel,@endpoint_id,@session_group,@content,@status,@delivery_action)`);
  const add = row => insert.run({ timestamp: '2026-01-01 12:00:00', direction: 'in', channel: 'telegram',
    endpoint_id: 'shared', session_group: 'tg:a', content: `body-${row.id}`, status: 'delivered', delivery_action: null, ...row });
  t.after(() => { reader.close(); store?.close(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, db, store, reader, history, add };
}

// "Mine" pins the Origin conversation first on its first page; the collected
// items are the ordinary conversations after it.
const ORIGIN_ID = 'g:6F726967696E';
const originAddress = { channel: 'dashboard', endpoint_id: 'origin', session_group: 'origin' };

test('message search projects displayed body text from the stored content formats', () => {
  const body = (content, direction = 'in') => messageSearchText({ id: 10, channel: 'dashboard', direction, content });
  assert.equal(body('周四开会\n[attachment:file /private/agenda.txt name="agenda.txt" 8B]'), '周四开会');
  const envelope = { version: 1, kind: 'message', messageId: 'search_message', fallbackText: 'whole-message fallback', blocks: [
    { id: 'body', type: 'markdown', schemaVersion: 1, data: { text: 'Visible reply' } },
    { id: 'file', type: 'x-zylos.file', schemaVersion: 1, fallbackText: 'attachment fallback',
      data: { attachmentId: 'private-file', nameSnapshot: 'agenda.txt' } },
  ] };
  assert.equal(body(`[C4-JSON]\n${JSON.stringify(envelope)}`, 'out'), 'Visible reply');
});
test('outbound rows sent with --attach preview and search their text and file names, not host paths', () => {
  const content = 'Report ready\n[ATTACHED: /home/u/zylos/workspace/report.pdf]\n[ATTACHED: /tmp/chart.png]';
  for (const channel of ['dashboard', 'telegram']) {
    const out = { id: 10, channel, direction: 'out', content };
    assert.equal(messageSearchText(out), 'Report ready');
    assert.equal(conversationPreview(content, { channel, direction: 'out' }), 'Report ready\n[文件] report.pdf\n[文件] chart.png');
    assert.equal(quotePreview(out, { singleLine: true }), 'Report ready （附件：report.pdf） （附件：chart.png）');
  }
  // Only a trailing run of such lines counts, and an owner's message keeps them as text.
  assert.equal(messageSearchText({ id: 10, channel: 'dashboard', direction: 'out', content: '[ATTACHED: /tmp/a]\nmore' }),
    '[ATTACHED: /tmp/a]\nmore');
  assert.equal(messageSearchText({ id: 10, channel: 'dashboard', direction: 'in', content }), content);
  assert.equal(conversationPreview(content, { channel: 'dashboard', direction: 'in' }), content);
});
const externalInbound = { channel: 'telegram', direction: 'in', external: true };
const wrappedInbound = body => `[TG GROUP:dev]\n<smart-mode>\nDecide whether to respond.\n</smart-mode>\n<current-message>\nAlice said: ${body}\n</current-message>`;

test('external inbound previews remove channel context before formatting and truncating Markdown', () => {
  const content = wrappedInbound('帮我看一下日志\n\n```sh\nprivate_command\n```')
    + ' ---- reply via: node /private/send.js';
  const expected = '帮我看一下日志\n[代码]';
  assert.equal(conversationPreview(content, externalInbound), expected);
  assert.equal(quotePreview({ ...externalInbound, content }), expected);
  assert.equal(conversationPreview(wrappedInbound('字'.repeat(161)), externalInbound), '字'.repeat(160));
});

test('external inbound previews localize original-channel media without showing storage paths', () => {
  const wrapped = wrappedInbound('看附件') + '\n[MEDIA:image]/private/photo.jpg';
  assert.equal(conversationPreview(wrapped, externalInbound), '看附件\n[媒体] 原渠道附件');
  assert.equal(conversationPreview('[MEDIA:image]/private/photo.jpg', { ...externalInbound, locale: 'en' }),
    '[Media] Original-channel attachment');
});

test('external inbound previews show current media without repeating media from context', () => {
  const context = '[TG GROUP:dev]\n<replying-to>\n[Bob]:\n[MEDIA:image]/private/reply.jpg\n</replying-to>\n'
    + '<group-context>\n[MEDIA:image]/private/history.jpg\n</group-context>\n';
  const content = context + '<current-message>\nAlice said: 收到\n[MEDIA:image]/private/current.jpg\n</current-message>\n'
    + '[MEDIA:image]/private/appended.jpg';
  const marker = '[媒体] 原渠道附件';
  assert.equal(conversationPreview(content, externalInbound), `收到\n${marker}\n${marker}`);
});

test('single-line quotes localize external media after removing the sender prefix', () => {
  const row = { channel: 'telegram', direction: 'in', content: wrappedInbound('[MEDIA:image]/private/photo.jpg') };
  assert.equal(quotePreview(row, { singleLine: true, locale: 'en' }), '[Media] Original-channel attachment');
});

test('external inbound previews are empty for channel-only text and overflow pointers', () => {
  assert.equal(conversationPreview('[TG GROUP:dev]\n<smart-mode>context</smart-mode>', externalInbound), '');
  assert.equal(conversationPreview(wrappedInbound('') + '\n[C4] Full message /private/overflow.txt', externalInbound), '');
});

test('external outbound and direct inbound previews keep leading labels', () => {
  assert.equal(conversationPreview('[进度] 已完成', { ...externalInbound, direction: 'out' }), '[进度] 已完成');
  for (const channel of ['dashboard', 'web-console']) {
    assert.equal(conversationPreview('[TODO] check', { channel, direction: 'in' }), '[TODO] check');
  }
});

test('external inbound previews keep structured fallback and attachment summary rules', () => {
  const envelope = { version: 1, kind: 'message', messageId: 'preview', fallbackText: '[TODO] check', blocks: [
    { id: 'body', type: 'markdown', schemaVersion: 1, data: { text: '[TODO] check' } },
  ] };
  assert.equal(conversationPreview(`[C4-JSON]\n${JSON.stringify(envelope)}`, externalInbound), '[TODO] check');
  const content = wrappedInbound('看附件') + '\n[attachment:file /private/agenda.txt name="agenda.txt" 8B]';
  assert.equal(conversationPreview(content, externalInbound), '看附件\n[文件] agenda.txt');
  assert.equal(quotePreview({ ...externalInbound, content }, { singleLine: true }), '看附件 （附件：agenda.txt）');
});

// Reads the conversation and message lists against the private fixture DB.
// Run for preview projection or row selection changes. No service is started.
test('history list and message rows project the external inbound body', t => {
  const { add, history } = fixture(t);
  add({ id: 1, content: wrappedInbound('帮我看一下日志') });
  assert.equal(history.list({ tab: 'external' }).items[0].preview, '帮我看一下日志');
  assert.equal(history.messages(groupId('tg:a'), { tab: 'external' }).items[0].preview, '帮我看一下日志');
});

test('historical authentication rejections retain their Dashboard delivery state', t => {
  const { add, history } = fixture(t);
  add({ id: 1, status: 'failed', delivery_action: 'auth_rejected' });
  const [row] = history.messages(groupId('tg:a'), { tab: 'external' }).items;
  assert.equal(row.deliveryState, 'auth_rejected');
  assert.equal(messageState(row), 'auth_rejected');
});

// Private fixture DB only. Run for external message attachment display changes.
test('an external outbound row sent with --attach shows unavailable name cards for its files', t => {
  const { add, history } = fixture(t);
  add({ id: 1, content: wrappedInbound('发一下报告') });
  add({ id: 2, direction: 'out', content: 'Here\n[ATTACHED: /home/u/zylos/workspace/report.pdf]' });
  const row = history.messages(groupId('tg:a'), { tab: 'external' }).items.find(item => item.id === 2);
  assert.deepEqual(row.attachments, [{ name: 'report.pdf', kind: 'file', available: false, external: true }]);
  assert.equal(row.preview.includes('/home/u/'), false);
});

// Integration: real auth, history routes, SQLite and private loopback only. Run for
// changes to what the history responses carry; no process or tmux launch.
test('HTTP history responses never carry the host paths of files sent with --attach', async t => {
  const f = fixture(t, true);
  const host = '/home/u/zylos/workspace';
  const attached = `Here\n[ATTACHED: ${host}/report.pdf]\n[ATTACHED: ${host}/chart.png]`;
  f.add({ id: 1, content: wrappedInbound('发一下报告') });
  f.add({ id: 2, direction: 'out', content: attached });
  f.add({ id: 3, direction: 'out', content: `[ATTACHED: ${host}/only.pdf]` });
  f.add({ id: 4, channel: 'dashboard', endpoint_id: 'project', session_group: 'dash-owned:project',
    direction: 'out', content: attached });
  // An owner's own message is text as typed, and a line that is not trailing is not an audit line.
  f.add({ id: 5, channel: 'dashboard', endpoint_id: 'project', session_group: 'dash-owned:project',
    direction: 'in', content: '[ATTACHED: /typed/by/owner.txt]' });
  f.add({ id: 6, channel: 'dashboard', endpoint_id: 'project', session_group: 'dash-owned:project',
    direction: 'out', content: '[ATTACHED: /not/trailing.txt]\nmore' });
  const cookie = 'attach-browser-session';
  f.store.insertSession(crypto.createHash('sha256').update(cookie).digest('hex'), Date.now());
  const config = { auth: { enabled: true, password: 'scrypt:test' }, chat: { allowRemote: false } };
  const auth = new AuthGate(config, f.store);
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    res.apiPath = url.pathname;
    if (await auth.handle(req, res, url)) return;
    if (await handleChatHistory(req, res, url, { auth, config, history: f.history })) return;
    sendJson(res, 404, { error: 'not_found' });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { clearInterval(auth._cleanupTimer); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const request = async route => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`,
      { headers: { cookie: `__Secure-zylos_dashboard_session=${cookie}` } });
    assert.equal(response.status, 200, route);
    const text = await response.text();
    assert.equal(text.includes(host), false, `${route} carries a host path`);
    return JSON.parse(text);
  };
  const external = await request('/api/conversations?tab=external');
  const mine = await request('/api/conversations?tab=mine');
  const project = mine.items.find(item => item.id !== ORIGIN_ID);
  assert.equal(mine.items.length, 2);
  const tg = await request(`/api/conversations/${external.items[0].id}/messages?tab=external`);
  assert.deepEqual(tg.items.map(item => [item.id, item.content]), [[1, wrappedInbound('发一下报告')], [2, 'Here'], [3, '']]);
  assert.deepEqual(tg.items.find(item => item.id === 2).attachments.map(item => item.name), ['report.pdf', 'chart.png']);
  const own = await request(`/api/conversations/${project.id}/messages?tab=mine`);
  assert.deepEqual(own.items.map(item => [item.id, item.content]),
    [[4, 'Here'], [5, '[ATTACHED: /typed/by/owner.txt]'], [6, '[ATTACHED: /not/trailing.txt]\nmore']]);
  const found = await request(`/api/conversations/${project.id}/messages?tab=mine&q=here`);
  assert.deepEqual(found.items.map(item => [item.id, item.content]), [[4, 'Here']]);
  // The audit lines stay in C4.
  assert.equal(f.db.prepare('SELECT content FROM conversations WHERE id=4').pluck().get(), attached);
});

// Exercises the timeline row contract against private SQLite fixtures. Run for
// changes to external message projection or timeline serialization. No service is started.
test('history preserves content and exposes displayContent only for unwrapped external inbound rows', t => {
  const { add, history } = fixture(t, false, () => 'multi');
  const wrapped = wrappedInbound('Plain words') + '\n[MEDIA:file]/private/current';
  const { text: openMaxQuote } = JSON.parse(fs.readFileSync(new URL(
    '../../comm-bridge/scripts/__tests__/fixtures/openmax-quotes.json', import.meta.url), 'utf8'));
  const rows = [
    { id: 1, content: wrapped },
    { ...originAddress, id: 2, content: wrapped },
    { id: 3, direction: 'out', content: wrapped },
    { id: 4, channel: 'web-console', content: wrapped },
    { id: 5, content: 'Unwrapped external text' },
    { id: 6, channel: 'internal', endpoint_id: 'origin', content: wrapped },
    { id: 7, content: '[TG DM]\n~~~xml\n' + wrappedInbound('Example').split('\n').slice(1).join('\n') + '\n~~~' },
    { id: 8, channel: 'openmax', content: openMaxQuote },
  ];
  for (const row of rows) add({ ...row, session_group: 'origin' });
  const { items } = history.messages(ORIGIN_ID, { locale: 'en' });
  assert.equal(items.length, rows.length);
  for (const item of items) {
    assert.equal(item.content, rows.find(row => row.id === item.id).content);
    if (item.id === 1) assert.equal(item.displayContent, 'Plain words\n\n[MEDIA:file]/private/current');
    else if (item.id === 8) assert.match(item.displayContent, /^\*\*Quote 1\*\*$/m);
    else assert.equal(Object.hasOwn(item, 'displayContent'), false);
  }
});

function collect(history, tab, limit = 2, expectedCount) {
  const items = [];
  let cursor;
  for (let batch = 0; batch < 100; batch++) {
    const page = history.list({ tab, limit, cursor });
    assert.ok(page.items.filter(row => !row.origin && !Number.isInteger(row.pinOrder)).length <= limit);
    if (tab === 'mine' && batch === 0) assert.equal(page.items[0]?.id, ORIGIN_ID);
    items.push(...(tab === 'mine' && batch === 0 ? page.items.slice(1) : page.items));
    if (expectedCount !== undefined && items.length === expectedCount) {
      assert.ok(page.items.length > 0);
      assert.equal(page.nextCursor, null, 'Last nonempty page must not advertise another page');
    }
    if (!page.nextCursor) {
      if (expectedCount !== undefined) assert.equal(items.length, expectedCount);
      return items;
    }
    assert.notEqual(page.nextCursor, cursor);
    cursor = page.nextCursor;
  }
  assert.fail('Pagination did not terminate');
}

// Boundary: actual history queries against a private C4 database. Run for quote
// metadata/range/preview changes; no runtime, tmux, PM2 or network is launched.

// Real history projections in a private database. Run when nested quote
// previews or internal metadata change; unrelated frontend work may skip.

// Real history/list projections and private SQLite. Run for quote eligibility
// changes; UI styling may skip. No runtime, socket or child is started.

test('an internal-only session group is an external conversation', t => {
  const { add, db, history, store } = fixture(t, true);
  history.conversations = new ChatConversations({ store });
  const group = 'computer-remote';
  const peer = 'tg:dispatcher';
  const latestTime = '2026-01-01 12:01:00';
  const relay = { channel: 'internal', endpoint_id: peer, session_group: group };
  add({ ...relay, id: 1, direction: 'out', content: 'Work completed' });
  add({ ...relay, id: 2, timestamp: latestTime, content: `[internal] ${peer} said: Thanks` });

  const id = groupId(group);
  const stamp = db.prepare('SELECT julianday(?)').pluck().get(latestTime);
  const { items } = history.list({ tab: 'external' });
  assert.deepEqual(items.map(row => [row.id, row.stamp, row.preview, row.previewDirection]),
    [[id, stamp, 'Thanks', 'in']]);
  assert.deepEqual(history.messages(id, { tab: 'external' }).items.map(row => [row.direction, row.internal.content]),
    [['out', 'Work completed'], ['in', 'Thanks']]);
  assert.deepEqual(history.replacePins([id], 'external'), [id]);
  assert.equal(history.list({ tab: 'external' }).items[0].pinOrder, 0);

  add({ channel: 'internal', endpoint_id: group, session_group: peer, direction: 'out', id: 3, content: 'Thanks' });
  const [reply] = history.messages(groupId(peer), { tab: 'external' }).items;
  assert.deepEqual([reply.internal.peerExists, reply.internal.peerChannel], [true, null]);
});

test('multi-session Mine shows internal-only conversations without a preview or unread replies', t => {
  const { add, history, store } = fixture(t, true, () => 'multi');
  history.conversations = new ChatConversations({ store });
  const group = 'dash-owned:x';
  const id = groupId(group);
  const sender = 'dash-owned:sender';
  const ordinaryTime = '2026-01-01 12:00:00';
  add({ id: 1, channel: 'dashboard', endpoint_id: 'sender', session_group: sender,
    timestamp: ordinaryTime, content: 'Earlier ordinary message' });
  add({ id: 2, channel: 'internal', direction: 'out', endpoint_id: group, session_group: sender,
    timestamp: '2026-01-01 12:01:00', content: 'Brief' });
  add({ id: 3, channel: 'internal', direction: 'in', endpoint_id: sender, session_group: group,
    timestamp: '2026-01-01 12:01:00', content: `[internal] Yourself, from your "${sender}" session group, said: Brief` });

  assert.deepEqual(history.messages(id).items.map(row => [row.id, row.internal.content]), [[3, 'Brief']]);
  const { items, summary } = history.list({ includeSummary: true });
  assert.deepEqual(items.map(item => item.id), [ORIGIN_ID, id, groupId(sender)]);
  const row = items.find(item => item.id === id);
  assert.ok(row);
  assert.deepEqual([row.channel, row.endpoint_id, row.preview, row.previewDirection, row.previewChannel, row.unreadCount],
    ['dashboard', 'x', '', null, null, 0]);
  assert.deepEqual(summary, {
    latest: { at: '2026-01-01T12:00:00.000Z', title: 'sender', preview: 'Earlier ordinary message' },
    unread_conversations: 0,
  });
  assert.deepEqual(history.replacePins([id]), [id]);
  assert.equal(history.list().items.find(item => item.id === id).pinOrder, 0);
  const peer = () => history.messages(groupId(sender)).items.find(item => item.id === 2).internal;
  assert.deepEqual([peer().peerExists, peer().peerChannel], [true, 'dashboard']);

  assert.throws(() => history.messages(id, { tab: 'external' }), { code: 'chat_conversation_not_found', statusCode: 404 });
  assert.throws(() => history.replacePins([id], 'external'), { code: 'invalid_chat_pin' });
  assert.ok(!history.list({ tab: 'external' }).items.some(item => item.id === id));

  history.readSessionMode = () => 'single';
  assert.throws(() => history.messages(id), { code: 'chat_conversation_not_found', statusCode: 404 });
  assert.throws(() => history.replacePins([id]), { code: 'invalid_chat_pin' });
  assert.ok(!history.list().items.some(item => item.id === id));
  assert.deepEqual([peer().peerExists, peer().peerChannel], [false, null]);

  history.readSessionMode = () => 'multi';
  add({ id: 4, channel: 'dashboard', endpoint_id: 'x', session_group: group,
    timestamp: '2026-01-01 12:02:00', content: 'First owner message' });
  assert.deepEqual(history.messages(id).items.map(item => item.id), [3, 4]);
  const ordinaryRow = history.list().items.find(item => item.id === id);
  assert.deepEqual([ordinaryRow.preview, ordinaryRow.previewDirection, ordinaryRow.previewChannel, ordinaryRow.unreadCount],
    ['First owner message', 'in', 'dashboard', 0]);
});

test('multi-session Mine excludes missing groups and groups with only system traffic', t => {
  const { add, history, store } = fixture(t, true, () => 'multi');
  history.conversations = new ChatConversations({ store });
  for (const [index, channel] of ['system', 'scheduler', 'control'].entries()) {
    const group = `dash-owned:${channel}-only`;
    add({ id: index + 1, channel, session_group: group });
    assert.throws(() => history.messages(groupId(group)), { code: 'chat_conversation_not_found', statusCode: 404 });
  }
  assert.throws(() => history.messages(groupId('dash-owned:missing')), { code: 'chat_conversation_not_found', statusCode: 404 });
  assert.deepEqual(history.list().items.map(row => row.id), [ORIGIN_ID]);
});

test('mine requires the Dashboard namespace binding and exact local endpoint routing', t => {
  const f = fixture(t);
  f.db.prepare('INSERT INTO channel_namespaces VALUES (?,?)').run('other-owned', 'another-component');
  f.add({ id: 1, channel: 'dashboard', endpoint_id: 'a', session_group: 'dash-owned:a' });
  f.add({ id: 2, channel: 'dashboard', endpoint_id: 'b', session_group: 'dash-owned:b' });
  f.add({ id: 3, channel: 'dashboard', endpoint_id: 'wrong', session_group: 'dash-owned:a', content: 'HIDDEN' });
  f.add({ id: 4, channel: 'telegram', endpoint_id: 'a', session_group: 'dash-owned:a', direction: 'out', content: 'HIDDEN' });
  f.add({ id: 5, channel: 'dashboard', endpoint_id: 'foreign', session_group: 'wrong:foreign' });
  f.add({ id: 6, channel: 'dashboard', endpoint_id: 'foreign', session_group: 'other-owned:foreign' });
  const items = collect(f.history, 'mine', 1, 2);
  assert.equal(items.length, 2);
  assert.equal(items[0].endpoint_id, 'a'); assert.equal(items[0].draft, false);
  assert.equal(items[1].endpoint_id, 'b'); assert.equal(items[1].draft, false);
  assert.deepEqual(f.history.messages(items[0].id, { tab: 'mine' }).items.map(row => row.id), [1]);
  assert.equal(items[0].display_name, 'a');
  assert.equal(f.history.list({ tab: 'external' }).items.length, 0, 'External excludes Dashboard-owned groups even with a non-Dashboard row');
  assert.throws(() => f.history.messages(groupId('other-owned:foreign'), { tab: 'mine' }), bad);
  f.db.prepare("DELETE FROM channel_namespaces WHERE component_name='dashboard'").run();
  assert.deepEqual(f.history.list({ tab: 'mine' }).items.map(item => item.id), [ORIGIN_ID]);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM channel_namespaces WHERE component_name='dashboard'").get().n, 0);
});

// Real indexed C4 list and preview reads in the private fixture. Run when
// conversation activity, membership or previews change. No live runtime/HTTP.

// Real Dashboard name/pin data and private C4. Run for list search, pin or
// keyset scope changes. The same isolated fixture owns both databases.

test('pinned Mine conversations follow activity time after Origin', t => {
  const { add, history, store } = fixture(t, true, () => 'multi');
  history.conversations = new ChatConversations({ store });
  const a = { channel: 'dashboard', endpoint_id: 'a', session_group: 'dash-owned:a' };
  const b = { channel: 'dashboard', endpoint_id: 'b', session_group: 'dash-owned:b' };
  const aId = groupId(a.session_group);
  const bId = groupId(b.session_group);
  const ordinaryId = groupId('dash-owned:ordinary');
  add({ ...originAddress, id: 1 });
  add({ ...a, id: 2, timestamp: '2026-01-01 12:01:00' });
  history.replacePins([aId]);
  add({ ...b, id: 3, timestamp: '2026-01-01 12:02:00' });
  history.replacePins([aId, bId]);
  add({ id: 4, channel: 'dashboard', endpoint_id: 'ordinary', session_group: 'dash-owned:ordinary',
    timestamp: '2026-01-01 12:05:00' });

  const firstPageIds = () => history.list({ limit: 1 }).items.map(row => row.id);
  const before = firstPageIds();
  add({ ...a, id: 5, timestamp: '2026-01-01 12:03:00' });
  assert.deepEqual(firstPageIds(), [ORIGIN_ID, aId, bId, ordinaryId]);
  assert.deepEqual(before, [ORIGIN_ID, bId, aId, ordinaryId]);
});

test('Dashboard history quotes replies to earlier owner messages', t => {
  const { add, history } = fixture(t);
  const dialog = { channel: 'dashboard', endpoint_id: 'a', session_group: 'dash-owned:a' };
  add({ ...dialog, id: 1, content: 'First question' });
  add({ ...dialog, id: 2, content: 'Latest question' });
  add({ ...dialog, id: 3, direction: 'out', endpoint_id: 'a|msg:1', content: 'Earlier reply' });
  add({ ...dialog, id: 4, endpoint_id: 'b', session_group: 'dash-owned:b', content: 'Unrelated question' });
  add({ ...dialog, id: 5, direction: 'out', endpoint_id: 'a|msg:2', content: 'Latest reply' });
  const id = groupId(dialog.session_group);
  const { items, unreadCount } = history.messages(id, { anchor: 'read' });
  const earlier = items.find(row => row.id === 3);
  const latest = items.find(row => row.id === 5);
  assert.deepEqual(earlier.quote, { id: 1, direction: 'in', internal: false,
    timestamp: '2026-01-01 12:00:00', preview: 'First question', available: true });
  assert.equal(latest.quote, undefined);
  assert.equal(unreadCount, 2);
  const summary = history.list().items.find(row => row.id === id);
  assert.equal(summary.preview, 'Latest reply');
  assert.equal(summary.endpoint_id, 'a');
});

test('Mine list and read anchor report the same unread count', t => {
  const { add, history, store } = fixture(t, true);
  history.conversations = new ChatConversations({ store });
  const dialog = { channel: 'dashboard', endpoint_id: 'a', session_group: 'dash-owned:a' };
  const id = groupId(dialog.session_group);
  add({ ...dialog, id: 1, direction: 'out' });
  history.markRead(id, 1);
  add({ ...dialog, id: 2, direction: 'out' });
  add({ ...dialog, id: 3, channel: 'internal', direction: 'out', endpoint_id: 'dash-owned:b' });
  add({ ...dialog, id: 4, channel: 'internal', direction: 'in', endpoint_id: 'dash-owned:b' });
  add({ ...dialog, id: 5, direction: 'out' });
  add({ ...dialog, id: 6 });

  const { items, summary } = history.list({ includeSummary: true });
  const row = items.find(item => item.id === id);
  const anchor = history.messages(id, { anchor: 'read' });
  assert.equal(row.unreadCount, 2);
  assert.equal(row.unreadCount, anchor.unreadCount);
  assert.equal(row.unread, true);
  assert.equal(summary.unread_conversations, 1);
});

// These cases exercise the conversation list and Fleet data against private
// SQLite fixtures. Run for changes to address scope, timestamps or unread counts.
test('multi-session Origin uses its own address for the list and the whole group for history', t => {
  const { add, db, history } = fixture(t, false, () => 'multi');
  const originTime = '2026-01-01 12:01:00';
  add({ ...originAddress, id: 1, timestamp: '2026-01-01 12:00:00', content: 'Origin question' });
  add({ ...originAddress, id: 2, direction: 'out', timestamp: originTime, content: 'Origin reply' });
  add({ id: 3, channel: 'openmax', session_group: 'origin', timestamp: '2026-01-01 12:05:00', content: 'External activity' });

  const stamp = db.prepare('SELECT julianday(?)').pluck().get(originTime);
  const { items: [origin] } = history.list();
  assert.deepEqual([origin.preview, origin.previewDirection, origin.previewChannel, origin.stamp],
    ['Origin reply', 'out', 'dashboard', stamp]);

  const timeline = history.messages(ORIGIN_ID).items;
  assert.equal(timeline.find(row => row.id === 3)?.content, 'External activity');
  const update = history.chatChangeSnapshot({ conversationId: ORIGIN_ID }, { afterId: 2 });
  assert.equal(update.listChanged, false);
  assert.equal(update.latestId, 3);
});

test('multi-session Dashboard history follows the recorded group across hosting changes', t => {
  const { add, db, history } = fixture(t, false, () => 'multi');
  const target = 'dash-owned:a';
  const source = 'even-ai:glasses';
  const hosted = { channel: 'even-ai', endpoint_id: 'glasses' };
  migrateToV5(db);
  db.prepare('INSERT INTO session_hosts VALUES (?,?,?,?)').run(source, target, 'origin', 1);
  add({ id: 1, ...hosted, session_group: source });
  add({ id: 2, channel: 'dashboard', endpoint_id: 'a', session_group: target });
  add({ id: 3, ...hosted, session_group: target });
  add({ id: 4, ...hosted, session_group: target, direction: 'out' });

  const timeline = () => history.messages(groupId(target)).items.map(
    row => [row.id, row.channel, row.endpoint_id, row.direction]);
  const expected = [[2, 'dashboard', 'a', 'in'], [3, 'even-ai', 'glasses', 'in'], [4, 'even-ai', 'glasses', 'out']];
  assert.deepEqual(timeline(), expected);
  db.prepare('DELETE FROM session_hosts WHERE source_group=?').run(source);
  assert.deepEqual(timeline(), expected);
});

test('multi-session Mine list includes hosted activity and keeps its preview and unread exclusions', t => {
  const { add, db, history } = fixture(t, false, () => 'multi');
  const dialog = { channel: 'dashboard', endpoint_id: 'a', session_group: 'dash-owned:a' };
  const id = groupId(dialog.session_group);
  const hosted = { ...dialog, channel: 'even-ai', endpoint_id: 'glasses' };
  const receivedAt = '2026-01-01 12:03:00';
  const scheduledAt = '2026-01-01 12:04:00';
  add({ ...dialog, id: 1 });
  add({ ...dialog, id: 2, channel: 'internal', endpoint_id: 'tg:a' });
  add({ ...hosted, id: 3, timestamp: receivedAt, content: 'Hosted question' });

  const listRow = () => history.list().items.find(row => row.id === id);
  const stamp = db.prepare('SELECT julianday(?)').pluck();
  const row = listRow();
  assert.deepEqual([row.channel, row.endpoint_id, row.preview, row.previewChannel, row.stamp, row.unreadCount],
    ['dashboard', 'a', 'Hosted question', 'even-ai', stamp.get(receivedAt), 0]);
  const update = history.chatChangeSnapshot({ conversationId: id }, { afterId: 2 });
  assert.equal(update.listChanged, true);
  assert.equal(update.latestId, 3);

  add({ ...hosted, id: 4, timestamp: scheduledAt, content: '[Scheduled Task: reminder] Check in' });
  const after = listRow();
  assert.deepEqual([after.preview, after.stamp, after.unreadCount], ['Hosted question', stamp.get(scheduledAt), 0]);
});

for (const [name, mode, address] of [
  ['ordinary Mine conversation', 'multi', { ...originAddress, endpoint_id: 'a', session_group: 'dash-owned:a' }],
  ['multi-session Origin', 'multi', originAddress],
  ['single-session Origin', 'single', originAddress],
]) {
  test(`${name} counts only its own outgoing Dashboard replies`, t => {
    const { add, history, store } = fixture(t, true, () => mode);
    history.conversations = new ChatConversations({ store });
    const id = groupId(address.session_group);
    add({ ...address, id: 1, direction: 'out' });
    history.markRead(id, 1);
    add({ ...address, id: 2 });
    add({ ...address, id: 3, channel: 'openmax' });
    add({ ...address, id: 4, channel: 'openmax', direction: 'out' });
    add({ ...address, id: 5, endpoint_id: 'hosted-dashboard|msg:2', direction: 'out' });
    add({ ...address, id: 6, channel: 'internal', endpoint_id: 'tg:a', direction: 'out' });

    const assertUnread = count => {
      const { items, summary } = history.list({ includeSummary: true });
      const row = items.find(item => item.id === id);
      const anchor = history.messages(id, { anchor: 'read' });
      assert.deepEqual(anchor.items.slice(0, 6).map(item => item.id), [1, 2, 3, 4, 5, 6]);
      assert.equal(row.unreadCount, count, 'Mine list');
      assert.equal(row.unread, count > 0, 'Mine list unread flag');
      assert.equal(summary.unread_conversations, count, 'included Mine summary');
      assert.equal(history.mineSummary().unread_conversations, count, 'standalone Mine summary');
      assert.equal(anchor.unreadCount, count, 'read anchor');
      assert.equal(history.messages(id, { anchor: 5 }).unreadCount, count, 'numeric anchor');
    };
    assertUnread(0);
    add({ ...address, id: 7, direction: 'out',
      endpoint_id: name === 'ordinary Mine conversation' ? 'a|msg:2' : address.endpoint_id });
    assertUnread(1);
    history.markRead(id, 7);
    assertUnread(0);
  });
}

test('the Mine summary ranks the latest message from each eligible address', t => {
  const { add, history } = fixture(t, false, () => 'multi');
  add({ ...originAddress, id: 1, direction: 'out', content: 'Origin reply' });
  add({ id: 2, channel: 'openmax', session_group: 'origin', timestamp: '2026-01-01 12:02:00' });
  const originLatest = { at: '2026-01-01T12:00:00.000Z', title: 'Origin', preview: 'Origin reply' };
  assert.deepEqual(history.list({ includeSummary: true }).summary.latest, originLatest);
  assert.deepEqual(history.mineSummary().latest, originLatest);

  add({ id: 3, channel: 'dashboard', endpoint_id: 'a', session_group: 'dash-owned:a',
    timestamp: '2026-01-01 12:01:00', content: 'Local question' });
  const dialogLatest = { at: '2026-01-01T12:01:00.000Z', title: 'a', preview: 'Local question' };
  assert.deepEqual(history.list({ includeSummary: true }).summary.latest, dialogLatest);
  assert.deepEqual(history.mineSummary().latest, dialogLatest);
});

test('single-session and unreadable mode retain the Origin aggregate', t => {
  let mode = 'single';
  const { add, db, history } = fixture(t, false, () => mode);
  add({ ...originAddress, id: 1, direction: 'out' });
  add({ ...originAddress, id: 2, direction: 'out', endpoint_id: 'another-conversation' });
  const externalTime = '2026-01-01 12:01:00';
  add({ id: 3, channel: 'telegram', session_group: 'origin', timestamp: externalTime, content: 'External activity' });
  const stamp = db.prepare('SELECT julianday(?)').pluck().get(externalTime);
  for (mode of ['single', 'unreadable']) {
    const { items: [origin], summary } = history.list({ includeSummary: true });
    assert.deepEqual([origin.preview, origin.previewDirection, origin.previewChannel, origin.stamp, origin.unreadCount, origin.unread],
      ['External activity', 'in', 'telegram', stamp, 1, true]);
    assert.equal(summary.latest.preview, 'External activity');
  }
});

test('message pages use C4 ids across gaps and later polling never crosses groups', t => {
  const f = fixture(t);
  for (const id of [1, 5, 12, 20, 41]) f.add({ id });
  f.add({ id: 40, session_group: 'tg:b' });
  const item = f.history.list({ tab: 'external' }).items.find(item => item.session_group === 'tg:a');
  const latest = f.history.messages(item.id, { tab: 'external', limit: 2 });
  assert.deepEqual(latest.items.map(row => row.id), [20, 41]);
  const older = f.history.messages(item.id, { tab: 'external', limit: 2, cursor: latest.nextCursor });
  assert.deepEqual(older.items.map(row => row.id), [5, 12]);
  const first = f.history.messages(item.id, { tab: 'external', limit: 2, cursor: older.nextCursor });
  assert.deepEqual(first.items.map(row => row.id), [1]); assert.ok(!first.nextCursor);
  let after = latest.afterCursor;
  f.add({ id: 50 }); f.add({ id: 52 }); f.add({ id: 54 });
  const increment = f.history.messages(item.id, { tab: 'external', direction: 'after', limit: 2, cursor: after });
  assert.deepEqual(increment.items.map(row => row.id), [50, 52]);
  assert.ok(increment.nextCursor);
  const tail = f.history.messages(item.id, { tab: 'external', direction: 'after', limit: 2, cursor: increment.nextCursor });
  assert.deepEqual(tail.items.map(row => row.id), [54]); assert.ok(!tail.nextCursor);
  after = tail.afterCursor;
  const empty = f.history.messages(item.id, { tab: 'external', direction: 'after', cursor: after });
  assert.deepEqual(empty.items, []); assert.ok(!empty.nextCursor);
  const emptyAgain = f.history.messages(item.id, { tab: 'external', direction: 'after', cursor: empty.afterCursor });
  assert.deepEqual(emptyAgain.items, []); assert.equal(emptyAgain.nextCursor, null);
  f.add({ id: 60 });
  const newMessage = f.history.messages(item.id, { tab: 'external', direction: 'after', cursor: emptyAgain.afterCursor });
  assert.deepEqual(newMessage.items.map(row => row.id), [60]);
});

// Integration: real auth, history routes, SQLite and private loopback only.
// Run for history scope/routes/auth changes; skip for styles or text changes.
// Uses runner-isolated HOME/ZYLOS_DIR/PM2_HOME/TMPDIR, no process or tmux launch.
test('HTTP history routes enforce access before reading and reject ambiguous query parameters', async t => {
  const f = fixture(t, true);
  f.add({ id: 1, content: 'PRIVATE_HISTORY' }); f.add({ id: 3 });
  const hash = value => crypto.createHash('sha256').update(value).digest('hex');
  const cookie = 'history-browser-session';
  f.store.insertSession(hash(cookie), Date.now());
  const tokens = {
    read: `zylos_st_${'a'.repeat(64)}`,
    admin: `zylos_st_${'b'.repeat(64)}`,
    'conversations.read': `zylos_st_${'c'.repeat(64)}`,
  };
  for (const scope of Object.keys(tokens)) {
    const key = f.store.insertApiKey({ name: scope, keyHash: 'unused', scope });
    f.store.insertApiSession({ tokenHash: hash(tokens[scope]), apiKeyId: key.lastInsertRowid, scope,
      createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
  }
  const config = { auth: { enabled: true, password: 'scrypt:test' }, chat: { allowRemote: false } };
  const auth = new AuthGate(config, f.store);
  let reads = 0;
  const open = f.history._db.bind(f.history);
  f.history._db = (...args) => { reads++; return open(...args); };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    res.apiPath = url.pathname;
    if (await auth.handle(req, res, url)) return;
    if (await handleChatHistory(req, res, url, { auth, config, history: f.history })) return;
    sendJson(res, 404, { error: 'not_found' });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { clearInterval(auth._cleanupTimer); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const observations = [];
  const request = async (route, identity = 'cookie', locale) => {
    const headers = identity === 'cookie' ? { cookie: `__Secure-zylos_dashboard_session=${cookie}` } :
      tokens[identity] ? { authorization: `Bearer ${tokens[identity]}` } : {};
    if (locale !== undefined) headers['X-Zylos-Locale'] = locale;
    const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, { headers });
    const result = { status: response.status, body: await response.json() };
    observations.push({ method: 'GET', route, identity, ...result, fixtureBoundary: 'Real AuthGate, ChatHistory, C4Reader and isolated SQLite databases; message/group fixtures.' });
    return result;
  };
  const id = f.history.list({ tab: 'external' }).items[0].id;
  const routes = ['/api/conversations?tab=external', `/api/conversations/${id}/messages?tab=external`,
    `/api/conversations/${id}/status?tab=external&ids=1`];
  for (const allow of [false, true]) {
    config.chat.allowRemote = allow;
    for (const route of routes) for (const identity of ['none', 'read', 'admin', 'cookie']) {
      const before = reads;
      const response = await request(route, identity);
      const permitted = identity === 'cookie' || identity === 'admin' && allow;
      assert.equal(response.status, permitted ? 200 : identity === 'none' ? 401 : 403);
      if (!permitted) { assert.equal(reads, before); assert.ok(!JSON.stringify(response.body).includes('PRIVATE_HISTORY')); }
      else assert.ok(reads > before);
    }
  }
  f.add({ id: 4, channel: 'dashboard', endpoint_id: 'project', session_group: 'dash-owned:project',
    direction: 'out', timestamp: '2026-01-01 12:00:01', content: '**Agent reply**' });
  const mine = '/api/conversations?tab=mine';
  const adminList = await request(mine, 'admin');
  assert.equal(adminList.status, 200);
  assert.deepEqual(adminList.body.summary, {
    latest: { at: '2026-01-01T12:00:01.000Z', title: 'project', preview: 'Agent reply' },
    unread_conversations: 1,
  });
  const customList = await request(mine, 'conversations.read');
  assert.equal(customList.status, 200);
  assert.equal(Object.hasOwn(customList.body, 'summary'), false);

  f.db.prepare('UPDATE conversations SET content=? WHERE id=3').run('**Result**\n\n```js\nsecret()\n```');
  for (const locale of ['zh', 'en']) {
    const expected = 'Result\n' + (locale === 'en' ? '[Code]' : '[代码]');
    assert.equal((await request('/api/conversations?tab=external', 'cookie', locale)).body.items[0].preview, expected);
    const messages = await request(`/api/conversations/${id}/messages?tab=external`, 'cookie', locale);
    assert.equal(messages.body.items.find(row => row.id === 3).preview, expected);
  }
  assert.equal((await request('/api/conversations?tab=external', 'cookie', 'fr')).body.items[0].preview, 'Result\n[代码]');
  for (const [param, query] of [
    ['offset', 'offset=1'], ['anchor', 'anchor=x'], ['tab', 'tab=unknown'], ['limit', 'limit=101'],
    ['tab', 'tab=external&tab=mine'], ['locale', 'locale=fr'], ['q', `q=${'x'.repeat(65)}`],
  ]) {
    const response = await request(`/api/conversations?${query}`);
    assert.equal(response.status, 400);
    assert.deepEqual([response.body.error.code, response.body.error.param], ['invalid_parameter', param]);
  }
  const staleCursor = await request('/api/conversations?cursor=garbage');
  assert.equal(staleCursor.status, 400);
  assert.equal(staleCursor.body.error.code, 'invalid_cursor');
  assert.equal((await request('/api/chat/conversations')).status, 404);
  for (const suffix of ['tab=external&ids=1&ids=3', 'tab=external&ids=1,1', 'tab=external&ids=1x', 'tab=external&ids=', 'tab=external&ids=999'])
    assert.ok((await request(`/api/conversations/${id}/status?${suffix}`)).status >= 400);
  assert.equal((await request('/api/conversations/%E0%A4%A/messages?tab=external')).status, 400);
  if (process.env.DASHBOARD_CHAT_HISTORY_EVIDENCE) {
    fs.mkdirSync(path.dirname(process.env.DASHBOARD_CHAT_HISTORY_EVIDENCE), { recursive: true });
    fs.writeFileSync(process.env.DASHBOARD_CHAT_HISTORY_EVIDENCE, JSON.stringify(observations, null, 2));
  }
});

// The conversation list and message routes report the instance time zone through the schedule page's reader (the real
// scheduler tz.js on a temporary installation's .env); message times and daily charts are shown in it. The status
// route does not carry it.
// Integration. Isolation: HOME, PM2_HOME and TMPDIR are isolated by the test runner; this test uses a private c4.db
// from fixture(), a temporary installation from scheduleEnv whose .env is the only one read, and points the process's
// ZYLOS_DIR there for this test only (restored in teardown); both roots are removed in teardown. Run when the chat
// history routes, the schedule time zone reader or scheduler tz.js changes; changes limited to page drawing may skip it.

// Integration: real read-only C4 SQLite and Dashboard display-name storage.
// Run for internal history/scope/attachment projection changes; rendering-only
// changes may skip. Official runner owns HOME/ZYLOS_DIR/PM2_HOME/short TMPDIR;
// fixture() owns private DBs and removes them at teardown, with no child/tmux.

// Real SQLite/history projection under the official runner's isolated paths.
// Run for received-prefix changes; skip for layout-only work. fixture() owns
// the private DB and closes/removes it; no HTTP, model, PM2 or tmux launch.

// Same runner/private database lifecycle as above. Run for internal pagination,
// prefix or recheck changes; skip for layout-only work. No network/process/tmux.

// Real history API projection and private SQLite, no service/runtime starts.
// Run for shared quote previews; skip unrelated browser or transport changes.
