import { DASHBOARD_PERMISSIONS } from './api-key-permissions.js';

export const STT_STREAM_PATH = '/api/capabilities/v1/stt/stream';

export function isSttStreamUpgrade(req) {
  // Match the raw path used by component grant resolution, allowing a query.
  return req.method === 'GET' && req.url?.split('?', 1)[0] === STT_STREAM_PATH;
}

export const INFER_BODY_LIMIT = 8 * 1024 * 1024;

export function componentBodyLimit(permission) {
  if (permission === 'stt.use') return 20 * 1024 * 1024;
  if (permission === 'tts.use') return 64 * 1024;
  if (permission === 'infer.use') return INFER_BODY_LIMIT;
  if (permission === 'instance.settings.request') return SETTINGS_REQUEST_BODY_LIMIT;
  if (permission === 'memory.write') return 2 * 1024 * 1024 + 65536;
  if (permission === 'schedules.write') return 65536;
  if (permission === 'instance.settings' || permission === 'groups.settings') return 16384;
  return 4096;
}

export function unrestrictedActions(grants) {
  return grants.filter(({ action, scope }) => {
    const entry = Object.hasOwn(DASHBOARD_PERMISSIONS, action) && DASHBOARD_PERMISSIONS[action];
    return entry && (entry.scoped ? scope?.channel === '*' : !scope);
  }).map(g => g.action);
}

// Preserve existing projections for instance data, metrics and the legacy event stream.
export function fullComponentGrant(method, url, grants) {
  const [pathname, query] = url.split(/\?(.*)/s, 2);
  const action = routePermission(method, pathname, new URLSearchParams(query));
  const full = unrestrictedActions(grants);
  if (Array.isArray(action)) {
    if (pathname === '/api/capabilities/v1') return grants.find(g => action.includes(g.action) && full.includes(g.action)) ?? null;
    if (!full.some(p => action.includes(p) || p === 'groups.read') ||
        !full.some(p => !['instance.read', 'groups.counts', 'usage.read', 'instance.accounts', 'instance.settings.request'].includes(p))) return null;
    return grants.find(g => action.includes(g.action)) ?? grants.find(g => g.action === 'groups.read' && g.scope?.channel === '*');
  }
  if (action === 'groups.counts' && !full.includes(action)) {
    return grants.find(g => g.action === 'groups.read' && g.scope?.channel === '*');
  }
  if (!full.includes(action) || ['instance.read', 'groups.counts', 'usage.read'].includes(action)) return null;
  return grants.find(g => g.action === action && (!g.scope || g.scope.channel === '*'));
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const GROUP = '[^/]+';
export const STREAM_CARRIERS = Object.freeze(['instance.read', 'groups.counts']);
export const SANDBOX_ORIGIN_METRICS = Object.freeze({ path: '/api/groups/origin', action: 'groups.counts' });
export const SANDBOX_GROUP_CONTROL_ROUTE = /^\/api\/groups\/([^/]+)\/actions\/(restart|chop-chop|interrupt)$/;
export const SETTINGS_REQUEST_BODY_LIMIT = 4096;

/** An engine credential id as Core names it: the engine's own login, or a generated 12-character id. */
export const CREDENTIAL_ID = /^(?:builtin|[a-z0-9]{12})$/;

/**
 * Engine credential routes, shared by the permission table, their handler and the Fleet write allowlist so the three
 * always agree on which method and path pair is which operation. `default` is the set-default endpoint, never an id.
 */
export const CREDENTIAL_ROUTES = Object.freeze({
  list: /^\/api\/instance\/credentials$/,
  defaults: /^\/api\/instance\/credentials\/default$/,
  item: /^\/api\/instance\/credentials\/(?!default$)([^/]+)$/,
  logins: /^\/api\/instance\/credential-logins$/,
  login: /^\/api\/instance\/credential-logins\/([^/]+)$/,
  code: /^\/api\/instance\/credential-logins\/([^/]+)\/code$/,
});

/**
 * Which permission a custom key needs for each request: [methods, path pattern, permission]. HEAD and OPTIONS are
 * looked up as GET. A request that matches no row is refused to every custom key, so a new route stays closed to
 * them until it is added here. API key management, the remote-access switch, Fleet machine registration, session
 * hosts, deletion and the /fleet/<name>/ proxy are deliberately absent.
 */
export const ROUTE_PERMISSIONS = [
  [['GET'], /^\/api\/instance$/, 'instance.read', 'instance'],
  [['POST'], /^\/api\/instance\/settings\/requests$/, 'instance.settings.request', 'settingsRequestCreate'],
  [['GET'], /^\/api\/instance\/settings\/requests\/([^/]+)$/, 'instance.settings.request', 'settingsRequestStatus'],
  [['GET'], /^\/api\/instance\/resources$/, 'instance.read', 'resources'],
  // Credential routes carry no component handler: a component never reads or changes engine credentials.
  [['GET'], CREDENTIAL_ROUTES.list, 'instance.read'],
  [['POST'], CREDENTIAL_ROUTES.list, 'instance.settings'],
  [['PUT'], CREDENTIAL_ROUTES.defaults, 'instance.settings'],
  [['PUT', 'DELETE'], CREDENTIAL_ROUTES.item, 'instance.settings'],
  // Sign-in reads expose a sign-in link and device code, so even GET needs settings (read keys are refused too).
  [['POST'], CREDENTIAL_ROUTES.logins, 'instance.settings'],
  [['GET', 'DELETE'], CREDENTIAL_ROUTES.login, 'instance.settings'],
  [['POST'], CREDENTIAL_ROUTES.code, 'instance.settings'],
  [['GET'], /^\/api\/instance\/(?:runtime-options|core-update|avatar)$/, 'instance.read'],
  [['GET'], /^\/api\/health$/, 'instance.read', 'health'],
  [['GET'], /^\/api\/health\/ready$/, 'instance.read', 'healthReady'],
  [['GET'], /^\/api\/settings\/(?:timezone|pricing|chat)$/, 'instance.read'],
  [['PUT'], /^\/api\/instance\/(?:defaults|name)$/, 'instance.settings'],
  [['PUT'], /^\/api\/settings\/(?:pricing|timezone)$/, 'instance.settings'],
  [['POST'], /^\/api\/instance\/actions\/(?:recheck-runtime-cli|check-runtime-auth)$/, 'instance.settings'],
  [['POST'], /^\/api\/instance\/actions\/(?:switch-mode|switch-runtime|upgrade-runtime)$/, 'instance.ops'],
  [['POST'], /^\/api\/settings\/timezone\/actions\/restart-services$/, 'instance.ops'],
  [['GET'], /^\/api\/groups$/, 'groups.read', 'groupList'],
  [['GET'], /^\/api\/groups\/counts$/, 'groups.counts', 'groupCounts'],
  [['GET'], /^\/api\/groups\/activity$/, 'groups.read', 'groupActivity'],
  [['GET', 'POST'], /^\/api\/groups\/naming-prompt$/, 'groups.settings'],
  [['GET'], /^\/api\/groups\/([^/]+)$/, 'groups.read', 'group'],
  [['GET'], /^\/api\/groups\/([^/]+)\/(runs|events|backlog|usage)$/, 'groups.read', 'groupPart'],
  [['GET'], /^\/api\/groups\/[^/]+\/messages$/, 'groups.read'],
  [['GET'], new RegExp(`^/api/groups/${GROUP}/restarts/${GROUP}$`), 'groups.read'],
  [['POST'], SANDBOX_GROUP_CONTROL_ROUTE, 'groups.control', 'groupControl'],
  [['POST'], /^\/api\/groups\/[^/]+\/actions\/(?:start|stop)$/, 'groups.control'],
  [['PUT'], new RegExp(`^/api/groups/${GROUP}/config$`), 'groups.settings'],
  [['PUT', 'DELETE'], new RegExp(`^/api/groups/${GROUP}/name$`), 'groups.settings'],
  [['GET'], /^\/api\/usage\/summary$/, 'usage.read', 'usageSummary'],
  [['GET'], /^\/api\/usage\/series$/, 'usage.read', 'usageSeries'],
  [['GET'], /^\/api\/usage\/pricing$/, 'usage.read'],
  [['GET'], /^\/api\/memory\/(?:entries|backlog)$/, 'memory.list'],
  [['GET'], /^\/api\/memory\/(?:file|git)$/, 'memory.read'],
  [['PUT'], /^\/api\/memory\/file$/, 'memory.write'],
  [['GET'], /^\/api\/schedules$/, 'schedules.read', 'scheduleList'],
  [['GET'], /^\/api\/schedules\/([^/]+)$/, 'schedules.read', 'schedule'],
  [['GET'], /^\/api\/schedules\/([^/]+)\/history$/, 'schedules.read', 'scheduleHistory'],
  [['POST'], new RegExp(`^/api/schedules(?:/${GROUP}/actions/(?:pause|resume))?$`), 'schedules.write'],
  [['PUT', 'DELETE'], new RegExp(`^/api/schedules/${GROUP}$`), 'schedules.write'],
  // A draft's deletion preview (GET .../drafts/<id>/deletion) is a deletion route, not conversation data.
  [['GET'], /^\/api\/conversations(?!\/drafts\/[^/]+\/deletion$)(?:\/.*)?$/, 'conversations.read'],
  [['POST'], /^\/api\/conversations\/[^/]+\/send$/, 'conversations.send'],
  [['PUT'], /^\/api\/conversations\/[^/]+\/read$/, 'conversations.mark_read'],
  [['GET'], /^\/api\/stream$/, STREAM_CARRIERS, 'stream'],
  [['GET'], /^\/api\/observer\/(?:status|history\/.+)$/, 'terminal.read'],
  [['GET'], /^\/observer\/(?:frame|stream)$/, 'terminal.control'],
  [['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], /^\/api\/observer\/leases(?:\/.*)?$/, 'terminal.control'],
  [['POST'], /^\/api\/observer\/(?:agent-size|install|enable|disable)$/, 'terminal.control'],
  [['DELETE'], /^\/api\/observer\/install$/, 'terminal.control'],
  [['GET'], /^\/api\/fleet$/, 'fleet.read'],
  [['GET'], /^\/api\/capabilities\/v1$/, ['stt.use', 'tts.use', 'infer.use']],
  [['POST'], /^\/api\/capabilities\/v1\/stt\/transcribe$/, 'stt.use'],
  [['POST'], /^\/api\/capabilities\/v1\/stt\/stream-ticket$/, 'stt.use'],
  [['GET'], /^\/api\/capabilities\/v1\/stt\/stream$/, 'stt.use'],
  [['POST'], /^\/api\/capabilities\/v1\/tts\/synthesize$/, 'tts.use'],
  [['POST'], /^\/api\/capabilities\/v1\/infer$/, 'infer.use'],
];

for (const [, , required] of ROUTE_PERMISSIONS) {
  for (const permission of [required].flat()) {
    if (!Object.hasOwn(DASHBOARD_PERMISSIONS, permission)) throw new Error(`Unknown Dashboard permission in route table: ${permission}`);
  }
}

export function normalizePath(pathname) {
  return String(pathname || '').replace(/\/{2,}/g, '/');
}

/** The permission a custom key needs, an array of alternatives, or null when no custom key may use the route. */
export function routePermission(method, pathname, searchParams = null) {
  pathname = normalizePath(pathname);
  const lookup = READ_METHODS.has(method) ? 'GET' : method;
  if (pathname === '/api/stream' && lookup === 'GET' && searchParams?.has('chat')) return 'conversations.read';
  for (const [methods, pattern, permission] of ROUTE_PERMISSIONS) {
    if (methods.includes(lookup) && pattern.test(pathname)) {
      return DASHBOARD_PERMISSIONS[permission]?.componentOnly ? null : permission;
    }
  }
  return null;
}

/** Component routes use the shared permission, with a metrics-only exception for single-session Origin. */
export function componentRoute(method, pathname, { single = false } = {}) {
  for (const [methods, pattern, permission, handler] of ROUTE_PERMISSIONS) {
    if (!methods.includes(method)) continue;
    const params = pattern.exec(pathname);
    if (!params) continue;
    if (!handler) return null;
    if (single && pathname === SANDBOX_ORIGIN_METRICS.path && method === 'GET') {
      return { permission: SANDBOX_ORIGIN_METRICS.action, handler: 'originMetrics', params: [] };
    }
    return { permission, handler, params: params.slice(1) };
  }
  return null;
}

export const STREAM_EVENT_PERMISSIONS = Object.freeze({
  instance: 'instance.read',
  groups: 'groups.counts',
  history_changed: 'groups.counts',
  fleet: 'fleet.read',
  metric_update: 'usage.read',
});

export function dashboardStreamEventAllowed(eventType, hasPermission) {
  return Object.hasOwn(STREAM_EVENT_PERMISSIONS, eventType) && hasPermission(STREAM_EVENT_PERMISSIONS[eventType]);
}
