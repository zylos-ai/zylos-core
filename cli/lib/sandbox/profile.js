import { createHash } from 'node:crypto';
import { parseSkillMd } from '../skill.js';
import { declaredInstallation, defaultProfile, requestedGrants } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';
import { probeSandboxSupport } from './probe.js';
import { validateComponentProfile } from './profile-storage.js';

export { overlaps, readCaddySandboxProfile, readComponentProfile, readComponentProfileBytes,
  readStoredComponentProfile, validateComponentProfile, validateMountPath, validateSandboxName } from './profile-storage.js';

const instanceRead = { action: 'instance.read' };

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
  const manifest = declaredInstallation(skill?.frontmatter);
  const dashboardApi = [
    { ...instanceRead, selected: true, requested: false },
    ...requested.map(grant => ({ ...grant, selected: false, requested: true })),
  ];
  return { profile, dashboardApi, requests, manifest };
}

export function sandboxInstallEligibility(manifest, { probeSupport = true } = {}) {
  let reason = null;
  if (!manifest.service) reason = 'NOT_A_SERVICE';
  else if (probeSupport) {
    const support = probeSandboxSupport();
    if (!support.ok) reason = support.code;
  }
  return { sandboxAllowed: reason === null, reason };
}

export function sandboxInstallNotice(manifest) {
  if (!manifest?.sandboxSection) return 'NO_SANDBOX_SECTION';
  if (manifest.systemPackages !== null) return 'SYSTEM_PACKAGES_DECLARED';
  return null;
}

export function formatSystemPackages(packages) {
  if (!packages || typeof packages !== 'object') return '';
  return ['apt', 'pip'].flatMap(kind => Array.isArray(packages[kind]) && packages[kind].length ? [`${kind}: ${packages[kind].join(', ')}`] : []).join('; ');
}
