import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Store } from '../src/lib/store.js';
import { AuthGate } from '../src/lib/auth.js';
import { ChatConversations } from '../src/lib/chat/conversations.js';
import { handleChatConversations } from '../src/lib/chat/write-routes.js';
import { sendJson } from '../src/lib/http.js';

// Actual route/AuthGate/Store on an ephemeral loopback server and private DB.
// The sender spy isolates HTTP authorization and body routing from Core receive,
// which chat-conversations.test.js exercises with two real private databases.
// Run for write-route/auth/body/rename changes; unrelated UI may skip. Teardown
// owns the listener, auth timer and DB; no Core, tmux, PM2 or external network.
async function fixture(t, { sendError } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-write-http-'));
  const store = new Store(path.join(root, 'dashboard.db'));
  const digest = value => crypto.createHash('sha256').update(value).digest('hex');
  const cookie = 'private-route-cookie';
  const tokens = { read: `zylos_st_${'a'.repeat(64)}`, admin: `zylos_st_${'b'.repeat(64)}`,
    send: `zylos_st_${'c'.repeat(64)}`, configured: `zylos_st_${'d'.repeat(64)}` };
  const authStore = {
    getSession: hash => hash === digest(cookie) ? { created_at: Date.now(), last_activity_at: Date.now() } : null,
    touchSession() {}, deleteSession() {}, cleanupSessions() {}, cleanupExpiredApiSessions() {},
    getApiSession(hash) {
      const scope = Object.keys(tokens).find(scope => hash === digest(tokens[scope]));
      const keyScope = { send: 'conversations.send', configured: 'conversations.send,groups.settings' }[scope] ?? scope;
      return scope ? { api_key_id: scope, scope: keyScope, key_scope: keyScope, expires_at: Date.now() + 60000 } : null;
    },
  };
  const config = { auth: { enabled: true, password: 'scrypt:fixture' }, chat: { allowRemote: false } };
  const auth = new AuthGate(config, authStore);
  const conversations = new ChatConversations({ store });
  let mode = 'multi', calls = 0;
  const sender = {
    async resolve(id) {
      if (!id.startsWith('d:')) throw Object.assign(new Error('chat_conversation_forbidden'), { statusCode: 403 });
      return conversations.get(id.slice(2));
    },
    async reconcile(id) { const row = await this.resolve(id); return { localId: row.localId, stored: false }; },
    async send(id, body, { authorize }) {
      const row = await this.resolve(id);
      const denied = authorize({ ...row, namespace: 'owned' });
      if (denied) throw Object.assign(new Error(denied.error), { code: denied.error, statusCode: denied.status });
      if (body.content === 'conflicting') throw Object.assign(new Error('chat_conversation_started'), {
        code: 'chat_conversation_started', statusCode: 409, conversationId: 'g:6F776E65643A6C6F63616C', preserveInput: true,
      });
      if (sendError) throw sendError;
      calls++;
      return { localId: row.localId, content: body.content,
        ...(Object.hasOwn(body, 'quote') ? { quote: body.quote } : {}) };
    },
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (await auth.handle(req, res, url)) return;
    if (await handleChatConversations(req, res, url, { auth, config, conversations, sender, readMode: () => mode })) return;
    sendJson(res, 404, { error: 'not_found' });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    clearInterval(auth._cleanupTimer); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve)); store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  async function request(pathname, { method = 'POST', body = {}, identity = 'cookie', origin = base } = {}) {
    const headers = { 'content-type': 'application/json' };
    if (origin !== null) headers.origin = origin;
    if (identity === 'cookie') headers.cookie = `__Secure-zylos_dashboard_session=${cookie}`;
    else if (tokens[identity]) headers.authorization = `Bearer ${tokens[identity]}`;
    const response = await fetch(base + pathname, { method, headers,
      ...(['GET', 'HEAD'].includes(method) ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  }
  return { request, conversations, config, calls: () => calls, setMode: value => { mode = value; } };
}

test('draft create, open and rename use the registered record and reject caller routing fields', async t => {
  const f = await fixture(t);
  const created = await f.request('/api/conversations/drafts', { body: { displayName: 'First name' } });
  assert.equal(created.status, 201);
  const row = created.body.conversation, route = `/api/conversations/${encodeURIComponent(row.id)}`;
  assert.equal((await f.request(route, { method: 'GET' })).body.conversation.localId, row.localId);
  assert.equal((await f.request(route, { method: 'PATCH', body: { displayName: 'Renamed' } })).body.conversation.displayName, 'Renamed');
  for (const field of ['channel', 'endpoint', 'endpoint_id', 'group', 'groupName', 'targetGroup', 'namespace', 'localId']) {
    assert.equal((await f.request(route + '/send', { body: { content: 'hello', [field]: 'forged' } })).status, 400);
  }
  assert.equal((await f.request(route + '/send', { body: { content: 'hello', retry: 'true' } })).status, 400);
  assert.equal(f.calls(), 0);
  assert.equal((await f.request(route + '/send', { body: { content: 'hello' } })).status, 200);
  assert.equal(f.calls(), 1);
  const conflict = await f.request(route + '/send', { body: { content: 'conflicting' } });
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.body, { ok: false, error: { code: 'chat_conversation_started', message: 'chat_conversation_started' }, conversationId: 'g:6F776E65643A6C6F63616C', preserveInput: true });
  assert.equal((await f.request(route, { method: 'DELETE' })).status, 404);
  assert.equal((await f.request(route + '?channel=telegram', { method: 'GET' })).status, 400);
  assert.equal((await f.request('/api/conversations/%ZZ', { method: 'GET' })).status, 400);
});

test('configured send requires both permissions and uses the single-session rejection envelope', async t => {
  const f = await fixture(t);
  f.config.chat.allowRemote = true;
  const row = f.conversations.create();
  const route = `/api/conversations/${encodeURIComponent(row.id)}/send`;
  const body = { content: 'hello', launchConfig: { runtime: 'codex' } };
  const denied = await f.request(route, { identity: 'send', body });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.required, 'groups.settings');
  assert.equal(f.calls(), 0);
  assert.equal((await f.request(route, { identity: 'configured', body })).status, 200);
  assert.equal((await f.request(route, { identity: 'send', body: { content: 'plain' } })).status, 200);
  f.setMode('single');
  const single = await f.request(route, { identity: 'configured', body });
  assert.equal(single.status, 409);
  assert.equal(single.body.error.code, 'not_multi');
  assert.equal(single.body.preserveInput, true);
  assert.equal(f.calls(), 2);
});

test('draft GET and rename expose the pending selection and omit private attempt bookkeeping', async t => {
  const f = await fixture(t);
  const draft = f.conversations.create();
  const launchConfig = { runtime: 'codex' };
  f.conversations.beginSend(draft.localId, {
    content: 'hello', initial: true, launchConfig, attemptId: 'fixture-attempt', lowerBound: 123,
  });
  const route = `/api/conversations/${encodeURIComponent(draft.id)}`;
  const pending = await f.request(route, { method: 'GET' });
  assert.equal(pending.status, 200);
  assert.deepEqual(pending.body.conversation.pendingLaunchConfig, launchConfig);
  assert.equal(Object.hasOwn(pending.body.conversation.lastOutcome, 'attemptId'), false);
  assert.equal(Object.hasOwn(pending.body.conversation.lastOutcome, 'lowerBound'), false);

  const rename = await f.request(route, { method: 'PATCH', body: { displayName: 'Renamed while pending' } });
  assert.equal(rename.status, 200);
  assert.equal(rename.body.conversation.displayName, 'Renamed while pending');
  assert.deepEqual(rename.body.conversation.pendingLaunchConfig, launchConfig);
  assert.equal(Object.hasOwn(rename.body.conversation.lastOutcome, 'attemptId'), false);
  assert.equal(Object.hasOwn(rename.body.conversation.lastOutcome, 'lowerBound'), false);

  f.conversations.bind(draft.localId, 'owned');
  f.conversations.settleFirstSend(draft.localId, 'fixture-attempt', { id: 124, outcome: { kind: 'committed' } });
  const committed = await f.request(route, { method: 'GET' });
  assert.equal(committed.body.conversation.pendingLaunchConfig, null);
  assert.equal(Object.hasOwn(committed.body.conversation.lastOutcome, 'firstLaunchReceipt'), false);
  const activeRename = await f.request(route, { method: 'PATCH', body: { displayName: 'Renamed after commit' } });
  assert.equal(activeRename.status, 200);
  assert.equal(activeRename.body.conversation.displayName, 'Renamed after commit');
  assert.equal(Object.hasOwn(activeRename.body.conversation.lastOutcome, 'firstLaunchReceipt'), false);
});

test('configured draft send requires an explicit multi-session mode', async t => {
  const f = await fixture(t);
  f.setMode(undefined);
  const draft = f.conversations.create();
  const response = await f.request(`/api/conversations/${encodeURIComponent(draft.id)}/send`, {
    body: { content: 'first', launchConfig: { runtime: 'codex' } },
  });
  assert.equal(response.status, 409);
  assert.equal(response.body.error.code, 'not_multi');
  assert.equal(f.calls(), 0);
});

for (const [statusCode, code, reason, extra] of [
  [409, 'launch_config_mismatch', 'FROZEN_FIRST_SEND', { launchConfig: null }],
  [400, 'launch_config_invalid', 'INVALID_ARGS', {}],
]) {
  test(`configured send serializes ${code} with its reason and input state`, async t => {
    const f = await fixture(t, { sendError: Object.assign(new Error(code),
      { statusCode, code, reason, stored: false, preserveInput: true, ...extra }) });
    const draft = f.conversations.create();
    const response = await f.request(`/api/conversations/${encodeURIComponent(draft.id)}/send`, {
      body: { content: 'first', launchConfig: { runtime: 'codex' } },
    });
    assert.equal(response.status, statusCode);
    assert.deepEqual(response.body, {
      ok: false, error: { code, message: code }, reason, stored: false, preserveInput: true, ...extra,
    });
  });
}
