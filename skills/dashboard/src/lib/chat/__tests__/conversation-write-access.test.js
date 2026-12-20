import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { requireChatAccess } from '../access.js';
import { handleChatConversations } from '../write-routes.js';

function apiAuth(scope) {
  return {
    resolveAuthContext(req) {
      return req._authContext = { kind: 'api', scope, principalId: '1' };
    },
  };
}

test('scoped conversation writes require permission before the remote access switch', () => {
  const config = { chat: { allowRemote: false } };
  for (const [method, url, permission] of [
    ['POST', '/api/conversations/example/send', 'conversations.send'],
    ['PUT', '/api/conversations/example/read', 'conversations.mark_read'],
  ]) {
    const req = { method, url };
    assert.equal(requireChatAccess(req, apiAuth(permission), config).error, 'remote_chat_disabled');
    const denied = requireChatAccess(req, apiAuth('conversations.read'), config);
    assert.equal(denied.error, 'insufficient_scope');
    assert.equal(denied.required, permission);
  }
});

test('scoped sends preserve the attachment and conversation ownership boundaries', async () => {
  const url = new URL('http://dashboard.test/api/conversations/example/send');
  const auth = apiAuth('conversations.send');
  let sendCalls = 0;
  let record = { state: 'active', channel: 'telegram', namespace: 'other', localId: 'example' };
  const sender = {
    async send(_id, _body, { authorize }) {
      sendCalls++;
      const denied = authorize(record);
      if (denied) throw Object.assign(new Error(denied.error), { code: denied.error, statusCode: denied.status });
      return { stored: true };
    },
  };
  async function send(body) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: 'POST', url: url.pathname });
    const res = {
      writeHead(status) { this.status = status; },
      end(encoded) { this.body = JSON.parse(encoded); },
    };
    assert.equal(await handleChatConversations(req, res, url, {
      auth, config: { chat: { allowRemote: true } }, sender, readMode: () => 'multi',
    }), true);
    return res;
  }
  const attachments = await send({ content: 'hello', attachments: ['file'] });
  assert.equal(attachments.status, 403);
  assert.equal(attachments.body.error.code, 'insufficient_scope');
  assert.equal(attachments.body.required, 'admin');
  assert.equal(sendCalls, 0);
  const foreign = await send({ content: 'hello' });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.body.error.code, 'chat_conversation_forbidden');
  assert.equal(sendCalls, 1);
  record = { ...record, channel: 'dashboard', namespace: 'owned' };
  assert.equal((await send({ content: 'hello' })).status, 200);
});
