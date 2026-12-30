import { parseSemver, compareSemver } from './semver.js';
import { getCurrentVersion } from './core-version.js';
import { parseSkillContent, parseSkillMd } from './skill.js';

function compatibilityError(code, message, details) {
  return Object.assign(new Error(message), { code, details });
}

export function assertComponentCoreVersion(directory, { readVersion = getCurrentVersion, skillContent } = {}) {
  let metadata;
  try {
    const skill = skillContent === undefined ? parseSkillMd(directory, { strict: true })
      : skillContent === null ? null : parseSkillContent(skillContent, { strict: true });
    metadata = skill?.frontmatter;
  } catch {
    // Manifest validation belongs to the calling install or upgrade flow.
    return;
  }
  if (!metadata || !Object.hasOwn(metadata, 'engines')) return;

  const engines = metadata.engines;
  const message = 'Expected engines to be a mapping and engines.zylos to be >= followed by a complete SemVer version.';
  if (!engines || Object.getPrototypeOf(engines) !== Object.prototype) {
    throw compatibilityError('INVALID_ENGINES_ZYLOS', message);
  }
  if (!Object.hasOwn(engines, 'zylos')) return;
  const declaration = typeof engines.zylos === 'string' ? engines.zylos.trim() : '';
  const required = /^>= *(\S+)$/.exec(declaration)?.[1];
  const minimum = required && parseSemver(required);
  if (!minimum) throw compatibilityError('INVALID_ENGINES_ZYLOS', message);

  const installed = readVersion();
  const current = installed.success && installed.version;
  const actual = parseSemver(current);
  if (!actual) {
    throw compatibilityError('CORE_VERSION_UNREADABLE', 'Cannot determine the installed Core version.', { required });
  }
  if (compareSemver(actual, minimum) < 0) {
    throw compatibilityError('CORE_VERSION_TOO_OLD',
      `This component requires Core >= ${required}; installed Core is ${current}. Run zylos upgrade --self first.`,
      { required, current });
  }
}
