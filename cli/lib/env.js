/**
 * .env file read/write utilities
 *
 * Append-only writes: never overwrites existing keys.
 */

import fs from 'node:fs';
import path from 'node:path';
import { parse as parseDotenv } from 'dotenv';
import { ENV_FILE } from './config.js';
import { checkPrivateFile, writePrivateFile } from './private-file.js';

/**
 * Make sure group and other users cannot access a .env file.
 * A file owned by the current user is tightened to 0600 on the spot; a file
 * owned by someone else is only reported. Missing or unreadable files, and
 * platforms without POSIX permission bits, are not checked.
 *
 * @param {string} [file]
 * @returns {{ok: boolean, mode: string|null, fixed: boolean}}
 */
export function ensureEnvFilePrivate(file = ENV_FILE, options = {}) {
  return checkPrivateFile(file, options);
}

/**
 * Write a .env file, creating it owner-only and tightening an existing one.
 *
 * @param {string} file
 * @param {string} content
 */
export function writeEnvFile(file, content) {
  writePrivateFile(file, content);
}

/**
 * Parse the .env file into a Map of key → value.
 * Ignores comments and blank lines.
 *
 * @param {string} [file]
 * @returns {Map<string, string>}
 */
export function readEnvFile(file = ENV_FILE) {
  try {
    return new Map(Object.entries(parseDotenv(fs.readFileSync(file, 'utf8'))));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return new Map();
  }
}

export function readWorkspaceTimezone(root) {
  const timezone = readEnvFile(path.join(root, '.env')).get('TZ') ?? (process.env.TZ || 'UTC');
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
  } catch {
    throw Object.assign(new Error('Expected a valid workspace TZ in .env or the process environment'), { code: 'INVALID_TZ' });
  }
  return timezone;
}

/**
 * Format one .env line that dotenv reads back as the same value.
 * dotenv does not unescape `\"`, `\$` or `\\`, so a value with special characters
 * is wrapped as-is in a quote character that keeps it intact.
 *
 * @param {string} key
 * @param {string} value - Single-line value
 * @returns {string}
 */
function formatEnvLine(key, value) {
  const plain = `${key}=${value}`;
  if (!/[\s#"'$`\\]/.test(value)) return plain;
  const quoted = ["'", '"', '`'].filter(quote => !value.includes(quote)).map(quote => `${key}=${quote}${value}${quote}`);
  // A trailing backslash can hide the closing quote and pull in later lines, so check with quotes below.
  return [...quoted, plain].find(line => parseDotenv(`${line}\n'\n"\n\`\n`)[key] === value)
    ?? `${key}="${value.replace(/"/g, '\\"')}"`;
}

/**
 * Append environment entries to .env file.
 * Skips keys that already exist (append-only, never overwrites).
 *
 * @param {Map<string, string> | Record<string, string>} entries - Key-value pairs to write
 * @param {string} componentName - Used as section comment header
 * @returns {{ written: string[], skipped: string[] }}
 */
export function writeEnvEntries(entries, componentName) {
  const existing = readEnvFile();
  const written = [];
  const skipped = [];

  const pairs = entries instanceof Map ? entries : new Map(Object.entries(entries));

  const lines = [];
  for (const [key, value] of pairs) {
    if (existing.has(key)) {
      skipped.push(key);
      continue;
    }
    // Strip any embedded \r\n characters from value
    const cleanValue = value.replace(/[\r\n]/g, '').trim();
    lines.push(formatEnvLine(key, cleanValue));
    written.push(key);
  }

  if (lines.length === 0) return { written, skipped };

  // Build block to append
  let block = '\n';
  block += `# ${componentName}\n`;
  block += lines.join('\n') + '\n';

  // Ensure parent directory exists
  fs.mkdirSync(path.dirname(ENV_FILE), { recursive: true });

  writePrivateFile(ENV_FILE, block, { flag: 'a' });

  return { written, skipped };
}
