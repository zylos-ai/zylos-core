import { hasPermission, routePermission, scopeRefusal } from '../api-key-scope.js';
import { isSameOriginRequest } from '../request-origin.js';
import { isOriginRecord } from './origin.js';

export const CHAT_SETTINGS_PATH = '/api/settings/chat';

// Named data routes; the proxy protects the entire /api/conversations family.
export function isChatDataRoute(method, pathname) {
  return method === 'GET' && (
    pathname === '/api/conversations' ||
    /^\/api\/conversations\/[^/]+$/.test(pathname) ||
    /^\/api\/conversations\/[^/]+\/(?:messages|status|activity|questions|uploads\/config|attachments(?:\/[^/]+)?)$/.test(pathname)
  ) || method === 'POST' && (
    pathname === '/api/conversations/drafts' ||
    /^\/api\/conversations\/[^/]+\/(?:send|answers|uploads)$/.test(pathname)
  ) || method === 'PUT' && (pathname === '/api/conversations/pins' || /^\/api\/conversations\/[^/]+\/read$/.test(pathname))
    || method === 'PATCH' && /^\/api\/conversations\/[^/]+$/.test(pathname);
}

/** Call on the data instance before querying conversation data. */
export function requireChatAccess(req, auth, config, options) {
  const context = auth.resolveAuthContext(req, options);
  if (!context) return { status: 403, error: 'chat_auth_required' };
  if (context.kind === 'cookie' && context.scope === 'admin') return null;
  if (context.kind !== 'api') return { status: 403, error: 'chat_auth_required' };
  const read = ['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  if (!read && context.scope !== 'admin') {
    const pathname = new URL(req.url || '/', 'http://localhost').pathname;
    const permission = routePermission(req.method, pathname);
    if (!hasPermission(context.scope, permission)) {
      return { status: 403, ...scopeRefusal(context.scope, permission ?? 'admin') };
    }
  }
  if (config.chat?.allowRemote !== true) {
    return { status: 403, error: 'remote_chat_disabled', message: '对方实例未允许远端访问对话和终端' };
  }
  if (read && !hasPermission(context.scope, 'conversations.read')) {
    return { status: 403, ...scopeRefusal(context.scope, 'conversations.read') };
  }
  return null;
}

/**
 * Request-level write check before the conversation is resolved. The full
 * requireChatWrite check, including the session mode, runs on the stored record.
 */
export function requireChatWritePreflight(req, auth, config) {
  const denied = requireChatAccess(req, auth, config);
  if (denied) return denied;
  if (req._authContext.kind === 'cookie' && !isSameOriginRequest(req)) return { status: 403, error: 'same_origin_required' };
  return null;
}

/**
 * Call before writing. Supply authoritative server mode and the stored
 * conversation plus server-resolved namespace/localId, never caller routing
 * fields. Only draft creation may omit the stored conversation (draft: true).
 * The Origin conversation is writable in both session modes; every other
 * conversation requires multi.
 */
export function requireChatWrite(req, auth, config, { mode, draft = false, conversation, namespace, localId } = {}) {
  const denied = requireChatWritePreflight(req, auth, config);
  if (denied) return denied;
  return requireChatWriteTarget({ mode, draft, conversation, namespace, localId });
}

/** Target capability, also used to read upload configuration without writing. */
export function requireChatWriteTarget({ mode, draft = false, conversation, namespace, localId } = {}) {
  const origin = !draft && isOriginRecord(namespace, localId)
    && isOriginRecord(conversation?.namespace, conversation?.localId);
  if (mode !== 'multi' && !origin) return { status: 403, error: 'chat_requires_multi' };
  // Draft creation has no existing record. Sends/answers must pass a stored
  // record and server-owned namespace/local ID, never caller routing fields.
  if (!draft && (!conversation || conversation.channel !== 'dashboard' || !namespace ||
      conversation.namespace !== namespace || !localId || conversation.localId !== localId)) {
    return { status: 403, error: 'chat_conversation_forbidden' };
  }
  return null;
}

export function requireChatSettingsAccess(req, auth) {
  const context = auth.resolveAuthContext(req);
  if (!context) return { status: 401, error: 'authentication_required' };
  if (req.method === 'GET') return null;
  if (context.scope !== 'admin') return { status: 403, error: 'insufficient_scope' };
  // Only the local password session turns remote access on or off; no API key can, admin included.
  if (req.method === 'PUT' && context.kind !== 'cookie') return { status: 403, error: 'local_cookie_required' };
  if (context.kind === 'cookie' && !isSameOriginRequest(req)) return { status: 403, error: 'same_origin_required' };
  return null;
}
