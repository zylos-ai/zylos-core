import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseSkillMd } from '../skill.js';
import { publicWebRouteConflict } from '../caddy.js';
import { declaredInstallation, defaultProfile, isNormalizedPath, ProfileError, requestedGrants, validIdentifier, validateProfile } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';
import { probeSandboxSupport } from './probe.js';

const instanceRead = { action: 'instance.read' };

function invalid(field) {
  throw Object.assign(new Error('Invalid component sandbox field ' + field), { code: 'INVALID_SANDBOX_PROFILE' });
}

export function validateSandboxName(name) {
  if (!validIdentifier(name)) invalid('name');
  return name;
}

const covers = (parent, child) => child === parent || child.startsWith(parent === '/' ? '/' : parent + '/');
export const overlaps = (a, b) => covers(a, b) || covers(b, a);

const CONTROL_DIRECTORIES = [
  'activity-monitor', 'comm-bridge', 'components/dashboard', 'sandbox', 'scheduler', 'sock', 'web-console',
];
const PACKAGE_ROOT = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));

// Resolve the existing prefix so profiles can also be checked before a path is created.
function canonicalPath(file) {
  try { return fs.realpathSync(file); }
  catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return path.join(canonicalPath(path.dirname(file)), path.basename(file));
  }
}

function mountError(file, reason) {
  throw Object.assign(new Error(`Mount ${file} is forbidden because it ${reason}.`), { code: 'INVALID_SANDBOX_PROFILE' });
}

export function validateMountPath(file, { root, writable = false } = {}) {
  if (!isNormalizedPath(file)) invalid('mount path ' + file);
  const protectedPaths = [
    ...(root ? CONTROL_DIRECTORIES.map(dir => path.resolve(root, dir)) : []),
    path.resolve(process.env.PM2_HOME || path.join(os.homedir(), '.pm2')),
    '/var/run/docker.sock', '/run/docker.sock',
  ];
  if (process.getuid) protectedPaths.push(`/run/user/${process.getuid()}`);
  if (process.env.XDG_RUNTIME_DIR) protectedPaths.push(path.resolve(process.env.XDG_RUNTIME_DIR));

  const candidates = [file, canonicalPath(file)];
  const overlapsProtectedPath = protectedPath => {
    if (candidates.some(candidate => overlaps(candidate, protectedPath))) return true;
    const canonical = canonicalPath(protectedPath);
    return candidates.some(candidate => overlaps(candidate, canonical));
  };
  if (protectedPaths.some(overlapsProtectedPath)) mountError(file, 'overlaps a control-plane path');

  if (writable) {
    const readOnlyPaths = [PACKAGE_ROOT];
    if (root) readOnlyPaths.push(path.resolve(root));
    if (readOnlyPaths.some(overlapsProtectedPath)) {
      mountError(file, 'overlaps a path reserved for read-only access');
    }
  }
}

export function validateComponentProfile(profile, { root, name = profile?.name, checkPublicWeb = false } = {}) {
  try { profile = validateProfile(profile, { name }); }
  catch (error) {
    if (!(error instanceof ProfileError)) throw error;
    invalid(error.field);
  }
  const mounts = [];
  for (const [paths, writable] of [[profile.mount.extraReadOnly, false], [profile.mount.extraReadWrite, true]]) {
    for (const mount of paths) {
      validateMountPath(mount, { root, writable });
      if (mounts.some(previous => overlaps(previous, mount))) invalid('overlapping mounts');
      mounts.push(mount);
    }
  }
  if (checkPublicWeb && profile.enabled && profile.publicWeb.enabled && profile.publicWeb.routes.length) {
    let caddyfile = '';
    try { caddyfile = fs.readFileSync(path.join(root, 'http/Caddyfile'), 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const route of profile.publicWeb.routes) {
      const conflict = publicWebRouteConflict(name, route, caddyfile);
      if (conflict) throw Object.assign(new Error(conflict), { code: 'PUBLIC_WEB_ROUTE_CONFLICT', route });
    }
  }
  return profile;
}

export function readComponentProfile(root, name) {
  return validateComponentProfile(readStoredComponentProfile(root, name), { root, name });
}

export function readCaddySandboxProfile(root, name) {
  try { return readComponentProfile(root, name); }
  catch (error) {
    if (error.code !== 'ENOENT') return { enabled: true };
  }
}

export function readStoredComponentProfile(root, name) {
  const contents = readComponentProfileBytes(root, name);
  try { return JSON.parse(contents.toString('utf8')); }
  catch (error) { throw Object.assign(new Error('Could not parse component sandbox profile'), { code: 'INVALID_SANDBOX_PROFILE', cause: error }); }
}

export function readComponentProfileBytes(root, name) {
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
    return fs.readFileSync(fd);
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
  const sandbox = skill?.frontmatter?.sandbox;
  const { dashboardApi: requested, ...requests } = requestedGrants(sandbox, name);
  const manifest = declaredInstallation(sandbox);
  const dashboardApi = [
    { ...instanceRead, selected: true, requested: false },
    ...requested.map(grant => ({ ...grant, selected: false, requested: true })),
  ];
  return { profile, dashboardApi, requests, manifest };
}

export function sandboxInstallEligibility(manifest, { probeSupport = true } = {}) {
  let reason = null;
  if (manifest.confinement !== 'sandbox') reason = 'CONFINEMENT_NOT_DECLARED';
  else if (manifest.systemPackages !== null) reason = 'SYSTEM_PACKAGES_DECLARED';
  else if (probeSupport) {
    const support = probeSandboxSupport();
    if (!support.ok) reason = support.code;
  }
  return { sandboxAllowed: reason === null, reason };
}
