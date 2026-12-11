import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseSkillMd } from '../skill.js';
import { dashboardApiAction } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';

const identifier = /^[a-z0-9][a-z0-9._-]{0,95}$/;
const action = /^[a-z][a-zA-Z0-9]*(?:[._-][a-zA-Z0-9]+)*$/;
const boolean = value => typeof value === 'boolean';
const text = value => typeof value === 'string' && value.length > 0 && !/[\x00-\x1f\x7f]/.test(value);
const matches = pattern => value => text(value) && pattern.test(value);
const normalized = value => text(value) && value.startsWith('/') && !value.includes('//') &&
  !value.split('/').some(part => part === '.' || part === '..') && !value.endsWith('/');
const list = check => (value, field) => {
  if (!Array.isArray(value)) invalid(field);
  return value.map((entry, index) => validate(check, entry, field + '[' + index + ']'));
};
const optional = check => ({ check, optional: true });
const instanceRead = { action: 'instance.read' };

function invalid(field) {
  throw Object.assign(new Error('Invalid component sandbox field ' + field), { code: 'INVALID_SANDBOX_PROFILE' });
}

function validate(check, value, field) {
  if (check(value, field) === false) invalid(field);
  return value;
}

function object(schema) {
  return (value, field) => {
    if (!value || Object.getPrototypeOf(value) !== Object.prototype) invalid(field);
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(schema, key)) invalid(field + '.' + key);
    }
    for (const [key, rule] of Object.entries(schema)) {
      if (rule.optional && !Object.hasOwn(value, key)) continue;
      validate(rule.check ?? rule, value[key], field + '.' + key);
    }
    return true;
  };
}

export function validateSandboxName(name) {
  return validate(matches(identifier), name, 'name');
}

const dashboardGrant = object({ action: matches(action), scope: optional(object({ channel: matches(identifier) })) });
const isDomain = matches(/^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i);
const profileShape = object({
  schemaVersion: value => value === 1,
  kind: value => value === 'component',
  name: matches(identifier),
  enabled: boolean,
  autoUpgrade: optional(boolean),
  mount: object({
    extraReadOnly: list(normalized),
    extraReadWrite: list(normalized),
    persistentHome: boolean,
  }),
  env: object({ allowNames: list(matches(/^[A-Za-z_][A-Za-z0-9_]*$/)) }),
  network: object({ allowDomains: list(value => value === '*' || isDomain(value)) }),
  dashboardApi: list(dashboardGrant),
  messaging: object({ outboundChannels: list(matches(identifier)) }),
  control: object({ allowActions: list(matches(action)) }),
  publicWeb: object({ enabled: boolean, routes: list(value => value === '/' || normalized(value)) }),
  hooks: object({ approved: list(matches(action)) }),
});

const covers = (parent, child) => child === parent || child.startsWith(parent + '/');
const overlaps = (a, b) => covers(a, b) || covers(b, a);

// The sandbox control plane, and the host components' sockets that trust the caller's own word for its name.
const UNMOUNTABLE = ['sandbox', 'sock'];

export function validateMountPath(file, { root } = {}) {
  if (!normalized(file) || (root && UNMOUNTABLE.some(dir => overlaps(path.resolve(root, dir), file)))) {
    invalid('mount path ' + file);
  }
}

export function validateComponentProfile(profile, { root, name = profile?.name } = {}) {
  validate(profileShape, profile, 'profile');
  if (profile.name !== name) invalid('profile.name');
  const mounts = [...profile.mount.extraReadOnly, ...profile.mount.extraReadWrite];
  for (const [index, mount] of mounts.entries()) {
    validateMountPath(mount, { root });
    if (mounts.slice(0, index).some(previous => overlaps(previous, mount))) invalid('overlapping mounts');
  }
  return { ...profile, autoUpgrade: profile.autoUpgrade ?? false };
}

export function readComponentProfile(root, name) {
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
    return validateComponentProfile(profile, { root, name });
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
  const profile = validateComponentProfile({
    schemaVersion: 1, kind: 'component', name, enabled: false,
    mount: { extraReadOnly: [], extraReadWrite: [], persistentHome: false },
    env: { allowNames: [] }, network: { allowDomains: [] },
    dashboardApi: [{ ...instanceRead }], messaging: { outboundChannels: [name] },
    control: { allowActions: [] }, publicWeb: { enabled: false, routes: [] }, hooks: { approved: [] },
  }, { root });
  const sandbox = skill?.frontmatter?.sandbox;
  const claimed = sandbox?.dashboard_api;
  const dashboardApi = [{ ...instanceRead, selected: true, requested: false }];
  if (Array.isArray(claimed)) {
    for (const grant of claimed) {
      let entry = typeof grant === 'string' ? { action: grant } : grant;
      if (entry?.scope === 'own_channel') entry = { ...entry, scope: { channel: name } };
      try { validate(dashboardGrant, entry, 'sandbox.dashboardApi'); } catch { continue; }
      if (!dashboardApiAction(entry.action)) continue;
      if (!dashboardApi.some(item => item.action === entry.action && item.scope?.channel === entry.scope?.channel)) {
        dashboardApi.push({ ...entry, selected: false, requested: true });
      }
    }
  }
  const env = Array.isArray(sandbox?.env)
    ? sandbox.env.filter(matches(/^[A-Za-z_][A-Za-z0-9_]*$/)) : [];
  const domains = Array.isArray(sandbox?.domains)
    ? sandbox.domains.filter(isDomain) : [];
  const publicWeb = Array.isArray(sandbox?.public_web?.routes)
    ? sandbox.public_web.routes.filter(route => route === '/' || normalized(route)) : [];
  return { profile, dashboardApi, requests: { env, domains, publicWeb } };
}
