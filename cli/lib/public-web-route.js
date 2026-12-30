const reservedPaths = ['/health', '/console', '/dashboard', '/sandbox'];
export const coversPath = (parent, child) => parent === '/' || child === parent || child.startsWith(parent + '/');
const overlapsPath = (a, b) => coversPath(a, b) || coversPath(b, a);
export const literalPath = /^\/(?:[a-z0-9._~-]+\/)*[a-z0-9._~-]+$/i;

export function publicWebRouteConflict(component, route, caddyfile = '') {
  if (route === '/' || reservedPaths.some(reserved => coversPath(reserved, route.toLowerCase()))) {
    return `Public web route ${route} is reserved.`;
  }
  if (!coversPath('/' + component, route)) return `Public web route ${route} must be under /${component}.`;
  if (!literalPath.test(route) || route.split('/').some(part => part === '.' || part === '..')) {
    return `Public web route ${route} must be a literal URL path.`;
  }
  const wanted = route.toLowerCase();
  let owner;
  for (const line of caddyfile.split('\n')) {
    const marker = /^\s*# (BEGIN|END) zylos-component:(\S+)\s*$/.exec(line);
    if (marker) {
      owner = marker[1] === 'BEGIN' ? marker[2] : undefined;
      continue;
    }
    if (!owner || owner === component) continue;
    const [directive, ...tokens] = line.trim().split(/\s+/);
    if (directive !== 'handle' && directive !== 'handle_path' && directive !== 'redir') continue;
    const matcher = tokens[0]?.replace(/^"(.*)"$/, '$1').toLowerCase();
    if (!matcher?.startsWith('/')) continue;
    const star = matcher.indexOf('*');
    const base = (star === -1 ? matcher : matcher.slice(0, star)).replace(/\/$/, '') || '/';
    if (overlapsPath(base, wanted) || (star !== -1 && !matcher.slice(0, star).endsWith('/') && wanted.startsWith(base))) {
      return `Public web route ${route} overlaps a route for ${owner}.`;
    }
  }
}
