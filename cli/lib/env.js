/**
 * .env file read/write utilities
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseDotenv } from 'dotenv';
import { ENV_FILE } from './config.js';
import { checkPrivateFile, PRIVATE_FILE_MODE, writePrivateFile } from './private-file.js';
import { credentialEnvValue } from './runtime-setup.js';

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

// Match dotenv 16's LINE expression with capture indices. Normalize line
// endings the way dotenv does, then map each edit back to the original text.
const DOTENV_LINE = /(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|$)/dgm;

function replaceEnvEntries(content, replacements) {
  const crlfOffsets = [];
  const normalized = content.replace(/\r\n?/g, (ending, offset) => {
    if (ending === '\r\n') crlfOffsets.push(offset - crlfOffsets.length);
    return '\n';
  });

  let crlfIndex = 0;
  function originalOffset(offset) {
    while (crlfIndex < crlfOffsets.length && crlfOffsets[crlfIndex] < offset) crlfIndex++;
    return offset + crlfIndex;
  }

  const bomLength = normalized.startsWith('\uFEFF') ? 1 : 0;
  const definitions = [];
  const lastDefinition = new Map();
  for (const match of normalized.matchAll(DOTENV_LINE)) {
    const [, key, value] = match;
    if (!replacements.has(key)) continue;
    const first = match.index + match[0].search(/\S/);
    const start = Math.max(bomLength, normalized.lastIndexOf('\n', first - 1) + 1);
    // DOTENV_LINE can consume trailing blank lines or a separate comment.
    // The value capture identifies the last physical line of the assignment.
    const valueLength = value?.trimEnd().length || 0;
    const valueEnd = valueLength ? match.indices[2][0] + valueLength : match.indices[1][1];
    const newline = normalized.indexOf('\n', valueEnd);
    const end = newline === -1 ? normalized.length : newline;
    const definition = { key, start, end };
    definitions.push(definition);
    lastDefinition.set(key, definition);
  }

  let next = '';
  let cursor = 0;
  for (const definition of definitions) {
    const { key, start, end } = definition;
    next += content.slice(cursor, originalOffset(start));
    if (definition === lastDefinition.get(key)) {
      next += replacements.get(key);
      cursor = originalOffset(end);
    } else {
      cursor = originalOffset(Math.min(end + 1, normalized.length));
    }
  }
  return next + content.slice(cursor);
}

function replaceEnvFile(file, content) {
  // Preserve the existing convention of updating a symlink's target.
  const target = fs.realpathSync(file);
  const temp = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.tmp`);
  const fd = fs.openSync(temp, 'wx', PRIVATE_FILE_MODE);
  try {
    try {
      fs.fchmodSync(fd, PRIVATE_FILE_MODE);
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, target);
  } finally {
    try { fs.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

/**
 * Append new entries to the component section and replace changed entries in
 * place. Leave equal values and unrelated content as they are. An empty value
 * keeps the one that is there, as in the interactive install.
 *
 * @param {Map<string, string> | Record<string, string>} entries - Explicit configuration values
 * @param {string} componentName - Used as section comment header
 * @returns {{ written: string[], updated: string[], unchanged: string[], error?: { code: string, keys: string[] } }}
 */
export function writeEnvEntries(entries, componentName) {
  let bytes;
  try {
    bytes = fs.readFileSync(ENV_FILE);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    bytes = Buffer.alloc(0);
  }
  const content = bytes.toString('utf8');
  const expected = new Map(Object.entries(parseDotenv(content)));
  const pairs = entries instanceof Map ? entries : new Map(Object.entries(entries));
  const fail = (code, keys) => ({ written: [], updated: [], unchanged: [], error: { code, keys } });
  const invalid = [];
  const additions = new Map();
  const replacements = new Map();
  const unchanged = [];

  for (const [key, value] of pairs) {
    const cleanValue = value.trim();
    const encoded = /[\x00-\x1f\x7f-\x9f]/.test(value)
      ? null
      : (cleanValue === '' ? "''" : credentialEnvValue(cleanValue));
    if (encoded === null) {
      invalid.push(key);
    } else if (!expected.has(key)) {
      additions.set(key, `${key}=${encoded}`);
    } else if (cleanValue === '' || expected.get(key) === cleanValue) {
      unchanged.push(key);
      continue;
    } else {
      replacements.set(key, `${key}=${encoded}`);
    }
    expected.set(key, cleanValue);
  }

  if (invalid.length) return fail('ENV_VALUE_UNREPRESENTABLE', invalid);
  const result = { written: [...additions.keys()], updated: [...replacements.keys()], unchanged };
  if (additions.size === 0 && replacements.size === 0) return result;

  const block = additions.size ? `\n# ${componentName}\n${[...additions.values()].join('\n')}\n` : '';
  const next = (replacements.size ? replaceEnvEntries(content, replacements) : content) + block;
  const parsed = new Map(Object.entries(parseDotenv(Buffer.from(next))));
  if (parsed.size !== expected.size || [...expected].some(([key, value]) => parsed.get(key) !== value)
      || (replacements.size && !bytes.equals(Buffer.from(content)))) {
    return fail('ENV_REWRITE_UNSAFE', [...pairs.keys()]);
  }

  if (replacements.size) {
    replaceEnvFile(ENV_FILE, next);
  } else {
    fs.mkdirSync(path.dirname(ENV_FILE), { recursive: true });
    writePrivateFile(ENV_FILE, block, { flag: 'a' });
  }
  return result;
}
