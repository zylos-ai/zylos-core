import path from 'node:path';
import { readConfigStrict } from '../config-store.js';
import { dashboardApiAction } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';
import { componentRoute, fullComponentGrant, SANDBOX_ORIGIN_METRICS } from '../../../skills/dashboard/public/js/wb/dashboard-routes.js';

function checkedRoute(method, pathname, single, options = {}) {
  if (!/^\/[a-zA-Z0-9/_.:%-]{1,240}$/.test(pathname)) return null;
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return null; }
  if (decoded.split('/').length !== pathname.split('/').length ||
      !/^\/[a-zA-Z0-9/_.:-]+$/.test(decoded) ||
      decoded.split('/').some(part => part === '.' || part === '..')) return null;
  if (method === 'GET' && pathname === '/api/host/grants') return { handler: 'grants' };
  const full = fullComponentGrant(method, options.url ?? pathname, options.grants ?? []);
  return full ? { full } : componentRoute(method, pathname, { single });
}

function routeGrant(key, component) {
  return { source: 'dashboardApi', key, ...(dashboardApiAction(key)?.scoped ? { scope: { channel: component } } : {}) };
}

export function dashboardRouteGrant(method, pathname, component, { single = false } = {}) {
  const route = checkedRoute(method, pathname, single);
  return route?.permission ? routeGrant(route.permission, component) : null;
}

/**
 * True only when `<root>/.zylos/config.json` is readable and explicitly sets `session_mode: "single"`, the reading
 * Dashboard's internal channel uses. A missing file or key, `multi`, an invalid value or an unreadable file is false.
 */
export function explicitSingleSession(root) {
  const result = readConfigStrict(path.join(root, '.zylos', 'config.json'));
  return result.state === 'ok' && Object.hasOwn(result.config, 'session_mode') && result.config.session_mode === 'single';
}

/**
 * `singleSession()` is consulted only for `GET /api/groups/origin`: when it returns true, that literal path is
 * Origin's metrics view under the unscoped metrics grant; anything else, a failure included, keeps the group read rules.
 */
export function dashboardRequestDecision(method, url, component, { singleSession, grants } = {}) {
  const [pathname, query = ''] = url.split(/\?(.*)/s, 2);
  const target = method + ' ' + (pathname.startsWith('/') && pathname.length <= 241 ? pathname : '/');
  const originMetrics = method === 'GET' && pathname === SANDBOX_ORIGIN_METRICS.path && confirmed(singleSession);
  const route = checkedRoute(method, pathname, originMetrics, { grants, url });
  if (route?.handler === 'grants') return { target, grant: { source: 'dashboardGrants' } };
  if (route?.full) return { target, grant: { source: 'dashboardApi', key: route.full.action, scope: route.full.scope } };
  if (!route) return { target, reasonCode: 'API_NOT_REGISTERED' };
  const grant = routeGrant(route.permission, component);
  const params = new URLSearchParams(query);
  if ((route.handler === 'stream' && params.has('chat')) ||
      params.getAll('channel').some(value => value !== component)) {
    return { target, reasonCode: 'CROSS_CHANNEL_FORBIDDEN' };
  }
  if (grant.key === 'groups.control') {
    const [id] = route.params;
    const key = decodeURIComponent(id);
    if (key === 'origin') return { target, reasonCode: 'CROSS_CHANNEL_FORBIDDEN' };
    return { target, grant, groups: [key] };
  }
  if (grant.key !== 'groups.read') return { target, grant };
  const requested = [...params.getAll('ids'), ...params.getAll('groups')]
    .flatMap(value => value.split(',').map(item => item.trim()));
  if (route.params.length) requested.push(decodeURIComponent(route.params[0]));
  return { target, grant, groups: [...new Set(requested)] };
}

function confirmed(reader) {
  try { return reader?.() === true; } catch { return false; }
}
