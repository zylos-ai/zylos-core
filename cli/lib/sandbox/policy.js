import { lstat, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { dashboardRouteGrant } from './dashboard-policy.js';
import { validateComponentProfile, validateSandboxName } from './profile.js';
import { deniedGrant as dashboardDeniedGrant } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';

export function componentProfilePath(root, name) {
  return path.join(root, 'sandbox/profiles/components', validateSandboxName(name) + '.json');
}

export async function loadPolicy(root, name) {
  const file = componentProfilePath(root, name);
  const dir = await lstat(path.dirname(file));
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o777) !== 0o700) {
    throw new Error('Expected a private component profile directory');
  }
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o022) || info.size > 1024 * 1024) {
      throw new Error('Invalid component profile file');
    }
    return validateComponentProfile(JSON.parse(await fd.readFile('utf8')), { root, name });
  } finally {
    await fd.close();
  }
}

export function deniedGrant(entry) {
  const { action, target, source, reasonCode } = entry;
  if (reasonCode === 'RPC_NOT_ALLOWED') {
    const grant = dashboardDeniedGrant(entry);
    if (grant?.field === 'control.allowActions') return { source: 'control', key: target };
    if (grant?.field === 'autoUpgrade') return { source: 'autoUpgrade', key: target };
    return null;
  }
  if (entry.grantable === false) return null;
  if (action === 'c4.control') {
    const grant = dashboardDeniedGrant(entry);
    return grant ? { source: 'hostedControl', key: grant.value } : null;
  }
  if (action === 'c4.send') return { source: 'messaging', key: target };
  if (action === 'network.connect') {
    return typeof target !== 'string' || target.includes('*') ? null : { source: 'network', key: target };
  }
  if (action === 'dashboard.api') {
    const [method, pathname] = target.split(' ', 2);
    // A grantable Origin refusal exists only in single-session mode (elsewhere the ownership check refuses first, not
    // grantable), so the grant it lacks is the metrics grant, as on Dashboard's side.
    return dashboardRouteGrant(method, pathname, source.slice('component:'.length), { single: true });
  }
  return null;
}

export function allows(profile, grant) {
  if (!profile?.enabled || !grant) return false;
  const { source, key, scope } = grant;
  switch (source) {
    case 'publicWeb':
      return profile.publicWeb?.enabled === true && profile.publicWeb.routes.includes(key);
    case 'network':
      return profile.network.allowDomains.some(value => {
        const rule = value.toLowerCase();
        if (rule === '*') return true;
        return rule.startsWith('*.') ? key.endsWith(rule.slice(1)) : key === rule;
      });
    case 'dashboardGrants':
      return true;
    case 'dashboardApi':
      return profile.dashboardApi.some(grant => [key].flat().includes(grant.action) &&
        (scope === undefined ? grant.scope === undefined : grant.scope?.channel === scope.channel));
    case 'inbound':
      return key === 'receive';
    case 'ownerNotice':
      return key === 'owner-notice';
    case 'namespace':
      return ['get', 'ensure', 'session-group'].includes(key);
    case 'messaging':
      return profile.messaging.outboundChannels.includes(key);
    case 'control':
      return profile.control.allowActions.includes(key);
    case 'hostedControl':
      return profile.control.hostedTargets?.includes(key) === true;
    case 'autoUpgrade':
      return profile.autoUpgrade === true && key === 'upgrade';
    default:
      return false;
  }
}
