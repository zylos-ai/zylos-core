/**
 * Bin symlink management for SKILL.md `bin` field.
 *
 * Creates and removes symlinks in ~/zylos/bin/ so component CLIs
 * are available on $PATH.
 */

import fs from 'node:fs';
import path from 'node:path';
import { BIN_DIR, SKILLS_DIR } from './config.js';

const reserved = new Set(['pm2', 'tmux', 'git', 'npm', 'node', 'ps', 'zylos', 'bwrap']);

function validName(name) {
  return /^[a-z0-9][a-z0-9._-]*$/.test(name) && !reserved.has(name);
}

function localFile(dir, file) {
  try {
    const target = fs.realpathSync(file);
    if (target.startsWith(fs.realpathSync(dir) + path.sep) && fs.statSync(target).isFile()) return target;
  } catch { /* missing or inaccessible */ }
  return null;
}

export function validBinEntry(name, script) {
  return validName(name) && typeof script === 'string' && !path.isAbsolute(script);
}

export function resolveBinTarget(skillDir, script) {
  return localFile(skillDir, path.join(skillDir, script));
}

export function makeBinExecutable(target, { normalizeMode = false } = {}) {
  if (normalizeMode || !(fs.statSync(target).mode & 0o100)) fs.chmodSync(target, 0o755);
}

export function binWarnings(components) {
  const warnings = [];
  for (const [component, info] of Object.entries(components)) {
    for (const [name, link] of Object.entries(info.bin ?? {})) {
      if (!validName(name) || link !== path.join(BIN_DIR, name) ||
          !localFile(path.join(SKILLS_DIR, component), link)) {
        warnings.push('Invalid bin link for ' + component + ': ' + JSON.stringify(name));
      }
    }
  }
  return warnings;
}

/**
 * Create symlinks in BIN_DIR for each entry in the SKILL.md `bin` field.
 *
 * @param {string} skillDir - Absolute path to the component's skill directory
 * @param {object} binField - e.g. { "zylos-browser": "src/cli.js" }
 * @returns {object|null} Mapping of command names to symlink paths, or null if nothing to link
 */
export function linkBins(skillDir, binField) {
  if (!binField || typeof binField !== 'object' || Object.keys(binField).length === 0) {
    return null;
  }

  fs.mkdirSync(BIN_DIR, { recursive: true });

  const result = {};

  for (const [cmdName, scriptPath] of Object.entries(binField)) {
    if (!validBinEntry(cmdName, scriptPath)) {
      console.log('  Warning: invalid bin entry ' + JSON.stringify(cmdName));
      continue;
    }
    const target = resolveBinTarget(skillDir, scriptPath);
    const link = path.join(BIN_DIR, cmdName);

    if (!target) {
      console.log('  Warning: invalid bin target for ' + cmdName);
      continue;
    }

    // Make target executable
    try {
      makeBinExecutable(target, { normalizeMode: true });
    } catch (err) {
      console.log(`  Warning: could not chmod ${target}: ${err.message}`);
    }

    // Remove existing file/symlink at link path
    try {
      const stat = fs.lstatSync(link);
      if (stat) {
        if (stat.isSymbolicLink()) {
          const existing = fs.readlinkSync(link);
          if (existing !== target) {
            console.log(`  Warning: overwriting existing bin link ${cmdName} (was ${existing})`);
          }
        } else {
          console.log(`  Warning: overwriting non-symlink file at ${link}`);
        }
        fs.unlinkSync(link);
      }
    } catch {
      // lstat throws ENOENT if nothing exists — that's fine
    }

    // Create symlink
    fs.symlinkSync(target, link);
    result[cmdName] = link;
  }

  return Object.keys(result).length > 0 ? result : null;
}

/**
 * Remove bin symlinks previously created for a component.
 *
 * @param {object} binEntries - From components.json, e.g. { "zylos-browser": "/home/.../bin/zylos-browser" }
 */
export function unlinkBins(binEntries) {
  if (!binEntries || typeof binEntries !== 'object') return;

  for (const [name, linkPath] of Object.entries(binEntries)) {
    if (typeof linkPath !== 'string' || path.dirname(linkPath) !== BIN_DIR || path.basename(linkPath) !== name) continue;
    try {
      // Only remove if it's actually a symlink (safety check)
      const stat = fs.lstatSync(linkPath);
      if (stat.isSymbolicLink()) {
        fs.unlinkSync(linkPath);
      }
    } catch {
      // Symlink already gone — fine
    }
  }
}
