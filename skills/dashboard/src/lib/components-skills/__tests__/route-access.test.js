import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { AuthGate } from '../../auth.js';
import { API_KEY_PERMISSIONS } from '../../../../public/js/wb/api-key-permissions.js';
import { createComponentRoutes } from '../routes.js';

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const ROUTES = [
  ['GET', '/api/components'], ['GET', '/api/components/updates'], ['POST', '/api/components/updates/check'],
  ['GET', '/api/components/pages'], ['GET', '/api/components/pages/upgrade-preview'],
  ['GET', '/api/components/pages/uninstall-preview'], ['POST', '/api/components/pages/upgrade'],
  ['POST', '/api/components/pages/uninstall'], ['GET', '/api/skills'],
];

function request(method, pathname, headers, body = {}) {
  const req = Readable.from(method === 'POST' ? [Buffer.from(JSON.stringify(body))] : []);
  return Object.assign(req, { method, url: pathname, headers: { host: 'dash.test', ...headers } });
}

function response() {
  return { status: null, body: null, setHeader() {}, getHeader() {}, writeHead(status) { this.status = status; },
    end(text) { this.body = text ? JSON.parse(text) : null; } };
}

// Permission boundary of the components page: the real AuthGate in front of the real route handler, as the server
// wires them. In-memory sessions, a temporary components.json, stubbed child processes and C4; nothing is spawned.
test('component routes accept only the password session, and writes only from the same origin', async t => {
  const zylosDir = fs.mkdtempSync(path.join(os.tmpdir(), 'component-routes-'));
  t.after(() => fs.rmSync(zylosDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(zylosDir, '.zylos'));
  fs.writeFileSync(path.join(zylosDir, '.zylos', 'components.json'), JSON.stringify({ pages: { version: '0.19.0', repo: 'zylos-ai/zylos-pages' } }));

  const now = Date.now(), cookie = 'c'.repeat(64);
  const tokens = { read: 'r', admin: 'a', [API_KEY_PERMISSIONS.join(',')]: 'x' };
  const sessions = new Map(Object.entries(tokens).map(([scope, letter]) => [sha256(`zylos_st_${letter.repeat(64)}`),
    { api_key_id: 1, scope, key_scope: scope, expires_at: now + 60_000, key_revoked_at: null }]));
  const gate = new AuthGate({ auth: { password: 'scrypt:fixture' } }, {
    getSession: hash => (hash === sha256(cookie) ? { created_at: now, last_activity_at: now, remember: 0 } : null),
    touchSession() {}, deleteSession() {},
    getApiSession: hash => sessions.get(hash) ?? null,
    cleanupSessions() {}, cleanupExpiredApiSessions() {},
  });
  t.after(() => clearInterval(gate._cleanupTimer));

  const queued = [], spawned = [];
  let coreLoads = 0;
  const handler = createComponentRoutes({
    auth: gate, zylosDir, loadCore: async () => { coreLoads++; return { packageRoot: zylosDir, parseSkillMd: () => null }; }, readProcesses: async () => [],
    log: () => {},
    execute: async (file, argv) => {
      spawned.push(argv);
      return { stdout: JSON.stringify({ action: 'uninstall_check', component: 'pages', version: '0.19.0', dependents: [] }) };
    },
    sendToOrigin: async content => { queued.push(content); return { ok: true, controlId: queued.length, sessionGroup: 'origin' }; },
  });
  const serve = async req => {
    const res = response(), url = new URL(req.url, 'http://dash.test');
    if (!(await gate.handle(req, res, url))) assert.equal(await handler(req, res, url), true, req.url);
    return res;
  };

  for (const letter of Object.values(tokens)) {
    for (const [method, pathname] of ROUTES) {
      const res = await serve(request(method, pathname, { authorization: `Bearer zylos_st_${letter.repeat(64)}` }));
      assert.equal(res.status, 403, `${letter} ${method} ${pathname}`);
    }
  }
  assert.equal(spawned.length + queued.length + coreLoads, 0);

  const session = { cookie: `__Secure-zylos_dashboard_session=${cookie}` };
  const crossSite = await serve(request('POST', '/api/components/pages/uninstall', { ...session, 'sec-fetch-site': 'cross-site' }));
  assert.equal(crossSite.status, 403);
  assert.equal(crossSite.body.error.code, 'same_origin_required');
  assert.equal(queued.length, 0);

  assert.equal((await serve(request('GET', '/api/components', session))).status, 200);
  const sameSite = await serve(request('POST', '/api/components/pages/uninstall', { ...session, 'sec-fetch-site': 'same-origin' }));
  assert.equal(sameSite.status, 200);
  assert.equal(queued.length, 1);
});
