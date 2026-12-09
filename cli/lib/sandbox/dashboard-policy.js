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
const scoped = new Set(['groups.read', 'schedules.read']);

export function dashboardRouteGrant(method, pathname, component) {
  if (method !== 'GET' || !/^\/[a-zA-Z0-9/_.:%-]{1,240}$/.test(pathname)) return null;
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return null; }
  if (decoded.split('/').length !== pathname.split('/').length ||
      !/^\/[a-zA-Z0-9/_.:-]+$/.test(decoded) ||
      decoded.split('/').some(part => part === '.' || part === '..')) return null;
  const key = exact.get(pathname) ?? (groups.test(pathname) ? 'groups.read' : schedules.test(pathname) ? 'schedules.read' : null);
  if (!key) return null;
  return { source: 'dashboardApi', key, ...(scoped.has(key) ? { scope: { channel: component } } : {}) };
}

export function dashboardRequestDecision(method, url, component) {
  const [pathname, query = ''] = url.split(/\?(.*)/s, 2);
  const target = method + ' ' + (pathname.startsWith('/') && pathname.length <= 241 ? pathname : '/');
  const grant = dashboardRouteGrant(method, pathname, component);
  if (!grant) return { target, reasonCode: 'API_NOT_REGISTERED' };
  const params = new URLSearchParams(query);
  const group = groups.exec(pathname);
  if ((grant.key === 'stream.read' && params.has('chat')) ||
      params.getAll('channel').some(value => value !== component)) {
    return { target, reasonCode: 'CROSS_CHANNEL_FORBIDDEN' };
  }
  if (grant.key !== 'groups.read') return { target, grant };
  const requested = [...params.getAll('ids'), ...params.getAll('groups')]
    .flatMap(value => value.split(',').map(item => item.trim()));
  if (group && !exact.has(pathname)) requested.push(decodeURIComponent(group[1]));
  return { target, grant, groups: [...new Set(requested)] };
}
