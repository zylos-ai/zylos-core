import test from 'node:test';
import assert from 'node:assert/strict';
import { workbenchFailure } from '../group-http.js';

const response = error => {
  let status, body;
  workbenchFailure({ writeHead(code) { status = code; }, end(text) { body = JSON.parse(text); } }, error);
  return { status, body };
};

test('expected group HTTP failures preserve the status and body without logging', t => {
  const log = t.mock.method(console, 'error', () => {});
  for (const statusCode of [400, 404, 502]) {
    const actual = response(Object.assign(new Error('Expected observation failure'), { code: 'GROUP_NOT_FOUND', statusCode }));
    assert.equal(actual.status, statusCode);
    assert.deepEqual(actual.body, { ok: false, error: { code: 'GROUP_NOT_FOUND', message: 'Expected observation failure' } });
  }
  for (const status of [400, 413]) {
    assert.deepEqual(response(Object.assign(new Error('Expected body failure'), { status })), { status,
      body: { ok: false, error: { code: 'invalid_request', message: 'Expected body failure' } } });
  }
  assert.equal(log.mock.callCount(), 0);
});

for (const statusCode of [undefined, 500]) {
  test(`group HTTP failure logs one cause for statusCode=${statusCode}`, t => {
    const log = t.mock.method(console, 'error', () => {});
    const error = Object.assign(new Error('private failure'), { statusCode, code: 'EIO' });
    assert.deepEqual(response(error), { status: 500,
      body: { ok: false, error: { code: 'internal_error', message: 'Request failed' } } });
    assert.deepEqual(log.mock.calls.map(call => call.arguments), [
      ['[http] internal_error method=- path=- code=EIO error=private failure'],
    ]);
  });
}
