import { isDeepStrictEqual } from 'node:util';
import { rpcError } from './gateway-http.js';
import { allows } from './policy.js';
import { validateComponentProfile } from './profile.js';
import { dashboardApiAction } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';

export const permissionGroups = [
  { kind: 'env', grant: 'env', label: 'Environment variable access' },
  { kind: 'domain', grant: 'domains', label: 'Outbound network domain' },
  { kind: 'route', grant: 'publicWeb', label: 'Public web route' },
  { kind: 'dashboard', grant: 'dashboardApi', label: 'Dashboard API action' },
];

function additions(old, next) {
  return next.filter(value => !old.some(existing => isDeepStrictEqual(existing, value)));
}

export function addedPermissions(previous, next, current) {
  const grants = {};
  grants.env = additions(previous.requests.env, next.requests.env).filter(name => !current.env.allowNames.includes(name));
  grants.domains = additions(previous.requests.domains, next.requests.domains)
    .filter(domain => !allows(current, { source: 'network', key: domain.toLowerCase() }));
  grants.publicWeb = additions(previous.requests.publicWeb, next.requests.publicWeb)
    .filter(route => !current.publicWeb.enabled || !current.publicWeb.routes.includes(route));
  const requestedDashboard = preview => preview.dashboardApi.filter(item => item.requested).map(({ action, scope }) =>
    scope ? { action, scope } : { action });
  grants.dashboardApi = additions(requestedDashboard(previous), requestedDashboard(next))
    .filter(({ action, scope }) => !allows(current, { source: 'dashboardApi', key: action, scope }));

  // With the owner's proxy resolution on, an approved listed domain is also resolved and reached by the upstream proxy.
  // "*" never goes to the proxy (proxyResolves), so only a listed domain carries the mark.
  const proxied = current.network.proxyResolve === true;
  return permissionGroups.flatMap(({ kind, grant }) => grants[grant].map(value => {
    const key = kind === 'dashboard' ? value.action + (value.scope ? `@${value.scope.channel}` : '') : value;
    const proxyResolve = proxied && kind === 'domain' && value !== '*';
    return { id: `${kind}:${key}`, kind, value, ...(proxyResolve && { proxyResolve }) };
  }));
}

export function describePermissionItems(items, { sandbox }) {
  return items.map(item => {
    const action = item.kind === 'dashboard' ? dashboardApiAction(item.value.action) : null;
    return {
      ...item, sensitive: action?.sensitive ?? false,
      ...(item.kind === 'domain' && item.value === '*' && { wildcard: true }),
      ...(!sandbox && action?.hostDefault && { hostDefault: true }),
      ...(!sandbox && item.kind !== 'dashboard' && { enforced: false }),
    };
  });
}

export function selectPermissionItems(items, declines, { sandbox }) {
  const selectable = items.filter(item => sandbox || (item.kind === 'dashboard' && !item.hostDefault));
  const invalid = declines.find(id => !selectable.some(item => item.id === id));
  if (invalid) {
    throw Object.assign(new Error(`Permission item cannot be declined: ${invalid}`), { code: 'invalid_decline' });
  }
  return { selectable, selected: selectable.filter(item => !declines.includes(item.id)) };
}

export function formatPermissionItems(items, declines = []) {
  return items.map(item => {
    const details = [];
    if (item.wildcard) details.push('all public domains');
    if (item.sensitive) details.push('sensitive');
    if (item.hostDefault) details.push('enabled by default');
    else if (item.enforced === false) details.push('unrestricted on Host');
    else details.push(declines.includes(item.id) ? 'declined' : 'selected');
    return `- ${item.id} (${details.join(', ')})`;
  }).join('\n');
}

export function applyPermissions(root, name, current, items) {
  const grants = Object.fromEntries(permissionGroups.map(({ kind, grant }) =>
    [grant, items.filter(item => item.kind === kind).map(item => item.value)]));
  const profile = structuredClone(current);
  profile.env.allowNames.push(...new Set(grants.env));
  profile.network.allowDomains.push(...new Set(grants.domains));
  if (grants.publicWeb.length) profile.publicWeb.enabled = true;
  profile.publicWeb.routes = [...new Set([...profile.publicWeb.routes, ...grants.publicWeb])];
  profile.dashboardApi.push(...grants.dashboardApi);
  try {
    return { targetProfile: validateComponentProfile(profile, { root, name }), grants };
  } catch (error) {
    if (error.code === 'INVALID_SANDBOX_PROFILE') throw rpcError(400, error.code);
    throw error;
  }
}
