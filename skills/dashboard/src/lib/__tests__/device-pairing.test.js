import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createDevicePairingRoutes } from '../device-pairing.js';
import { Store } from '../store.js';

const PATH = '/api/device-pairing';
const requested = ['conversations.read', 'conversations.send', 'conversations.mark_read'];

function fixture(t, { readNow = value => value } = {}) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let now = Date.UTC(2026, 0, 1);
  const config = { auth: { password: 'fixture' }, chat: { allowRemote: true } };
  const auth = { resolveAuthContext: req => req.context };
  const routes = createDevicePairingRoutes({ auth, config, store, now: () => readNow(now) });

  async function request(method, pathname, body, context, provenance = 'same-origin') {
    const url = new URL(pathname, 'http://dashboard.test');
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    const req = Object.assign(Readable.from(chunks), {
      method, context, headers: { 'sec-fetch-site': provenance },
    });
    const res = {
      req,
      apiPath: url.pathname,
      apiWrite: method === 'POST',
      writeHead(status) { this.status = status; },
      end(encoded) { this.body = JSON.parse(encoded); },
    };
    assert.equal(await routes(req, res, url), true);
    return { status: res.status, body: res.body };
  }

  const cookie = { kind: 'cookie', scope: 'admin' };
  return {
    store, config, request,
    advanceTime: milliseconds => { now += milliseconds; },
    start: (permissions = requested) => request('POST', PATH, { clientName: 'G2', deviceName: 'Living room G2', permissions }),
    claim: pairingSecret => request('POST', PATH + '/claim', { pairingSecret }),
    review: (code, action, body) => request(action ? 'POST' : 'GET', PATH + '/requests/' + code + (action ? '/' + action : ''), body, cookie),
  };
}

test('only an approved private pairing secret can mint a key once', async t => {
  const f = fixture(t);
  const started = await f.start();
  assert.equal(started.status, 201);
  const { pairingSecret, userCode, verificationPath } = started.body;
  assert.equal(verificationPath, `pair?code=${userCode}`);
  const code = userCode.toLowerCase().replaceAll('-', '');
  const waiting = await f.claim(pairingSecret);
  assert.equal(waiting.status, 409);
  assert.equal(waiting.body.error.code, 'pairing_pending');
  assert.equal((await f.review(code)).body.status, 'pending');
  assert.equal((await f.review(code, 'approve', { permissions: requested })).status, 200);
  assert.equal(f.store.listActiveApiKeys().length, 0);
  const shortCode = await f.claim(userCode);
  assert.equal(shortCode.status, 404);
  assert.equal(shortCode.body.error.code, 'pairing_not_found');
  const claims = await Promise.all([f.claim(pairingSecret), f.claim(pairingSecret)]);
  assert.deepEqual(claims.map(result => result.status).sort(), [200, 404]);
  assert.equal(claims.find(result => result.status === 404).body.error.code, 'pairing_not_found');
  assert.equal(f.store.listActiveApiKeys().length, 1);
});

test('denial and expiry prevent subsequent pairing claims', async t => {
  const f = fixture(t);
  const { body: denied } = await f.start();
  assert.equal((await f.review(denied.userCode, 'deny', {})).status, 200);
  const secondDenial = await f.review(denied.userCode, 'deny', {});
  assert.equal(secondDenial.status, 409);
  assert.equal(secondDenial.body.error.code, 'pairing_not_pending');
  const rejected = await f.claim(denied.pairingSecret);
  assert.equal(rejected.status, 403);
  assert.equal(rejected.body.error.code, 'pairing_denied');

  const { body: expiring } = await f.start();
  assert.equal((await f.review(expiring.userCode, 'approve', { permissions: requested })).status, 200);
  assert.equal((await f.review(expiring.userCode, 'deny', {})).body.error.code, 'pairing_not_pending');
  f.advanceTime(10 * 60 * 1000);
  const expired = await f.claim(expiring.pairingSecret);
  assert.equal(expired.status, 404);
  assert.equal(expired.body.error.code, 'pairing_not_found');
  assert.equal(f.store.listActiveApiKeys().length, 0);
});

test('a claimed key stores exactly the permissions selected during approval', async t => {
  const f = fixture(t);
  const { body: started } = await f.start();
  const unrequested = await f.review(started.userCode, 'approve', { permissions: ['terminal.read'] });
  assert.equal(unrequested.status, 400);
  assert.equal(unrequested.body.error.param, 'permissions');
  const approved = await f.review(started.userCode, 'approve', { permissions: ['conversations.send'] });
  assert.deepEqual(approved, { status: 200, body: { ok: true } });
  const { status, body } = await f.claim(started.pairingSecret);
  assert.equal(status, 200);
  assert.match(body.key.name, /^device-living-room-g2-[0-9a-f]{4}$/);
  assert.equal(body.key.scope, 'conversations.send');
  assert.equal(f.store.getApiKeyByName(body.key.name)?.scope, 'conversations.send');
});

test('pairing review requires a same-origin local password session', async t => {
  const f = fixture(t);
  const { body: started } = await f.start();
  const url = PATH + '/requests/' + started.userCode;
  const api = { kind: 'api', scope: 'admin' };
  assert.equal((await f.request('GET', url)).status, 401);
  assert.equal((await f.request('GET', url, undefined, api)).body.error.code, 'local_cookie_required');
  const cookie = { kind: 'cookie', scope: 'admin' };
  assert.equal((await f.request('GET', url, undefined, cookie, 'cross-site')).body.error.code, 'same_origin_required');
  const allowed = await f.review(started.userCode);
  assert.equal(allowed.status, 200);
  assert.equal(allowed.body.remoteChatAllowed, true);
  assert.equal(Object.hasOwn(allowed.body, 'pairingSecret'), false);
});

test('pairing starts only on configured instances with remote chat enabled and bounded capacity', async t => {
  const f = fixture(t);
  f.config.auth.password = null;
  assert.equal((await f.start()).status, 401);
  f.config.auth.password = 'fixture';
  f.config.chat.allowRemote = false;
  assert.equal((await f.start()).body.error.code, 'remote_chat_disabled');
  f.config.chat.allowRemote = true;
  for (let i = 0; i < 10; i += 1) assert.equal((await f.start()).status, 201);
  const full = await f.start();
  assert.equal(full.status, 429);
  assert.equal(full.body.error.code, 'pairing_limit');
  f.advanceTime(10 * 60 * 1000);
  assert.equal((await f.start()).status, 201);
});

test('device pairing logs an unexpected failure once and keeps validation errors quiet', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const f = fixture(t, { readNow() { throw new Error('pairing clock failed'); } });
  assert.equal((await f.start(['invalid.permission'])).status, 400);
  assert.equal(log.mock.callCount(), 0);
  assert.deepEqual(await f.start(), { status: 500,
    body: { ok: false, error: { code: 'internal_error', message: 'internal_error' } } });
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [
    ['[http] internal_error method=POST path=/api/device-pairing code=- error=pairing clock failed'],
  ]);
});
