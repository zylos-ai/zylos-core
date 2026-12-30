/**
 * SKILL.md parser
 *
 * Extracts YAML frontmatter from SKILL.md files and detects component type.
 */

import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';

/**
 * Parse SKILL.md from a component directory.
 * Extracts YAML frontmatter (between --- delimiters) and returns parsed object.
 *
 * @param {string} dir - Component directory containing SKILL.md
 * @returns {{ frontmatter: object, body: string } | null} null if no SKILL.md found
 */
export function parseSkillMd(dir, { strict = false } = {}) {
  const skillPath = path.join(dir, 'SKILL.md');
  if (!fs.existsSync(skillPath)) return null;

  const content = fs.readFileSync(skillPath, 'utf8');

  return parseSkillContent(content, { strict });
}

export function parseSkillContent(content, { strict = false } = {}) {
  // Extract YAML frontmatter between --- delimiters
  const fmMatch = content.match(strict ? /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/ : /^---\n([\s\S]*?)\n---/);
  if (!fmMatch) {
    if (strict && /^---(?:\r?\n|$)/.test(content)) throw new Error('Unterminated SKILL.md frontmatter');
    return { frontmatter: {}, body: content };
  }

  try {
    const frontmatter = yaml.load(fmMatch[1], { schema: yaml.JSON_SCHEMA }) || {};
    if (strict && Object.getPrototypeOf(frontmatter) !== Object.prototype) {
      throw new Error('SKILL.md frontmatter must be a mapping');
    }
    const body = content.slice(fmMatch[0].length).trim();
    return { frontmatter, body };
  } catch (err) {
    if (strict) throw err;
    console.warn(`Warning: Failed to parse SKILL.md frontmatter: ${err.message}`);
    return { frontmatter: {}, body: content };
  }
}

/**
 * Whether a parsed skill should be exposed to user-facing invocation surfaces.
 *
 * Missing metadata defaults to visible so existing skills remain discoverable
 * unless they explicitly opt out.
 *
 * @param {{ frontmatter?: object } | null} parsed
 * @returns {boolean}
 */
export function isUserInvocableSkill(parsed) {
  return parsed?.frontmatter?.['user-invocable'] !== false;
}

/**
 * Whether a parsed skill remains available for model-side invocation.
 *
 * Missing metadata defaults to enabled so existing skills keep their current
 * behavior unless they explicitly opt out.
 *
 * @param {{ frontmatter?: object } | null} parsed
 * @returns {boolean}
 */
export function isModelInvocableSkill(parsed) {
  return parsed?.frontmatter?.['disable-model-invocation'] !== true;
}

/**
 * Detect the component type based on directory contents.
 *
 * - 'declarative': Has SKILL.md with frontmatter (self-contained install)
 * - 'ai': No SKILL.md (needs Claude to read README and finish setup)
 *
 * @param {string} dir - Component directory
 * @returns {'declarative' | 'ai'}
 */
export function detectComponentType(dir) {
  const skillPath = path.join(dir, 'SKILL.md');
  return fs.existsSync(skillPath) ? 'declarative' : 'ai';
}
