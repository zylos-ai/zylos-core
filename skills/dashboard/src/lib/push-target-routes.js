import { readJsonBody, sendJson } from './http.js';
import { isSameOriginRequest } from './request-origin.js';

export async function handlePushTargets(req, res, url, { auth, db }) {
  if (url.pathname !== '/api/push-targets' || !['POST', 'DELETE'].includes(req.method)) return false;
  const context = req._authContext;
  if (context?.kind !== 'cookie') {
    sendJson(res, 403, { error: 'local_cookie_required' });
    return true;
  }

  if (!isSameOriginRequest(req)) {
    sendJson(res, 403, { error: 'same_origin_required' });
    return true;
  }

  let body;
  try { body = await readJsonBody(req); }
  catch (error) {
    const status = error.status || 400;
    sendJson(res, status, { error: status === 413 ? 'payload_too_large' : 'invalid_json' });
    return true;
  }
  const token = body?.token;
  if (typeof token !== 'string' || !token.trim() || token.length > 4096) {
    sendJson(res, 400, { error: 'invalid_push_token' });
    return true;
  }
  const register = req.method === 'POST';
  let relay;
  if (register) {
    const value = body.relay;
    if (typeof value === 'string' && /^https:\/\/[^/\\\s]/i.test(value)) {
      try { relay = new URL(value); } catch { /* Invalid URL. */ }
    }
    if (relay?.protocol !== 'https:' || relay.username || relay.password) {
      sendJson(res, 400, { error: 'invalid_push_relay' });
      return true;
    }
  }

  // Reading the body can outlast the login. Hold the write lock when checking
  // the session again so a simultaneous password reset cannot leave a new row.
  const accepted = db.transaction(() => {
    if (!auth.revalidateAuthContext(context, { touch: false })) return false;
    if (register) {
      db.prepare(`INSERT INTO push_targets (token, relay, session_hash, created_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(token) DO UPDATE SET relay=excluded.relay, session_hash=excluded.session_hash,
          created_at=excluded.created_at`).run(token, relay.href, context.principalId, Date.now());
    } else {
      db.prepare('DELETE FROM push_targets WHERE token = ?').run(token);
    }
    return true;
  }).immediate();
  if (accepted) sendJson(res, 200, { ok: true });
  else sendJson(res, 401, { error: 'unauthorized' });
  return true;
}
