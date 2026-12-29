import { dashboardStreamEventAllowed, normalizePath, routePermission } from '../../public/js/wb/dashboard-routes.js';
import { isConversationApiPath } from './api-routes.js';
import { API_KEY_PERMISSIONS, customScopePermissions, normalizeApiKeyScope } from '../../public/js/wb/api-key-permissions.js';

export { API_KEY_PERMISSIONS, normalizeApiKeyScope };

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
export { routePermission };

/** The read scope's fixed boundary: every write, conversations, terminal history, key and Fleet management, memory files, the sandbox control plane, credential sign-ins, here or behind /fleet/<name>/. */
function readScopeRefuses(pathname, method) {
  pathname = normalizePath(pathname);
  if (!READ_METHODS.has(method)) return true;
  if (isConversationApiPath(pathname) || pathname.startsWith('/api/observer/history/') ||
      pathname === '/observer/frame' || pathname === '/observer/stream') return true;
  if (pathname === '/api/fleet/agents' || pathname.startsWith('/api/fleet/agents/')) return true;
  if (pathname === '/api/keys' || pathname.startsWith('/api/keys/') || pathname === '/api/groups/naming-prompt') return true;
  if (pathname === '/api/sandbox' || pathname.startsWith('/api/sandbox/')) return true;
  if (pathname === '/api/capabilities/v1' || pathname.startsWith('/api/capabilities/v1/')) return true;
  if (pathname === '/api/memory/file' || pathname === '/api/memory/git') return true;
  if (isCredentialLoginPath(pathname)) return true;
  const proxied = pathname.match(/^\/fleet\/[^/]+(\/api\/.*)$/);
  if (!proxied) return false;
  const remotePath = proxied[1];
  return remotePath === '/api/memory/file' || remotePath === '/api/memory/git' || remotePath === '/api/groups/naming-prompt' ||
    isConversationApiPath(remotePath) || remotePath.startsWith('/api/observer/history/') ||
    remotePath === '/api/sandbox' || remotePath.startsWith('/api/sandbox/') || isCredentialLoginPath(remotePath);
}

/** A sign-in in progress shows its link and device code: whoever holds them could sign this machine in to their account. */
function isCredentialLoginPath(pathname) {
  return pathname === '/api/instance/credential-logins' || pathname.startsWith('/api/instance/credential-logins/');
}

export function isCustomScope(scope) {
  return typeof scope === 'string' && scope !== 'read' && scope !== 'admin';
}

/**
 * Whether a scope holds one permission. Admin (and every local browser session) holds all of them; the read scope
 * holds none of them, because the routes that check a permission are the ones read keys were already refused.
 */
export function hasPermission(scope, permission) {
  if (scope === 'admin') return true;
  if (!permission || scope === 'read') return false;
  const permissions = customScopePermissions(scope);
  return permissions.includes(permission) || (permission === 'groups.counts' && permissions.includes('groups.read'));
}

export function projectApiKeyStreamEvent(scope, eventType, data) {
  if (scope === 'read' || scope === 'admin') return data;
  return dashboardStreamEventAllowed(eventType, permission => hasPermission(scope, permission)) ? data : undefined;
}

/**
 * The request-level decision for an API key. Read and admin keep their existing boundaries; a custom key needs the
 * route's permission. `required` names what was missing: "admin" for read keys and for routes no custom key may use.
 */
export function apiKeyRequestDecision(scope, method, pathname, searchParams = null) {
  if (scope === 'admin') return { allowed: true };
  if (scope === 'read') return readScopeRefuses(pathname, method) ? { allowed: false, required: 'admin' } : { allowed: true };
  const permission = routePermission(method, pathname, searchParams);
  if (!permission) return { allowed: false, required: 'admin' };
  const alternatives = [permission].flat();
  return alternatives.some(name => hasPermission(scope, name))
    ? { allowed: true }
    : { allowed: false, required: alternatives[0] };
}

/**
 * The 403 body for a principal lacking `permission`: custom keys are told the permission, everyone else keeps the
 * existing "admin" answer.
 */
export function scopeRefusal(scope, permission) {
  return { error: 'insufficient_scope', required: isCustomScope(scope) ? permission : 'admin' };
}

/** The 403 body a request refused by apiKeyRequestDecision gets. */
export function insufficientScopeBody(decision) {
  return { error: 'insufficient_scope', required: decision.required };
}
