import { DASHBOARD_PERMISSIONS, INFER_DEFAULT_QUOTA, INFER_QUOTA_LIMITS } from './api-key-permissions.js';
import { componentRoute } from './dashboard-routes.js';

// Component sandbox profiles (~/zylos/sandbox/profiles/components/<name>.json): the shape, the field groups and the
// Dashboard API tiers. The server validates writes with these rules (src/lib/sandbox/) and the components page draws
// the profile drawer from the same lists, so the two cannot disagree.

export const PROFILE_FIELDS = Object.freeze(['schemaVersion', 'kind', 'name', 'enabled', 'autoUpgrade', 'mount', 'env',
  'network', 'dashboardApi', 'messaging', 'control', 'publicWeb', 'hooks']);

/** Channel grants: the gateway applies them on reload, no restart. Revoking one closes the long-lived connections. */
export const CHANNEL_FIELDS = Object.freeze(['network', 'dashboardApi', 'messaging', 'control', 'autoUpgrade']);
/** Launch boundary: bwrap reads these when the component starts, so a change waits for a restart. */
export const BOUNDARY_FIELDS = Object.freeze(['enabled', 'mount', 'env', 'publicWeb', 'hooks']);

/**
 * Dashboard API grants in three tiers. Tier 1 is selected by default; tier 2 is off until the owner ticks it, and the
 * sensitive ones need a second confirmation; tier 3 can never be granted and is only listed so the owner sees it.
 */
const componentActions = Object.entries(DASHBOARD_PERMISSIONS).flatMap(([action, entry]) =>
  entry ? [Object.freeze({ action, ...entry })] : []);
export const DASHBOARD_API_TIERS = Object.freeze({
  1: Object.freeze(componentActions.filter(entry => entry.tier === 1)),
  2: Object.freeze(componentActions.filter(entry => entry.tier === 2)),
});
export const DASHBOARD_API_FORBIDDEN = Object.freeze(['/api/sandbox/*', '/api/keys/*', '/api/auth/token']);
const API_ACTIONS = new Map(componentActions.map(entry => [entry.action, entry]));

export function canonicalGrants(grants) {
  const byAction = new Map();
  for (const grant of grants) {
    const previous = byAction.get(grant.action);
    if (!previous || grant.scope?.channel === '*' || (!previous.quota && grant.quota)) {
      byAction.set(grant.action, grant);
    }
  }
  return [...byAction.values()];
}
export const DASHBOARD_API_ACTIONS = Object.freeze([...API_ACTIONS.keys()]);

export function dashboardApiAction(action) {
  return API_ACTIONS.get(action) ?? null;
}

const IDENTIFIER = /^[a-z0-9][a-z0-9._-]{0,95}$/;
const ACTION = /^[a-z][a-zA-Z0-9]*(?:[._-][a-zA-Z0-9]+)*$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DOMAIN = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const MAX_LIST = 200;
// Mirrors the C4 session-group grammar. Actual ownership and existence are checked by Core.
const HOSTED_TARGET = /^(?!(?:origin|void|internal)(?::|$))[a-z][a-z0-9_-]{0,31}(?::[A-Za-z0-9][A-Za-z0-9_.:-]{0,94})?$/;

export class ProfileError extends Error {
  constructor(field, code = 'invalid_profile') {
    super(`Invalid sandbox profile field ${field}`);
    this.code = code;
    this.field = field;
  }
}

const isText = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value);
const validHostedTarget = value => isText(value) && HOSTED_TARGET.test(value);
const isPlain = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

/** An absolute path without empty, "." or ".." parts and without a trailing slash. */
export function isNormalizedPath(value) {
  return isText(value) && value.startsWith('/') && !value.includes('//') && !value.endsWith('/') &&
    !value.split('/').some(part => part === '.' || part === '..');
}

const isDomainPattern = value => isText(value) && DOMAIN.test(value);
/** Whether an allowDomains rule matches a lower-case host name: "*" any name, "*.x" a subdomain of x, else exactly. */
export function domainRuleMatches(value, domain) {
  const rule = value.toLowerCase();
  if (rule === '*') return true;
  return rule.startsWith('*.') ? domain.endsWith(rule.slice(1)) : domain === rule;
}

/**
 * Whether the gateway hands this host name to the upstream proxy to resolve, instead of resolving it on the host and
 * connecting to a checked public address. Only the owner sets network.proxyResolve; it has an effect only when an
 * upstream proxy for the request kind is configured, and only for names an entry other than "*" allows. A name allowed only by "*" is
 * still resolved on the host and checked, so "*" cannot reach host or private services through the proxy. The gateway
 * cannot see the address the proxy connects to, so a listed name that resolves to a loopback or private address is
 * reachable.
 */
export const proxyResolves = (profile, domain) => profile?.network?.proxyResolve === true &&
  profile.network.allowDomains.some(rule => rule !== '*' && domainRuleMatches(rule, domain));
export const validDomain = value => value === '*' || isDomainPattern(value);
export const validEnvName = value => isText(value) && ENV_NAME.test(value);
export const validIdentifier = value => isText(value) && IDENTIFIER.test(value);
export const validAction = value => isText(value) && ACTION.test(value);

const covers = (parent, child) => child === parent || child.startsWith(parent + '/');
// Readable inside the sandbox once granted, so each one needs the owner's second look: credentials, the agent's own
// data and other tools' settings. Which paths can never be mounted is Core's decision (validateComponentProfile).
const SENSITIVE_PARTS = ['.ssh', 'c4.db', 'memory'];
const SENSITIVE_HOME = ['.aws', '.azure', '.config', '.docker', '.gnupg', '.kube', '.netrc', '.npmrc', '.git-credentials',
  '.pgpass', '.claude', '.codex'];

/** Whether granting a mount needs the owner's second confirmation. */
export function isSensitiveMount(file, { root, home } = {}) {
  if (!isText(file)) return false;
  if (file.split('/').some(part => SENSITIVE_PARTS.includes(part) || part.startsWith('.env'))) return true;
  if (root && covers(root, file)) return true;
  if (home && (file === home || SENSITIVE_HOME.some(name => covers(`${home}/${name}`, file)))) return true;
  return false;
}

/** Whether a Dashboard API grant needs the owner's second confirmation. */
export function isSensitiveGrant(grant) {
  return dashboardApiAction(grant?.action)?.sensitive === true;
}

export const grantKey = grant => `${grant.action}\u0000${grant.scope?.channel ?? ''}`;

function list(value, field, check) {
  if (!Array.isArray(value) || value.length > MAX_LIST) throw new ProfileError(field);
  value.forEach((entry, index) => { if (!check(entry)) throw new ProfileError(`${field}[${index}]`); });
  if (new Set(value.map(entry => (typeof entry === 'string' ? entry : JSON.stringify(entry)))).size !== value.length) {
    throw new ProfileError(field, 'duplicate_entry');
  }
  return value;
}

function shape(value, field, keys, optional = []) {
  if (!isPlain(value)) throw new ProfileError(field);
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new ProfileError(`${field}.${key}`, 'unknown_field');
  for (const key of keys) if (!optional.includes(key) && !Object.hasOwn(value, key)) throw new ProfileError(`${field}.${key}`);
  return value;
}

function bool(value, field) {
  if (typeof value !== 'boolean') throw new ProfileError(field);
}

function validateQuota(quota, field) {
  const keys = Object.keys(INFER_QUOTA_LIMITS);
  shape(quota, field, keys);
  for (const key of keys) {
    const value = quota[key];
    const { min, max } = INFER_QUOTA_LIMITS[key];
    if (!Number.isInteger(value) || value < min || value > max) throw new ProfileError(`${field}.${key}`);
  }
}

export function validInferQuota(quota) {
  try { validateQuota(quota, 'quota'); return true; }
  catch (error) { if (!(error instanceof ProfileError)) throw error; return false; }
}

export const inferQuotaAbove = (requested, effective = INFER_DEFAULT_QUOTA) =>
  Boolean(requested && (requested.rpm > effective.rpm || requested.concurrency > effective.concurrency));

export function inferQuotaStatus(grants, requests) {
  const approved = grants.find(grant => grant.action === 'infer.use')?.quota;
  return {
    effective: approved ?? INFER_DEFAULT_QUOTA,
    source: approved ? 'approved' : 'default',
    requested: requests.find(grant => grant.action === 'infer.use')?.requestedQuota ?? null,
  };
}

function dashboardGrant(grant, field, { name, removed } = {}) {
  const fields = dashboardApiAction(grant?.action)?.quota || removed ? ['scope', 'quota'] : ['scope'];
  shape(grant, field, ['action', ...fields], fields);
  if (!validAction(grant.action)) throw new ProfileError(`${field}.action`);
  const known = dashboardApiAction(grant.action);
  if (!known) {
    if (removed) {
      if (Object.hasOwn(grant, 'scope')) {
        shape(grant.scope, `${field}.scope`, ['channel']);
        if (grant.scope.channel !== '*' && !validIdentifier(grant.scope.channel)) throw new ProfileError(`${field}.scope.channel`);
      }
      return 'unknown action';
    }
    throw new ProfileError(`${field}.action`, 'forbidden_dashboard_api');
  }
  if (known.scoped) {
    if (removed && !Object.hasOwn(grant, 'scope')) return 'missing channel scope';
    shape(grant.scope, `${field}.scope`, ['channel'], removed ? ['channel'] : []);
    if (removed && !Object.hasOwn(grant.scope, 'channel')) return 'missing channel scope';
    if (grant.scope.channel !== '*' && !validIdentifier(grant.scope.channel)) {
      if (removed && typeof grant.scope.channel === 'string') return 'invalid channel scope';
      throw new ProfileError(`${field}.scope.channel`);
    }
    if (name !== undefined && grant.scope.channel !== '*' && grant.scope.channel !== name) {
      if (removed) return 'different channel scope';
      throw new ProfileError(`${field}.scope.channel`);
    }
  } else if (Object.hasOwn(grant, 'scope')) {
    if (removed) {
      shape(grant.scope, `${field}.scope`, ['channel']);
      if (typeof grant.scope.channel === 'string') return 'unexpected channel scope';
    }
    throw new ProfileError(`${field}.scope`);
  }
}

/**
 * Validate a whole component profile against the locked schema. Unknown fields anywhere are refused, so there is no
 * place for raw bwrap arguments, and Dashboard API grants are limited to the tier 1 and 2 actions. Mount paths are only
 * checked for form here; the server also runs Core's validateComponentProfile, which owns the forbidden paths.
 * Returns the profile with autoUpgrade defaulted to false.
 */
export function validateProfile(profile, { name } = {}) {
  return checkProfile(profile, name);
}

export function repairDashboardGrants(profile, { name } = {}) {
  const removed = [];
  return { profile: checkProfile(profile, name, removed), removed };
}

function checkProfile(profile, name, removed) {
  shape(profile, 'profile', PROFILE_FIELDS, ['autoUpgrade']);
  if (profile.schemaVersion !== 1) throw new ProfileError('schemaVersion');
  if (profile.kind !== 'component') throw new ProfileError('kind');
  if (!validIdentifier(profile.name) || (name !== undefined && profile.name !== name)) throw new ProfileError('name');
  bool(profile.enabled, 'enabled');
  if (Object.hasOwn(profile, 'autoUpgrade')) bool(profile.autoUpgrade, 'autoUpgrade');

  shape(profile.mount, 'mount', ['extraReadOnly', 'extraReadWrite', 'persistentHome']);
  bool(profile.mount.persistentHome, 'mount.persistentHome');
  for (const key of ['extraReadOnly', 'extraReadWrite']) list(profile.mount[key], `mount.${key}`, isNormalizedPath);
  shape(profile.env, 'env', ['allowNames']);
  list(profile.env.allowNames, 'env.allowNames', validEnvName);
  shape(profile.network, 'network', ['allowDomains', 'proxyResolve'], ['proxyResolve']);
  list(profile.network.allowDomains, 'network.allowDomains', validDomain);
  if (Object.hasOwn(profile.network, 'proxyResolve')) bool(profile.network.proxyResolve, 'network.proxyResolve');

  if (!Array.isArray(profile.dashboardApi) || profile.dashboardApi.length > MAX_LIST) throw new ProfileError('dashboardApi');
  const keys = new Set();
  const retained = [];
  profile.dashboardApi.forEach((grant, index) => {
    const field = `dashboardApi[${index}]`;
    const reason = dashboardGrant(grant, field, { name: profile.name, removed });
    const key = grantKey(grant);
    if (reason || keys.has(key)) {
      if (!removed) throw new ProfileError('dashboardApi', 'duplicate_entry');
      removed.push({ index, action: grant.action, reason: reason || 'duplicate grant' });
      return;
    }
    keys.add(key);
    if (Object.hasOwn(grant, 'quota')) {
      try {
        if (!dashboardApiAction(grant.action).quota) throw new ProfileError(`${field}.quota`, 'unknown_field');
        validateQuota(grant.quota, `${field}.quota`);
      } catch (error) {
        if (!removed || !(error instanceof ProfileError)) throw error;
        removed.push({ index, action: grant.action, reason: 'invalid quota' });
        const { quota, ...withoutQuota } = grant;
        retained.push(withoutQuota);
        return;
      }
    }
    retained.push(grant);
  });
  shape(profile.messaging, 'messaging', ['outboundChannels']);
  list(profile.messaging.outboundChannels, 'messaging.outboundChannels', validIdentifier);
  shape(profile.control, 'control', ['allowActions', 'hostedTargets'], ['hostedTargets']);
  list(profile.control.allowActions, 'control.allowActions', validAction);
  const hostedTargets = Object.hasOwn(profile.control, 'hostedTargets')
    ? list(profile.control.hostedTargets, 'control.hostedTargets', validHostedTarget) : [];
  const control = { allowActions: profile.control.allowActions };
  // Omitting an empty list also makes the profile readable by versions before hosted grants.
  if (hostedTargets.length) control.hostedTargets = hostedTargets;
  shape(profile.publicWeb, 'publicWeb', ['enabled', 'routes']);
  bool(profile.publicWeb.enabled, 'publicWeb.enabled');
  list(profile.publicWeb.routes, 'publicWeb.routes', value => value === '/' || isNormalizedPath(value));
  shape(profile.hooks, 'hooks', ['approved']);
  list(profile.hooks.approved, 'hooks.approved', validAction);
  return { ...profile, control, dashboardApi: retained, autoUpgrade: profile.autoUpgrade ?? false };
}

/** The profile a component gets before the owner changes anything: off, nothing extra, instance.read, and sending to its own channel. */
export function defaultProfile(name) {
  return {
    schemaVersion: 1, kind: 'component', name, enabled: false, autoUpgrade: false,
    mount: { extraReadOnly: [], extraReadWrite: [], persistentHome: false },
    env: { allowNames: [] }, network: { allowDomains: [] },
    dashboardApi: [{ action: 'instance.read' }], messaging: { outboundChannels: validIdentifier(name) ? [name] : [] },
    control: { allowActions: [] }, publicWeb: { enabled: false, routes: [] }, hooks: { approved: [] },
  };
}

// Order-independent comparison of one field: lists are compared as sets.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).sort().join(',')}]`;
  if (isPlain(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value ?? null);
}

/** Which groups a saved change touches: { channel, boundary } field names that differ. */
export function profileChanges(before, after) {
  const differs = field => canonical(before?.[field] ?? (field === 'autoUpgrade' ? false : null)) !==
    canonical(after?.[field] ?? (field === 'autoUpgrade' ? false : null));
  return { channel: CHANNEL_FIELDS.filter(differs), boundary: BOUNDARY_FIELDS.filter(differs) };
}

/** The part of a profile a running sandbox was started with; Core hashes exactly this object into profileHash. */
export function launchProjection(profile) {
  return Object.fromEntries(BOUNDARY_FIELDS.map(field => [field, profile[field]]));
}

const SYSTEM_PACKAGES_FIELD = 'system_packages';

export function declaredInstallation(frontmatter) {
  const declaredService = frontmatter?.lifecycle?.service;
  const service = isPlain(declaredService) && typeof declaredService.entry === 'string' &&
    declaredService.entry.trim().length > 0 && (declaredService.type === undefined || declaredService.type === 'pm2');
  const sandboxSection = Object.hasOwn(frontmatter ?? {}, 'sandbox');
  const sandbox = frontmatter?.sandbox;
  const packagesDeclared = isPlain(sandbox) && Object.hasOwn(sandbox, SYSTEM_PACKAGES_FIELD);
  const packages = packagesDeclared ? sandbox[SYSTEM_PACKAGES_FIELD] : null;
  const packageNames = manager => Array.isArray(packages?.[manager])
    ? packages[manager].filter(isText)
    : [];
  const systemPackages = packagesDeclared ? { apt: packageNames('apt'), pip: packageNames('pip') } : null;
  const persistentHome = isPlain(sandbox) && sandbox.persistent_home === true;
  return { service, sandboxSection, systemPackages, persistentHome };
}

/**
 * The grants a component asks for in its SKILL.md `sandbox:` block (env, domains, dashboard_api, public_web.routes).
 * Only known tier-2 Dashboard API actions are kept; "own_channel" means the component's own channel, its name. Public
 * web routes are read the way Core reads them for upgrade requests: `public_web.routes`, keeping "/" and normalized paths.
 */
export function requestedGrants(sandbox, name) {
  const out = { env: [], domains: [], dashboardApi: [], publicWeb: [] };
  if (!isPlain(sandbox)) return out;
  const strings = (value, check) => (Array.isArray(value) ? [...new Set(value.filter(check))] : []);
  out.env = strings(sandbox.env, validEnvName);
  out.domains = strings(sandbox.domains, validDomain).map(domain => domain.toLowerCase());
  out.publicWeb = strings(sandbox.public_web?.routes, route => route === '/' || isNormalizedPath(route));
  for (const entry of Array.isArray(sandbox.dashboard_api) ? sandbox.dashboard_api : []) {
    const raw = typeof entry === 'string' ? { action: entry } : entry;
    const known = dashboardApiAction(raw?.action);
    if (!known || raw.action === 'instance.read') continue;
    let grant = { action: raw.action };
    if (known.scoped) {
      const channel = raw.scope === 'own_channel' ? name : raw.scope?.channel;
      if (channel !== name || channel === '*') continue;
      grant = { action: raw.action, scope: { channel } };
    }
    try { dashboardGrant(grant, 'sandbox.dashboardApi', { name }); }
    catch { continue; }
    if (known.quota && validInferQuota(raw.quota)) grant.requestedQuota = raw.quota;
    if (!out.dashboardApi.some(item => grantKey(item) === grantKey(grant))) out.dashboardApi.push(grant);
  }
  return out;
}

export const SANDBOX_GROUP_CONTROL_LIMIT = 4096;

/** The Dashboard API action a refused "<METHOD> <pathname>" maps to, or null when it has no grant. */
export function dashboardApiRoute(target) {
  const match = /^([A-Z]+) (\/\S*)$/.exec(String(target ?? '').trim());
  if (!match) return null;
  const [, method, pathname] = match;
  if (pathname.split('/').some(part => part === '.' || part === '..')) return null;
  const route = componentRoute(method, pathname, { single: true });
  if (route?.handler === 'groupPart' && ['counts', 'activity'].includes(route.params[0])) return null;
  // Grantable Origin refusals exist only in single-session mode. For streams, offer the default carrier.
  return [route?.permission].flat()[0] ?? null;
}

/**
 * The profile rule a grantable denied entry adds for component `name`, or null when this kind of refusal has no grant.
 * network.connect targets are hosts; dashboard.api targets go through the route table above, and the
 * scoped reads are granted for the component's own channel only. A hosted notice is granted for its exact source group.
 */
export function rpcDeniedGrant(entry) {
  if (entry?.reasonCode !== 'RPC_NOT_ALLOWED') return null;
  if (entry.action === 'c4.control' && entry.target === 'enqueue') {
    return { field: 'control.allowActions', value: 'enqueue' };
  }
  if (entry.action === 'component.upgrade' && entry.target === 'upgrade') {
    return { field: 'autoUpgrade', value: true, sensitive: true };
  }
  return null;
}

export function deniedGrant(entry, name) {
  if (entry?.reasonCode === 'RPC_NOT_ALLOWED') return rpcDeniedGrant(entry);
  const target = String(entry?.target ?? '').trim();
  if (entry?.action === 'c4.control') {
    return entry.grantable === true && entry.reasonCode === 'CROSS_CHANNEL_FORBIDDEN' && validHostedTarget(entry.target)
      ? { field: 'control.hostedTargets', value: entry.target } : null;
  }
  if (entry?.action === 'network.connect') {
    const host = target.toLowerCase();
    return isDomainPattern(host) && !host.startsWith('*.') ? { field: 'network.allowDomains', value: host } : null;
  }
  if (entry?.action === 'dashboard.api') {
    const action = dashboardApiRoute(target);
    if (!action) return null;
    const known = dashboardApiAction(action);
    if (!known.scoped) return { field: 'dashboardApi', value: { action }, sensitive: known.sensitive };
    return validIdentifier(name) ? { field: 'dashboardApi', value: { action, scope: { channel: name } }, sensitive: known.sensitive } : null;
  }
  return null;
}

export function lookupDeniedGrant(entries, id, registry) {
  const entry = entries.find(item => item?.id === id);
  if (!entry) return { error: 'denied_entry_not_found', status: 404, message: 'This denied request is no longer listed.' };
  if (entry.grantable !== true) {
    return { error: 'not_grantable', status: 403, message: 'This request crosses a fixed sandbox boundary and cannot be granted.' };
  }
  const name = typeof entry.source === 'string' && entry.source.startsWith('component:') ? entry.source.slice(10) : null;
  if (!validIdentifier(name) || !Object.hasOwn(registry, name)) {
    return { error: 'unknown_component', status: 404, message: 'This component is not installed.' };
  }
  const grant = deniedGrant(entry, name);
  if (!grant) return { error: 'grant_unsupported', status: 400, message: 'This kind of request cannot be granted from here.' };
  return { entry, name, grant };
}

export function withGrant(profile, grant) {
  const next = structuredClone(profile);
  if (grant.field === 'autoUpgrade') {
    next.autoUpgrade = grant.value;
    return next;
  }
  if (grant.field === 'dashboardApi') {
    if (!next.dashboardApi.some(item => grantKey(item) === grantKey(grant.value))) next.dashboardApi.push(grant.value);
    return next;
  }
  const [group, key] = grant.field.split('.');
  const values = next[group][key] ?? [];
  if (!values.includes(grant.value)) next[group][key] = [...values, grant.value];
  return next;
}
