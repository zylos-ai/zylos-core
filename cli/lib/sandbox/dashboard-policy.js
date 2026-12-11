import path from 'node:path';
import { readConfigStrict } from '../config-store.js';
import { SANDBOX_GROUP_CONTROL_ROUTE, SANDBOX_ORIGIN_METRICS } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';

const exact = new Map([
  ['/api/health', 'instance.read'],
  ['/api/health/ready', 'instance.read'],
  ['/api/instance', 'instance.read'],
  ['/api/instance/resources', 'instance.read'],
  ['/api/groups', 'groups.read'],
  ['/api/groups/counts', 'groups.counts'],
  ['/api/groups/activity', 'groups.read'],
  ['/api/usage/summary', 'usage.read'],
  ['/api/usage/series', 'usage.read'],
  ['/api/schedules', 'schedules.read'],
  ['/api/stream', 'stream.read'],
]);

const groups = /^\/api\/groups\/([^/]+)(?:\/(?:runs|events|backlog|usage))?$/;
const schedules = /^\/api\/schedules\/([^/]+)(?:\/history)?$/;
const scoped = new Set(['groups.read', 'groups.control', 'schedules.read']);

export function dashboardRouteGrant(method, pathname, component) {
  if (!/^\/[a-zA-Z0-9/_.:%-]{1,240}$/.test(pathname)) return null;
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return null; }
  if (decoded.split('/').length !== pathname.split('/').length ||
      !/^\/[a-zA-Z0-9/_.:-]+$/.test(decoded) ||
      decoded.split('/').some(part => part === '.' || part === '..')) return null;
  let key;
  if (method === 'GET') {
    key = exact.get(pathname) ?? (groups.test(pathname) ? 'groups.read' : schedules.test(pathname) ? 'schedules.read' : null);
  } else if (method === 'POST' && SANDBOX_GROUP_CONTROL_ROUTE.test(pathname)) {
    key = 'groups.control';
  }
  if (!key) return null;
  return { source: 'dashboardApi', key, ...(scoped.has(key) ? { scope: { channel: component } } : {}) };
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
export function dashboardRequestDecision(method, url, component, { singleSession } = {}) {
  const [pathname, query = ''] = url.split(/\?(.*)/s, 2);
  const target = method + ' ' + (pathname.startsWith('/') && pathname.length <= 241 ? pathname : '/');
  const originMetrics = method === 'GET' && pathname === SANDBOX_ORIGIN_METRICS.path && confirmed(singleSession);
  const grant = originMetrics
    ? { source: 'dashboardApi', key: SANDBOX_ORIGIN_METRICS.action }
    : dashboardRouteGrant(method, pathname, component);
  if (!grant) return { target, reasonCode: 'API_NOT_REGISTERED' };
  const params = new URLSearchParams(query);
  const group = groups.exec(pathname);
  if ((grant.key === 'stream.read' && params.has('chat')) ||
      params.getAll('channel').some(value => value !== component)) {
    return { target, reasonCode: 'CROSS_CHANNEL_FORBIDDEN' };
  }
  if (grant.key === 'groups.control') {
    const [, id] = SANDBOX_GROUP_CONTROL_ROUTE.exec(pathname);
    const key = decodeURIComponent(id);
    if (key === 'origin') return { target, reasonCode: 'CROSS_CHANNEL_FORBIDDEN' };
    return { target, grant, groups: [key] };
  }
  if (grant.key !== 'groups.read') return { target, grant };
  const requested = [...params.getAll('ids'), ...params.getAll('groups')]
    .flatMap(value => value.split(',').map(item => item.trim()));
  if (group && !exact.has(pathname)) requested.push(decodeURIComponent(group[1]));
  return { target, grant, groups: [...new Set(requested)] };
}

function confirmed(reader) {
  try { return reader?.() === true; } catch { return false; }
}
