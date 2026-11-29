import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createSessionHostRoutes } from '../src/lib/session-host-routes.js';

function fixture() {
  const allowlist = new Set();
  const notices = [];
  const route = createSessionHostRoutes({
    auth: { resolveAuthContext: req => req.context },
    loadStore: async () => ({
      listSessionHostsPage: () => ({ items: [], more: false, allowlist: [...allowlist] }),
      listSessionHostChannels: () => ['chat'],
      getSessionHostAllowlist: () => [...allowlist],
      setSessionHostAllowlist(channel, allowed) {
        if (!allowed) return allowlist.delete(channel);
        if (allowlist.has(channel)) return false;
        allowlist.add(channel);
        return true;
      },
    }),
    notifyAllowlist: async (...args) => { notices.push(args); },
  });
  const send = async (context, method, endpoint, body) => {
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      context, method, headers: { host: 'dashboard.invalid' },
    });
    const url = new URL(endpoint, 'https://dashboard.invalid');
    const res = {
      writeHead(status) { this.status = status; },
      end(data) { this.body = JSON.parse(data); },
    };
    assert.equal(await route(req, res, url), true);
    return res;
  };
  return { send, notices };
}

test('session hosting grants API sessions with admin scope the settings and notice path', async () => {
  const { send, notices } = fixture();
  for (const endpoint of ['/api/session-hosts', '/api/session-hosts/channels']) {
    assert.equal((await send({ kind: 'api', scope: 'admin' }, 'GET', endpoint)).status, 200);
    for (const scope of ['read', 'groups.settings']) {
      assert.equal((await send({ kind: 'api', scope }, 'GET', endpoint)).status, 403);
    }
  }
  const allow = { action: 'allow', channel: 'chat' };
  assert.equal((await send({ kind: 'api', scope: 'read' }, 'POST', '/api/session-hosts', allow)).status, 403);
  assert.equal((await send({ kind: 'api', scope: 'groups.settings' }, 'POST', '/api/session-hosts', allow)).status, 403);
  const result = await send({ kind: 'api', scope: 'admin' }, 'POST', '/api/session-hosts', allow);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { changed: true, allowlist: ['chat'] });
  assert.deepEqual(notices, [['chat', true]]);
});

test('session hosting writes still require same origin for password sessions', async () => {
  const { send, notices } = fixture();
  const result = await send({ kind: 'cookie', scope: 'admin' }, 'POST', '/api/session-hosts', {
    action: 'allow', channel: 'chat',
  });
  assert.equal(result.status, 403);
  assert.equal(result.body.error.code, 'same_origin_required');
  assert.equal(notices.length, 0);
});
