import assert from 'node:assert/strict';
import test from 'node:test';
import { handleDashboardCors } from '../dashboard-cors.js';

test('CORS exposes only the approved methods and routes without credentials', () => {
  const run = (pathname, method, requestedMethod) => {
    const res = {
      headers: {},
      setHeader(name, value) { this.headers[name] = value; },
      writeHead(status) { this.status = status; },
      end() { this.ended = true; },
    };
    const req = { method, headers: { 'access-control-request-method': requestedMethod } };
    const handled = handleDashboardCors(req, res, new URL(pathname, 'http://dashboard.test'));
    return { handled, ...res };
  };
  for (const [path, method, allowed] of [
    ['/api/device-pairing', 'POST', 'POST'],
    ['/api/device-pairing/claim', 'POST', 'POST'],
    ['/api/auth/token', 'POST', 'POST'],
    ['/api/conversations', 'GET', 'GET'],
    ['/api/conversations/example/messages', 'GET', 'GET'],
    ['/api/conversations/example/send', 'POST', 'GET, POST'],
    ['/api/conversations/example/read', 'PUT', 'GET, PUT'],
    ['/api/stream?chat=1', 'GET', 'GET'],
  ]) {
    for (const [actualMethod, preflight] of [[method, false], ['OPTIONS', true]]) {
      const res = run(path, actualMethod, method);
      assert.equal(res.handled, preflight);
      assert.equal(res.headers['Access-Control-Allow-Origin'], '*');
      assert.equal(res.headers['Access-Control-Allow-Headers'], 'Authorization, Content-Type, X-Zylos-Locale');
      assert.equal(res.headers['Access-Control-Allow-Credentials'], undefined);
      if (preflight) {
        assert.equal(res.status, 204);
        assert.equal(res.ended, true);
        assert.equal(res.headers['Access-Control-Allow-Methods'], allowed);
      }
    }
  }
  for (const [path, method] of [
    ['/api/device-pairing/requests/BCDF-GHJK', 'GET'],
    ['/api/stream', 'GET'], ['/api/stream?chat=0', 'GET'], ['/api/keys', 'GET'],
    ['/fleet/Test/api/conversations', 'GET'], ['/api/conversations-other', 'GET'],
    ['/api/conversations/drafts', 'POST'], ['/api/conversations/pins', 'PUT'],
    ['/api/conversations/example/uploads', 'POST'],
    ['/api/conversations/example/answers', 'POST'], ['/api/conversations/example', 'PATCH'],
    ['/api/conversations/drafts/example', 'DELETE'],
  ]) {
    assert.deepEqual(run(path, method).headers, {});
    const res = run(path, 'OPTIONS', method);
    assert.deepEqual(res.headers, {});
    assert.equal(res.handled, false);
  }
});
