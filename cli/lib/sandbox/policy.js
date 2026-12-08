import { lstat, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { validateComponentProfile, validateSandboxName } from './profile.js';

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

export function deniedGrant({ action, target }) {
  switch (action) {
    case 'network.connect': return { source: 'network', key: target };
    case 'component.upgrade': return { source: 'autoUpgrade', key: 'upgrade' };
    default: {
      const index = action.indexOf(':');
      const source = action.slice(0, index);
      const key = action.slice(index + 1);
      return { source, key, ...(source === 'dashboardApi' && target ? { scope: { channel: target } } : {}) };
    }
  }
}

export function denialFor({ source, key, scope }) {
  if (source === 'network') return { action: 'network.connect', target: key };
  if (source === 'autoUpgrade') return { action: 'component.upgrade', target: '' };
  return { action: source + ':' + key, target: scope?.channel ?? '' };
}

export function allows(profile, { source, key, scope }) {
  if (!profile?.enabled) return false;
  switch (source) {
    case 'network':
      return profile.network.allowDomains.some(value => {
        const rule = value.toLowerCase();
        return rule.startsWith('*.') ? key.endsWith(rule.slice(1)) : key === rule;
      });
    case 'dashboardApi':
      return profile.dashboardApi.some(grant => grant.action === key && (grant.scope === undefined || grant.scope.channel === scope?.channel));
    case 'messaging':
      return profile.messaging.outboundChannels.includes(key);
    case 'control':
      return profile.control.allowActions.includes(key);
    case 'autoUpgrade':
      return profile.autoUpgrade === true && key === 'upgrade';
    default:
      return false;
  }
}
