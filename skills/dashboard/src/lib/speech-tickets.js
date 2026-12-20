import crypto from 'node:crypto';
import { hasPermission } from './api-key-scope.js';
import { isSameOriginRequest } from './request-origin.js';
import { sendJson } from './http.js';

const TICKET_TTL_MS = 30_000;
const PROTOCOL = 'zylos.stt.v1';
const MAX_TICKETS = 4096;

/** Single-use speech tickets are bound to the issuing principal and never
 * recovered from cookies or Authorization during the WebSocket handshake. */
export function createSpeechTickets(auth) {
  const tickets = new Map();
  function handle(req, res, url) {
    if (req.method !== 'POST' || url.pathname !== '/api/capabilities/v1/stt/stream-ticket') return false;
    const context = auth.resolveAuthContext(req);
    if (!context) {
      sendJson(res, 401, { error: 'unauthorized' });
      return true;
    }
    if (!hasPermission(context.scope, 'stt.use')) {
      sendJson(res, 403, { error: 'insufficient_scope', required: 'stt.use' });
      return true;
    }
    if (context.kind === 'cookie' && !isSameOriginRequest(req)) {
      sendJson(res, 403, { error: 'same_origin_required' });
      return true;
    }
    const now = Date.now();
    for (const [key, ticket] of tickets) if (ticket.expiresAt <= now) tickets.delete(key);
    if (tickets.size >= MAX_TICKETS) {
      sendJson(res, 429, { error: 'rate_limited' });
      return true;
    }
    const ticket = crypto.randomBytes(32).toString('base64url');
    tickets.set(ticket, { context, expiresAt: now + TICKET_TTL_MS });
    sendJson(res, 200, { ticket, expires_in: TICKET_TTL_MS / 1000 });
    return true;
  }

  function consume(req) {
    const protocols = String(req.headers['sec-websocket-protocol'] || '').split(',').map(value => value.trim());
    const token = protocols.find(value => value.startsWith('ticket.'));
    if (protocols.length !== 2 || !protocols.includes(PROTOCOL) || !token || !/^ticket\.[\w-]{43}$/.test(token)) return null;
    const value = token.slice(7);
    const record = tickets.get(value);
    tickets.delete(value);
    if (!record || record.expiresAt <= Date.now()) return null;
    return auth.revalidateAuthContext(record.context, { permission: 'stt.use' });
  }

  return { handle, consume, clear: () => tickets.clear() };
}
