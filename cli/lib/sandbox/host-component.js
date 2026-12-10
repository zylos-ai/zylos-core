// Identity and effective grants of a component that runs on the host instead of in the sandbox.
//
// Core starts host component processes with ZYLOS_COMPONENT=<name>; Dashboard callers send the same name in the
// X-Zylos-Component header. The name is self-reported and not a credential: any process of this user can already
// read everything under the instance root. Host entry points use it to apply the component's own grants and rules.
import fs from 'node:fs';
import path from 'node:path';
import { ZYLOS_DIR } from '../config.js';
import { parseSkillMd } from '../skill.js';
import { previewComponentProfile, readComponentProfile, validateSandboxName } from './profile.js';
import { dashboardApiAction } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';

export const COMPONENT_ENV = 'ZYLOS_COMPONENT';
export const COMPONENT_HEADER = 'x-zylos-component';

function identityInvalid(message, cause) {
  return Object.assign(new Error(message, cause ? { cause } : undefined), { code: 'COMPONENT_IDENTITY_INVALID' });
}

function installedComponents(root) {
  let components;
  try {
    components = JSON.parse(fs.readFileSync(path.join(root, '.zylos', 'components.json'), 'utf8'));
  } catch (error) {
    throw identityInvalid('Could not read installed components', error);
  }
  if (!components || Object.getPrototypeOf(components) !== Object.prototype) {
    throw identityInvalid('Installed components record is not an object');
  }
  return components;
}

/**
 * Resolves the component a host caller names.
 *
 * @param {unknown} value ZYLOS_COMPONENT or X-Zylos-Component value
 * @returns {null | { name: string, skillDir: string, profile: object|null, profileError: Error|null }}
 *   null when the caller has no component identity (Agent sessions, Core services, the owner by hand).
 *   profile is the validated enabled:false profile, or null when the component has none. profileError is set when
 *   the profile exists but cannot be read or is invalid; entry points that read grants refuse such a component.
 * @throws {Error} code COMPONENT_IDENTITY_INVALID for a non-string or invalid name, an unreadable installed
 *   components record, a component that is not installed, or a component assigned to the sandbox.
 */
export function resolveHostComponent(value, { root = ZYLOS_DIR } = {}) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw identityInvalid('Component identity must be a string');
  try {
    validateSandboxName(value);
  } catch (error) {
    throw identityInvalid('Invalid component name', error);
  }
  const components = installedComponents(root);
  if (!Object.hasOwn(components, value)) throw identityInvalid('Component is not installed: ' + value);
  const meta = components[value];
  const skillDir = (meta && typeof meta.skillDir === 'string' && meta.skillDir) || path.join(root, '.claude', 'skills', value);

  let profile = null;
  let profileError = null;
  try {
    profile = readComponentProfile(root, value);
  } catch (error) {
    if (error.code !== 'ENOENT') profileError = error;
  }
  // A sandboxed component's processes cannot reach host entry points; one that claims to is misnamed or misconfigured.
  if (profile?.enabled) throw identityInvalid('Component runs in the sandbox: ' + value);
  return { name: value, skillDir, profile, profileError };
}

/**
 * Effective grants of a resolved host component, for the entry points that authorize by grant (Dashboard socket,
 * upgrade requests). The profile's grants, or the default profile's when there is none, plus the non-sensitive
 * Dashboard API actions the component's SKILL.md requests. Nothing is written back to the profile.
 *
 * @param {{ name: string, skillDir: string, profile: object|null, profileError: Error|null }} identity
 * @returns {{ dashboardApi: Array<{ action: string, scope?: { channel: string } }>, autoUpgrade: boolean }}
 * @throws {Error} code INVALID_SANDBOX_PROFILE when the identity carries a profile error.
 */
export function hostComponentGrants(identity, { root = ZYLOS_DIR } = {}) {
  if (identity.profileError) {
    throw Object.assign(new Error('Component sandbox profile is invalid', { cause: identity.profileError }),
      { code: 'INVALID_SANDBOX_PROFILE' });
  }
  let skill = null;
  try {
    skill = parseSkillMd(identity.skillDir, { strict: true });
  } catch {
    // An unreadable SKILL.md requests nothing.
  }
  const preview = previewComponentProfile(root, identity.name, identity.skillDir, skill);
  const profile = identity.profile ?? preview.profile;
  const dashboardApi = profile.dashboardApi.map(grant => ({ ...grant }));
  for (const { action, scope, requested } of preview.dashboardApi) {
    if (!requested || dashboardApiAction(action)?.sensitive !== false) continue;
    if (dashboardApi.some(grant => grant.action === action && grant.scope?.channel === scope?.channel)) continue;
    dashboardApi.push(scope === undefined ? { action } : { action, scope: { ...scope } });
  }
  return { dashboardApi, autoUpgrade: profile.autoUpgrade === true };
}
