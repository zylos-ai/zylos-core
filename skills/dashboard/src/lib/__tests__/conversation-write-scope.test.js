import assert from 'node:assert/strict';
import test from 'node:test';
import { apiKeyRequestDecision } from '../api-key-scope.js';

test('each conversation write permission admits only its corresponding write', () => {
  const send = '/api/conversations/example/send';
  const markRead = '/api/conversations/example/read';
  for (const [scope, method, pathname, otherMethod, otherPath, missing] of [
    ['conversations.send', 'POST', send, 'PUT', markRead, 'conversations.mark_read'],
    ['conversations.mark_read', 'PUT', markRead, 'POST', send, 'conversations.send'],
  ]) {
    assert.deepEqual(apiKeyRequestDecision(scope, method, pathname), { allowed: true });
    assert.deepEqual(apiKeyRequestDecision(scope, otherMethod, otherPath), { allowed: false, required: missing });
  }
  const scope = 'conversations.read,conversations.send,conversations.mark_read';
  for (const [method, pathname] of [
    ['POST', '/api/conversations/drafts'], ['PATCH', '/api/conversations/example'],
    ['PUT', '/api/conversations/pins'], ['POST', '/api/conversations/example/uploads'],
    ['POST', '/api/conversations/example/answers'], ['DELETE', '/api/conversations/drafts/example'],
    ['GET', '/api/conversations/drafts/example/deletion'],
  ]) {
    assert.deepEqual(apiKeyRequestDecision(scope, method, pathname), { allowed: false, required: 'admin' });
  }
});
