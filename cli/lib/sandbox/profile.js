import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseSkillMd } from '../skill.js';
import { defaultProfile, isNormalizedPath, ProfileError, requestedGrants, validIdentifier, validateProfile } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';

const instanceRead = { action: 'instance.read' };

function invalid(field) {
  throw Object.assign(new Error('Invalid component sandbox field ' + field), { code: 'INVALID_SANDBOX_PROFILE' });
}

export function validateSandboxName(name) {
  if (!validIdentifier(name)) invalid('name');
  return name;
}

const covers = (parent, child) => child === parent || child.startsWith(parent + '/');
const overlaps = (a, b) => covers(a, b) || covers(b, a);

// The sandbox control plane, and the host components' sockets that trust the caller's own word for its name.
const UNMOUNTABLE = ['sandbox', 'sock'];

export function validateMountPath(file, { root } = {}) {
  if (!isNormalizedPath(file) || (root && UNMOUNTABLE.some(dir => overlaps(path.resolve(root, dir), file)))) {
    invalid('mount path ' + file);
  }
}

export function validateComponentProfile(profile, { root, name = profile?.name } = {}) {
  try { profile = validateProfile(profile, { name }); }
  catch (error) {
    if (!(error instanceof ProfileError)) throw error;
    invalid(error.field);
  }
  const mounts = [...profile.mount.extraReadOnly, ...profile.mount.extraReadWrite];
  for (const [index, mount] of mounts.entries()) {
    validateMountPath(mount, { root });
    if (mounts.slice(0, index).some(previous => overlaps(previous, mount))) invalid('overlapping mounts');
  }
  return profile;
}

export function readComponentProfile(root, name) {
  return validateComponentProfile(readStoredComponentProfile(root, name), { root, name });
}

export function readStoredComponentProfile(root, name) {
  const dir = path.join(root, 'sandbox/profiles/components');
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) {
    invalid('profile directory must be owner-only');
  }
  const file = path.join(dir, validateSandboxName(name) + '.json');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o022) !== 0 || info.size > 1024 * 1024) invalid('profile file');
    let profile;
    try { profile = JSON.parse(fs.readFileSync(fd, 'utf8')); }
    catch (error) { throw Object.assign(new Error('Could not parse component sandbox profile'), { code: 'INVALID_SANDBOX_PROFILE', cause: error }); }
    return profile;
  } finally {
    fs.closeSync(fd);
  }
}

function encodeProfile(value) {
  if (Array.isArray(value)) return '[' + value.map(encodeProfile).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + encodeProfile(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function hashUpgradeProfile(profile) {
  return createHash('sha256').update(encodeProfile(profile)).digest('hex');
}

export function hashComponentProfile(profile) {
  const { enabled, mount, env, publicWeb, hooks } = profile;
  return hashUpgradeProfile({ enabled, mount, env, publicWeb, hooks });
}

export function previewComponentProfile(root, name, componentDir, skill = parseSkillMd(componentDir)) {
  const profile = validateComponentProfile(defaultProfile(name), { root });
  const { dashboardApi: requested, ...requests } = requestedGrants(skill?.frontmatter?.sandbox, name);
  const dashboardApi = [
    { ...instanceRead, selected: true, requested: false },
    ...requested.map(grant => ({ ...grant, selected: false, requested: true })),
  ];
  return { profile, dashboardApi, requests };
}
